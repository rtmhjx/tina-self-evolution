import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "src"
WORKER_SCRIPT = SRC_DIR / "ppocr_worker.py"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

import ppocr_worker as pw  # noqa: E402


class FakeEngine:
    def __init__(self, loaded=True, providers=None, warmup_resp=None, ocr_resp=None, error=None):
        self.loaded = loaded
        self.providers = providers if providers is not None else ["CPUExecutionProvider"]
        self.warmup_resp = warmup_resp or {
            "backend": "ppocrv6_cpu",
            "providers": ["CPUExecutionProvider"],
            "load_ms": 12.5,
            "warmup_ms": 20.1,
        }
        self.ocr_resp = ocr_resp or {
            "backend": "ppocrv6_cpu",
            "providers": ["CPUExecutionProvider"],
            "width": 1920,
            "height": 1080,
            "crop_x": 0,
            "crop_y": 0,
            "det_input_wh": [960, 544],
            "threads": 4,
            "max_boxes": 150,
            "lines": [
                {"text": "我知道了", "bbox": [926, 627, 64, 24], "center": [958, 639], "confidence": 1.0}
            ],
            "timing_ms": {"total_ms": 100.0},
        }
        self.error = error
        self.calls = []

    def config_dict(self):
        return {"det_width": 960, "det_height": 544, "threads": 4, "max_boxes": 150}

    def warmup(self):
        self.calls.append(("warmup", None))
        if self.error:
            raise self.error
        self.loaded = True
        return self.warmup_resp

    def recognize(self, req):
        self.calls.append(("ocr", req))
        if self.error:
            raise self.error
        return self.ocr_resp


class TestPpocrWorkerUnit(unittest.TestCase):
    def test_defaults_match_w1139_best_params(self):
        args = pw.parse_args([])
        self.assertEqual(args.model_dir, "models/ppocr")
        self.assertEqual(args.det_width, 960)
        self.assertEqual(args.det_height, 544)
        self.assertEqual(args.threads, 4)
        self.assertEqual(args.max_boxes, 150)
        self.assertAlmostEqual(args.det_thr, 0.32)
        self.assertAlmostEqual(args.expand_ratio, 0.39)

    def test_connected_boxes_8conn_area_sort_and_max_boxes_over_36(self):
        # Build a 20x100 grid with 45 disconnected 2x2 components (area=4) plus one 4x4 block (area=16).
        w, h = 200, 30
        mask = [[0] * w for _ in range(h)]
        for i in range(45):
            x0 = i * 4
            mask[1][x0] = 1
            mask[1][x0 + 1] = 1
            mask[2][x0] = 1
            mask[2][x0 + 1] = 1
        # Diagonal-only 8-connected block of size 4x4 bounding box
        for d in range(4):
            mask[10 + d][20 + d] = 1

        boxes_all = pw.connected_boxes(mask, min_area=4, max_boxes=150)
        self.assertEqual(len(boxes_all), 46)
        # Largest bbox (4x4 = 16) comes first
        self.assertEqual(boxes_all[0][:5], (20, 10, 4, 4, 16))
        self.assertEqual(boxes_all[0][5], 4)

        # Truncation at max_boxes=36 drops smaller ones, default 150 keeps all 46
        boxes_36 = pw.connected_boxes(mask, min_area=4, max_boxes=36)
        self.assertEqual(len(boxes_36), 36)
        self.assertEqual(pw.connected_boxes([[0, 0], [0, 0]], min_area=1, max_boxes=10), [])

    def test_clamp_crop_and_scale_det_box(self):
        self.assertEqual(pw.clamp_crop_xyxy(None, 100, 80), (None, None))
        self.assertEqual(pw.clamp_crop_xyxy([-5, 10.2, 50.1, 999], 100, 80), ((0, 10, 51, 80), None))
        self.assertEqual(pw.clamp_crop_xyxy([50, 10, 50, 30], 100, 80), (None, "invalid_crop"))
        self.assertEqual(pw.clamp_crop_xyxy([120, 10, 160, 40], 100, 80), (None, "empty_crop"))
        self.assertEqual(pw.clamp_crop_xyxy([True, 0, 10, 10], 100, 80), (None, "invalid_crop"))
        self.assertEqual(pw.clamp_crop_xyxy([1, 2, 3], 100, 80), (None, "invalid_crop"))

        scaled = pw.scale_det_box((100, 100, 20, 10, 200, 150), pred_w=960, pred_h=544, img_w=1920, img_h=1088, expand_ratio=0.39)
        self.assertIsNotNone(scaled)
        l, t, r, b = scaled
        self.assertLess(l, 200)
        self.assertGreater(r, 240)
        self.assertEqual(pw.scale_det_box((0, 0, 1, 1, 1, 1), pred_w=1000, pred_h=1000, img_w=10, img_h=10, expand_ratio=0.0), None)

    def test_decode_ctc_greedy_and_dict_layout(self):
        labels = ["", "我", "知", "道", "了", " "]
        # Sequence: blank, 我, 我, blank, 知, 道, 了, 了
        logits = [
            [0.9, 0.1, 0.0, 0.0, 0.0, 0.0],
            [0.1, 0.9, 0.0, 0.0, 0.0, 0.0],
            [0.1, 0.8, 0.0, 0.0, 0.0, 0.0],
            [0.9, 0.0, 0.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 0.95, 0.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 0.85, 0.0, 0.0],
            [0.0, 0.0, 0.0, 0.0, 0.90, 0.0],
            [0.0, 0.0, 0.0, 0.0, 0.70, 0.0],
        ]
        word, conf = pw.decode_ctc_greedy(logits, labels)
        self.assertEqual(word, "我知道了")
        self.assertAlmostEqual(conf, (0.9 + 0.95 + 0.85 + 0.90) / 4, places=4)
        self.assertEqual(pw.decode_ctc_greedy([[0.9, 0.1]], labels), ("", 0.0))

        with tempfile.TemporaryDirectory() as td:
            dpath = Path(td) / "dict.txt"
            dpath.write_text("a\nb\n中\n", encoding="utf-8")
            self.assertEqual(pw.load_dict_labels(dpath), ["", "a", "b", "中", " "])

    def test_engine_missing_models_raises_worker_error(self):
        with tempfile.TemporaryDirectory() as td:
            eng = pw.PpocrEngine(model_dir=td)
            with self.assertRaises(pw.WorkerError) as ctx:
                eng.ensure_loaded()
            self.assertEqual(ctx.exception.error_code, "model_not_found")

    def test_serve_stdio_protocol_and_error_resilience(self):
        eng = FakeEngine(loaded=False)
        stdin = io.StringIO(
            "\n".join([
                "{not valid json",
                "[]",
                json.dumps({"id": 1, "op": "ping"}),
                json.dumps({"id": 2, "op": "bogus"}),
                json.dumps({"id": 3, "op": "warmup"}),
                json.dumps({"id": 4, "op": "ocr", "image_path": "/tmp/x.jpg"}),
                json.dumps({"id": 5, "op": "shutdown"}),
                json.dumps({"id": 6, "op": "ping"}),  # must not run after shutdown
            ]) + "\n"
        )
        stdout = io.StringIO()
        rc = pw.serve_stdio(eng, stdin=stdin, stdout=stdout)
        self.assertEqual(rc, 0)
        lines = [json.loads(line) for line in stdout.getvalue().strip().splitlines()]
        self.assertEqual(len(lines), 7)
        self.assertEqual(lines[0]["error_code"], "invalid_json")
        self.assertEqual(lines[1]["error_code"], "invalid_request")
        self.assertTrue(lines[2]["ok"])
        self.assertEqual(lines[2]["op"], "ping")
        self.assertFalse(lines[2]["loaded"])
        self.assertEqual(lines[3]["error_code"], "unknown_op")
        self.assertTrue(lines[4]["ok"])
        self.assertEqual(lines[4]["op"], "warmup")
        self.assertTrue(lines[5]["ok"])
        self.assertEqual(lines[5]["lines"][0]["text"], "我知道了")
        self.assertTrue(lines[6]["ok"])
        self.assertEqual(lines[6]["op"], "shutdown")

        # WorkerError propagates cleanly without exiting loop
        err_eng = FakeEngine(error=pw.WorkerError("model_not_found", "missing det.onnx"))
        resp, should_exit = pw.handle_request(err_eng, {"id": 9, "op": "ocr"})
        self.assertFalse(should_exit)
        self.assertFalse(resp["ok"])
        self.assertEqual(resp["error_code"], "model_not_found")

    def test_subprocess_stdio_roundtrip_under_stdlib_python(self):
        with tempfile.TemporaryDirectory() as td:
            payload = "\n".join([
                json.dumps({"id": 1, "op": "ping"}),
                "{bad",
                json.dumps({"id": 2, "op": "ocr", "image_path": "missing.jpg"}),
                json.dumps({"id": 3, "op": "shutdown"}),
            ]) + "\n"
            proc = subprocess.run(
                [sys.executable, "-B", str(WORKER_SCRIPT), "--model-dir", td],
                input=payload,
                text=True,
                capture_output=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            out = [json.loads(line) for line in proc.stdout.strip().splitlines()]
            self.assertEqual(len(out), 4)
            self.assertTrue(out[0]["ok"])
            self.assertEqual(out[0]["config"]["det_width"], 960)
            self.assertEqual(out[0]["config"]["det_height"], 544)
            self.assertEqual(out[0]["config"]["threads"], 4)
            self.assertEqual(out[0]["config"]["max_boxes"], 150)
            self.assertEqual(out[1]["error_code"], "invalid_json")
            self.assertEqual(out[2]["error_code"], "model_not_found")
            self.assertTrue(out[3]["ok"])
            self.assertEqual(out[3]["op"], "shutdown")


if __name__ == "__main__":
    unittest.main()
