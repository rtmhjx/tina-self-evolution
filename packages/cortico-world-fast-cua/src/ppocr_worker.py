#!/usr/bin/env python3
"""Persistent CPU-only PP-OCRv6 JSON-lines worker for fast-cua.

Loads CrossReal 0.3.0 DBNet (`det.onnx`), CTC recognizer (`ocr.onnx`), and
character dictionary (`dict.txt`) once via ONNX Runtime CPUExecutionProvider
(zero GPU/VRAM usage) and serves newline-delimited JSON requests on stdin/stdout.

Pure stdlib at import time; numpy, Pillow, and onnxruntime are imported lazily
when executing inference so protocol/unit tests run cleanly under stdlib Python.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import io
import json
import math
import os
import signal
import sys
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

DEFAULT_MODEL_DIR = "models/ppocr"
DEFAULT_DET_WIDTH = 960
DEFAULT_DET_HEIGHT = 544
DEFAULT_THREADS = 4
DEFAULT_DET_THR = 0.32
DEFAULT_MIN_AREA = 36
DEFAULT_MAX_BOXES = 150
DEFAULT_EXPAND_RATIO = 0.39
BACKEND_NAME = "ppocrv6_cpu"
MAX_IMAGE_BYTES = 32 * 1024 * 1024


def _round_ms(val: float) -> float:
    return max(0.0, round(float(val), 3))


def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    if val is None or isinstance(val, bool) or val == "":
        return default
    try:
        n = int(round(float(val)))
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def _clamp_float(val: Any, default: float, lo: float, hi: float) -> float:
    if val is None or isinstance(val, bool) or val == "":
        return default
    try:
        n = float(val)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(n):
        return default
    return max(lo, min(hi, n))


def _round_mult32(val: int, lo: int = 64, hi: int = 2048) -> int:
    clamped = max(lo, min(hi, int(val)))
    rounded = int(round(clamped / 32.0)) * 32
    return max(lo, min(hi, rounded if rounded >= 32 else 32))


def load_dict_labels(dict_path: Path) -> List[str]:
    """Load PaddleOCR CTC dictionary matching W-1139/CrossReal layout."""
    lines = dict_path.read_text("utf-8").splitlines()
    return [""] + lines + [" "]


def decode_ctc_greedy(logits: Any, labels: Sequence[str]) -> Tuple[str, float]:
    """Greedy CTC decode over a (T, C) score/probability matrix."""
    if logits is None:
        return "", 0.0
    if hasattr(logits, "argmax") and hasattr(logits, "shape"):
        import numpy as np

        if logits.ndim != 2 or logits.shape[0] == 0 or logits.shape[1] == 0:
            return "", 0.0
        ids = logits.argmax(axis=-1)
        prev = np.concatenate(([-1], ids[:-1]))
        good = (ids != 0) & (ids != prev)
        good_ids = ids[good]
        word = "".join(labels[int(i)] for i in good_ids if 0 <= int(i) < len(labels)).strip()
        conf = float(logits[good].max(axis=1).mean()) if good.any() else 0.0
        return word, round(conf, 4)

    # Pure-Python fallback for unit tests passing nested lists.
    prev_idx = -1
    chars: List[str] = []
    confs: List[float] = []
    for row in logits:
        if not row:
            continue
        best_i = 0
        best_v = float(row[0])
        for i in range(1, len(row)):
            v = float(row[i])
            if v > best_v:
                best_v = v
                best_i = i
        if best_i != 0 and best_i != prev_idx:
            if 0 <= best_i < len(labels):
                chars.append(labels[best_i])
            confs.append(best_v)
        prev_idx = best_i
    word = "".join(chars).strip()
    conf = (sum(confs) / len(confs)) if confs else 0.0
    return word, round(conf, 4)


def connected_boxes(mask: Any, min_area: int = DEFAULT_MIN_AREA, max_boxes: int = DEFAULT_MAX_BOXES) -> List[Tuple[int, int, int, int, int, int]]:
    """8-connected bounding-box extraction sorted by bbox area descending.

    Accepts a 2D numpy bool/uint8 array or a 2D list of truthy values.
    Returns tuples: (min_x, min_y, width, height, bbox_area, pixel_count).
    """
    if hasattr(mask, "tolist"):
        grid = mask.tolist()
    else:
        grid = mask
    if not grid or not grid[0]:
        return []
    h = len(grid)
    w = len(grid[0])
    visited = bytearray(h * w)
    boxes: List[Tuple[int, int, int, int, int, int]] = []
    eff_min_area = max(1, int(min_area))
    eff_max_boxes = max(1, int(max_boxes))

    for y0 in range(h):
        row0 = grid[y0]
        base0 = y0 * w
        for x0 in range(w):
            if not row0[x0] or visited[base0 + x0]:
                continue
            q = deque([(y0, x0)])
            visited[base0 + x0] = 1
            min_x = max_x = x0
            min_y = max_y = y0
            count = 0
            while q:
                cy, cx = q.popleft()
                count += 1
                if cx < min_x:
                    min_x = cx
                if cx > max_x:
                    max_x = cx
                if cy < min_y:
                    min_y = cy
                if cy > max_y:
                    max_y = cy
                y_lo = cy - 1 if cy > 0 else 0
                y_hi = cy + 1 if cy + 1 < h else h - 1
                x_lo = cx - 1 if cx > 0 else 0
                x_hi = cx + 1 if cx + 1 < w else w - 1
                for ny in range(y_lo, y_hi + 1):
                    nrow = grid[ny]
                    nbase = ny * w
                    for nx in range(x_lo, x_hi + 1):
                        idx = nbase + nx
                        if nrow[nx] and not visited[idx]:
                            visited[idx] = 1
                            q.append((ny, nx))
            bw = max_x - min_x + 1
            bh = max_y - min_y + 1
            bbox_area = bw * bh
            if bbox_area >= eff_min_area:
                boxes.append((min_x, min_y, bw, bh, bbox_area, count))

    boxes.sort(key=lambda b: b[4], reverse=True)
    return boxes[:eff_max_boxes]


def clamp_crop_xyxy(raw_crop: Any, img_w: int, img_h: int) -> Tuple[Optional[Tuple[int, int, int, int]], Optional[str]]:
    if raw_crop is None:
        return None, None
    if not isinstance(raw_crop, (list, tuple)) or len(raw_crop) != 4:
        return None, "invalid_crop"
    vals: List[float] = []
    for item in raw_crop:
        if isinstance(item, bool):
            return None, "invalid_crop"
        try:
            n = float(item)
        except (TypeError, ValueError):
            return None, "invalid_crop"
        if not math.isfinite(n):
            return None, "invalid_crop"
        vals.append(n)
    x1, y1, x2, y2 = vals
    if x2 <= x1 or y2 <= y1:
        return None, "invalid_crop"
    cx1 = max(0, min(img_w, int(math.floor(x1))))
    cy1 = max(0, min(img_h, int(math.floor(y1))))
    cx2 = max(0, min(img_w, int(math.ceil(x2))))
    cy2 = max(0, min(img_h, int(math.ceil(y2))))
    if cx2 <= cx1 or cy2 <= cy1:
        return None, "empty_crop"
    return (cx1, cy1, cx2, cy2), None


def scale_det_box(
    box: Tuple[int, int, int, int, int, int],
    pred_w: int,
    pred_h: int,
    img_w: int,
    img_h: int,
    expand_ratio: float = DEFAULT_EXPAND_RATIO,
) -> Optional[Tuple[int, int, int, int]]:
    a, b, c, d, _area, _cnt = box
    pad = max(3, round(min(c, d) * expand_ratio))
    l = max(0, round((a - pad) * img_w / pred_w))
    t = max(0, round((b - pad) * img_h / pred_h))
    rr = min(img_w, round((a + c + pad) * img_w / pred_w))
    bb = min(img_h, round((b + d + pad) * img_h / pred_h))
    if rr - l < 4 or bb - t < 4:
        return None
    return (l, t, rr, bb)


def preprocess_det(im_rgb: Any, target_w: int, target_h: int) -> Any:
    import numpy as np
    from PIL import Image

    # Match W-1139/CrossReal sense.py: BGR order + ImageNet mean/std.
    arr = np.asarray(im_rgb.resize((target_w, target_h), Image.BILINEAR), dtype=np.float32)[:, :, ::-1]
    arr = arr / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    arr = (arr - mean) / std
    return np.ascontiguousarray(arr.transpose(2, 0, 1)[None])


def preprocess_ocr_crop(im_rgb: Any, box_xyxy: Tuple[int, int, int, int]) -> Any:
    import numpy as np
    from PIL import Image

    l, t, r, b = box_xyxy
    crop = im_rgb.crop((l, t, r, b))
    cw, ch = crop.size
    if cw <= 0 or ch <= 0:
        return None
    ww = max(16, min(320, round(cw * 48 / ch)))
    # BGR matching W-1139/CrossReal sense.py.
    resized = np.asarray(crop.resize((ww, 48), Image.BILINEAR), dtype=np.float32)[:, :, ::-1]
    feed = np.zeros((48, 320, 3), dtype=np.float32)
    feed[:, :ww] = resized / 127.5 - 1.0
    return np.ascontiguousarray(feed.transpose(2, 0, 1)[None])


class WorkerError(Exception):
    def __init__(self, error_code: str, message: str):
        super().__init__(message)
        self.error_code = error_code
        self.message = message


class PpocrEngine:
    """Lazy-loading CPU-only ONNX Runtime wrapper for CrossReal PP-OCRv6."""

    def __init__(
        self,
        model_dir: str = DEFAULT_MODEL_DIR,
        det_width: int = DEFAULT_DET_WIDTH,
        det_height: int = DEFAULT_DET_HEIGHT,
        threads: int = DEFAULT_THREADS,
        det_thr: float = DEFAULT_DET_THR,
        min_area: int = DEFAULT_MIN_AREA,
        max_boxes: int = DEFAULT_MAX_BOXES,
        expand_ratio: float = DEFAULT_EXPAND_RATIO,
    ) -> None:
        self.model_dir = Path(model_dir)
        self.det_width = _round_mult32(det_width)
        self.det_height = _round_mult32(det_height)
        self.threads = _clamp_int(threads, DEFAULT_THREADS, 1, 16)
        self.det_thr = _clamp_float(det_thr, DEFAULT_DET_THR, 0.01, 0.99)
        self.min_area = _clamp_int(min_area, DEFAULT_MIN_AREA, 1, 100000)
        self.max_boxes = _clamp_int(max_boxes, DEFAULT_MAX_BOXES, 1, 500)
        self.expand_ratio = _clamp_float(expand_ratio, DEFAULT_EXPAND_RATIO, 0.0, 2.0)

        self.det_sess: Any = None
        self.ocr_sess: Any = None
        self.det_in_name: Optional[str] = None
        self.ocr_in_name: Optional[str] = None
        self.labels: Optional[List[str]] = None
        self.providers: List[str] = []
        self.last_load_ms: float = 0.0

    @property
    def loaded(self) -> bool:
        return self.det_sess is not None and self.ocr_sess is not None and self.labels is not None

    def config_dict(self) -> Dict[str, Any]:
        return {
            "model_dir": str(self.model_dir),
            "det_width": self.det_width,
            "det_height": self.det_height,
            "threads": self.threads,
            "det_thr": self.det_thr,
            "min_area": self.min_area,
            "max_boxes": self.max_boxes,
            "expand_ratio": self.expand_ratio,
        }

    def _make_cpu_session(self, path: Path) -> Any:
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = self.threads
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        sess = ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])
        active = list(sess.get_providers())
        if "CPUExecutionProvider" not in active or any("CUDA" in p or "Tensorrt" in p for p in active):
            raise WorkerError("gpu_provider_disallowed", f"Expected CPUExecutionProvider only; got {active}")
        return sess

    def ensure_loaded(self) -> float:
        if self.loaded:
            return 0.0
        det_path = self.model_dir / "det.onnx"
        ocr_path = self.model_dir / "ocr.onnx"
        dict_path = self.model_dir / "dict.txt"
        missing = [str(p) for p in (det_path, ocr_path, dict_path) if not p.is_file()]
        if missing:
            raise WorkerError("model_not_found", f"Missing PP-OCRv6 files: {', '.join(missing)}")
        t0 = time.perf_counter()
        try:
            labels = load_dict_labels(dict_path)
            det_sess = self._make_cpu_session(det_path)
            ocr_sess = self._make_cpu_session(ocr_path)
        except WorkerError:
            raise
        except ModuleNotFoundError as exc:
            raise WorkerError("dependency_missing", f"Missing Python dependency: {exc.name}") from exc
        except Exception as exc:
            raise WorkerError("model_load_failed", str(exc)[:240]) from exc

        self.labels = labels
        self.det_sess = det_sess
        self.ocr_sess = ocr_sess
        self.det_in_name = det_sess.get_inputs()[0].name
        self.ocr_in_name = ocr_sess.get_inputs()[0].name
        self.providers = list(det_sess.get_providers())
        self.last_load_ms = _round_ms((time.perf_counter() - t0) * 1000.0)
        return self.last_load_ms

    def warmup(self) -> Dict[str, Any]:
        import numpy as np

        load_ms = self.ensure_loaded()
        t0 = time.perf_counter()
        det_x = np.zeros((1, 3, self.det_height, self.det_width), dtype=np.float32)
        _ = self.det_sess.run(None, {self.det_in_name: det_x})
        ocr_x = np.zeros((1, 3, 48, 320), dtype=np.float32)
        _ = self.ocr_sess.run(None, {self.ocr_in_name: ocr_x})
        warmup_ms = _round_ms((time.perf_counter() - t0) * 1000.0)
        return {
            "backend": BACKEND_NAME,
            "providers": list(self.providers),
            "load_ms": load_ms,
            "warmup_ms": warmup_ms,
            "det_input_wh": [self.det_width, self.det_height],
            "threads": self.threads,
            "max_boxes": self.max_boxes,
        }

    def recognize(self, req: Dict[str, Any]) -> Dict[str, Any]:
        from PIL import Image

        t_total0 = time.perf_counter()
        load_ms = self.ensure_loaded()

        det_w = _round_mult32(_clamp_int(req.get("det_width"), self.det_width, 64, 2048))
        det_h = _round_mult32(_clamp_int(req.get("det_height"), self.det_height, 64, 2048))
        det_thr = _clamp_float(req.get("det_thr"), self.det_thr, 0.01, 0.99)
        min_area = _clamp_int(req.get("min_area"), self.min_area, 1, 100000)
        max_boxes = _clamp_int(req.get("max_boxes"), self.max_boxes, 1, 500)
        expand_ratio = _clamp_float(req.get("expand_ratio"), self.expand_ratio, 0.0, 2.0)

        t_dec0 = time.perf_counter()
        image_path = req.get("image_path")
        image_b64 = req.get("image_base64")
        if isinstance(image_path, str) and image_path.strip():
            path = Path(image_path.strip())
            if not path.is_file():
                raise WorkerError("image_not_found", f"Image file not found: {path.name}")
            if path.stat().st_size > MAX_IMAGE_BYTES:
                raise WorkerError("image_too_large", "Image exceeds maximum allowed size")
            try:
                im_rgb = Image.open(path).convert("RGB")
            except Exception as exc:
                raise WorkerError("image_decode_failed", str(exc)[:200]) from exc
        elif isinstance(image_b64, str) and image_b64.strip():
            try:
                raw_bytes = base64.b64decode(image_b64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise WorkerError("invalid_image_base64", "Malformed image_base64 payload") from exc
            if len(raw_bytes) > MAX_IMAGE_BYTES:
                raise WorkerError("image_too_large", "Image exceeds maximum allowed size")
            try:
                im_rgb = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
            except Exception as exc:
                raise WorkerError("image_decode_failed", str(exc)[:200]) from exc
        else:
            raise WorkerError("missing_image", "image_path or image_base64 is required")

        orig_w, orig_h = im_rgb.size
        crop_xyxy, crop_err = clamp_crop_xyxy(req.get("crop"), orig_w, orig_h)
        if crop_err:
            raise WorkerError(crop_err, f"Invalid crop rectangle for image size {orig_w}x{orig_h}")
        crop_x, crop_y = 0, 0
        if crop_xyxy is not None:
            crop_x, crop_y = crop_xyxy[0], crop_xyxy[1]
            im_rgb = im_rgb.crop(crop_xyxy)
        w, h = im_rgb.size
        decode_ms = _round_ms((time.perf_counter() - t_dec0) * 1000.0)

        t_dpre0 = time.perf_counter()
        det_x = preprocess_det(im_rgb, det_w, det_h)
        det_preproc_ms = _round_ms((time.perf_counter() - t_dpre0) * 1000.0)

        t_det0 = time.perf_counter()
        pred = self.det_sess.run(None, {self.det_in_name: det_x})[0].squeeze()
        det_ms = _round_ms((time.perf_counter() - t_det0) * 1000.0)
        if getattr(pred, "ndim", 0) != 2:
            raise WorkerError("unexpected_det_shape", f"Unexpected det output shape: {getattr(pred, 'shape', None)}")

        t_post0 = time.perf_counter()
        raw_boxes = connected_boxes(pred > det_thr, min_area=min_area, max_boxes=max_boxes)
        postproc_ms = _round_ms((time.perf_counter() - t_post0) * 1000.0)

        pred_h, pred_w = int(pred.shape[0]), int(pred.shape[1])
        t_opre0 = time.perf_counter()
        crops: List[Tuple[Tuple[int, int, int, int], Any]] = []
        for box in raw_boxes:
            scaled = scale_det_box(box, pred_w, pred_h, w, h, expand_ratio=expand_ratio)
            if scaled is None:
                continue
            feed = preprocess_ocr_crop(im_rgb, scaled)
            if feed is not None:
                crops.append((scaled, feed))
        ocr_preproc_ms = _round_ms((time.perf_counter() - t_opre0) * 1000.0)

        t_ocr0 = time.perf_counter()
        lines: List[Dict[str, Any]] = []
        empty_count = 0
        for (l, t, rr, bb), feed in crops:
            y = self.ocr_sess.run(None, {self.ocr_in_name: feed})[0][0]
            word, conf = decode_ctc_greedy(y, self.labels or ())
            if not word:
                empty_count += 1
                continue
            bw = rr - l
            bh = bb - t
            lines.append({
                "text": word[:120],
                "bbox": [l, t, bw, bh],
                "center": [l + bw // 2, t + bh // 2],
                "confidence": conf,
            })
        ocr_ms = _round_ms((time.perf_counter() - t_ocr0) * 1000.0)
        lines.sort(key=lambda z: (z["bbox"][1] // 12, z["bbox"][0]))

        total_ms = _round_ms((time.perf_counter() - t_total0) * 1000.0)
        return {
            "backend": BACKEND_NAME,
            "providers": list(self.providers),
            "width": w,
            "height": h,
            "crop_x": crop_x,
            "crop_y": crop_y,
            "det_input_wh": [det_w, det_h],
            "threads": self.threads,
            "max_boxes": max_boxes,
            "num_raw_boxes": len(raw_boxes),
            "num_crops": len(crops),
            "num_nonempty": len(lines),
            "empty_crop_count": empty_count,
            "lines": lines,
            "timing_ms": {
                "load_ms": load_ms,
                "decode_ms": decode_ms,
                "det_preproc_ms": det_preproc_ms,
                "det_ms": det_ms,
                "postproc_ms": postproc_ms,
                "ocr_preproc_ms": ocr_preproc_ms,
                "ocr_ms": ocr_ms,
                "total_ms": total_ms,
            },
        }


def handle_request(engine: Any, req: Dict[str, Any]) -> Tuple[Dict[str, Any], bool]:
    """Process one decoded JSON request. Returns (response_dict, should_exit)."""
    req_id = req.get("id")
    op = str(req.get("op") or "").strip().lower()
    if op == "ping":
        return {
            "id": req_id,
            "ok": True,
            "op": "ping",
            "backend": BACKEND_NAME,
            "loaded": bool(getattr(engine, "loaded", False)),
            "providers": list(getattr(engine, "providers", [])),
            "config": engine.config_dict() if hasattr(engine, "config_dict") else {},
        }, False
    if op == "warmup":
        try:
            payload = engine.warmup()
            return {"id": req_id, "ok": True, "op": "warmup", **payload}, False
        except WorkerError as exc:
            return {"id": req_id, "ok": False, "op": "warmup", "error_code": exc.error_code, "error": exc.message}, False
        except Exception as exc:
            return {"id": req_id, "ok": False, "op": "warmup", "error_code": "warmup_failed", "error": str(exc)[:240]}, False
    if op == "ocr":
        try:
            payload = engine.recognize(req)
            return {"id": req_id, "ok": True, "op": "ocr", **payload}, False
        except WorkerError as exc:
            return {"id": req_id, "ok": False, "op": "ocr", "error_code": exc.error_code, "error": exc.message}, False
        except Exception as exc:
            return {"id": req_id, "ok": False, "op": "ocr", "error_code": "ocr_failed", "error": str(exc)[:240]}, False
    if op == "shutdown":
        return {"id": req_id, "ok": True, "op": "shutdown"}, True
    return {
        "id": req_id,
        "ok": False,
        "op": op or None,
        "error_code": "unknown_op",
        "error": f"Unsupported op: {op or '<empty>'}",
    }, False


def serve_stdio(engine: Any, stdin: Any = None, stdout: Any = None) -> int:
    in_stream = stdin if stdin is not None else sys.stdin
    out_stream = stdout if stdout is not None else sys.stdout
    for raw_line in in_stream:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            resp = {"id": None, "ok": False, "error_code": "invalid_json", "error": str(exc)[:160]}
            out_stream.write(json.dumps(resp, ensure_ascii=False) + "\n")
            out_stream.flush()
            continue
        if not isinstance(req, dict):
            resp = {"id": None, "ok": False, "error_code": "invalid_request", "error": "JSON object required"}
            out_stream.write(json.dumps(resp, ensure_ascii=False) + "\n")
            out_stream.flush()
            continue
        resp, should_exit = handle_request(engine, req)
        out_stream.write(json.dumps(resp, ensure_ascii=False) + "\n")
        out_stream.flush()
        if should_exit:
            return 0
    return 0


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Persistent CPU-only PP-OCRv6 JSON-lines worker")
    ap.add_argument("--model-dir", default=DEFAULT_MODEL_DIR)
    ap.add_argument("--det-width", type=int, default=DEFAULT_DET_WIDTH)
    ap.add_argument("--det-height", type=int, default=DEFAULT_DET_HEIGHT)
    ap.add_argument("--threads", type=int, default=DEFAULT_THREADS)
    ap.add_argument("--det-thr", type=float, default=DEFAULT_DET_THR)
    ap.add_argument("--min-area", type=int, default=DEFAULT_MIN_AREA)
    ap.add_argument("--max-boxes", type=int, default=DEFAULT_MAX_BOXES)
    ap.add_argument("--expand-ratio", type=float, default=DEFAULT_EXPAND_RATIO)
    ap.add_argument("--eager-load", action="store_true", help="Load ONNX models and run warmup before serving stdin")
    return ap.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    # Enforce CPU-only visibility defensively inside worker process too.
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    args = parse_args(argv)

    def _on_term(_signum: int, _frame: Any) -> None:
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _on_term)
    signal.signal(signal.SIGINT, _on_term)

    engine = PpocrEngine(
        model_dir=args.model_dir,
        det_width=args.det_width,
        det_height=args.det_height,
        threads=args.threads,
        det_thr=args.det_thr,
        min_area=args.min_area,
        max_boxes=args.max_boxes,
        expand_ratio=args.expand_ratio,
    )
    if args.eager_load:
        try:
            engine.warmup()
        except Exception as exc:
            # Keep serving so callers receive structured error_code on ping/ocr.
            sys.stderr.write(f"ppocr_worker eager_load failed: {exc}\n")
            sys.stderr.flush()
    try:
        return serve_stdio(engine)
    except SystemExit:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
