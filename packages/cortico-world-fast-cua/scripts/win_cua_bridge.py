#!/usr/bin/env python3
"""Windows Session-1 HTTP CUA Bridge for cortico-world-fast-cua@0.1.8 (W-1134 stage 1).

Target runtime: C:\\Python314\\python.exe (stdlib + Pillow/PIL; optional mss + winrt-Windows.Media.Ocr).
Binds to 127.0.0.1:18795 by default and requires Authorization: Bearer <token>
verified via hmac.compare_digest on every route.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import ctypes
from ctypes import wintypes
import hmac
import importlib.util
import io
import json
import os
import queue
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, quote, urlparse

VERSION = "0.1.8-w1134"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18795
DEFAULT_TOKEN_ENV = "TINA_WIN_CUA_TOKEN"
DEFAULT_TOKEN_FILE = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "TinaCUA", "bridge.token")
MAX_BODY_BYTES = 1024 * 1024
MAX_COORD = 16384
MAX_TEXT_LEN = 2000
MAX_WAIT_MS = 10000
MAX_HOLD_MS = 10000
MAX_DRAG_STEPS = 100
MAX_DRAG_DURATION_MS = 5000
MAX_SCROLL_AMOUNT = 100
MAX_WHEEL_DELTA = 12000
ASCII_SENDINPUT_MAX_LEN = 120
MAX_UPSCALE_FACTOR = 4.0
KEEP_ALIVE_TIMEOUT_SEC = 30
KEEP_ALIVE_MAX_REQUESTS = 200
DEFAULT_OCR_LANG = "zh-Hans-CN"
MAX_OCR_TIMEOUT_SEC = 30.0
MAX_WINDOW_TITLE_LEN = 256

# Win32 constants
SW_SHOW = 5
SW_RESTORE = 9

PW_CLIENTONLY = 0x00000001
PW_RENDERFULLCONTENT = 0x00000002
DIB_RGB_COLORS = 0
BI_RGB = 0
COINIT_MULTITHREADED = 0x0

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_ABSOLUTE = 0x8000

KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004

WHEEL_DELTA = 120
SM_CXSCREEN = 0
SM_CYSCREEN = 1

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

# Key name -> Windows Virtual-Key (VK) code map (normalized lowercase keys)
KEY_NAME_MAP: dict[str, int] = {
    "return": 0x0D,
    "enter": 0x0D,
    "escape": 0x1B,
    "esc": 0x1B,
    "tab": 0x09,
    "backspace": 0x08,
    "bs": 0x08,
    "space": 0x20,
    "spacebar": 0x20,
    "up": 0x26,
    "down": 0x28,
    "left": 0x25,
    "right": 0x27,
    "ctrl": 0x11,
    "control": 0x11,
    "control_l": 0xA2,
    "lctrl": 0xA2,
    "control_r": 0xA3,
    "rctrl": 0xA3,
    "alt": 0x12,
    "alt_l": 0xA4,
    "lalt": 0xA4,
    "alt_r": 0xA5,
    "ralt": 0xA5,
    "shift": 0x10,
    "shift_l": 0xA0,
    "lshift": 0xA0,
    "shift_r": 0xA1,
    "rshift": 0xA1,
    "win": 0x5B,
    "super_l": 0x5B,
    "meta_l": 0x5B,
    "lwin": 0x5B,
    "super_r": 0x5C,
    "meta_r": 0x5C,
    "rwin": 0x5C,
    "delete": 0x2E,
    "del": 0x2E,
    "insert": 0x2D,
    "ins": 0x2D,
    "home": 0x24,
    "end": 0x23,
    "page_up": 0x21,
    "pageup": 0x21,
    "pgup": 0x21,
    "prior": 0x21,
    "page_down": 0x22,
    "pagedown": 0x22,
    "pgdn": 0x22,
    "next": 0x22,
    "caps_lock": 0x14,
    "capslock": 0x14,
    "num_lock": 0x90,
    "print_screen": 0x2C,
    "pause": 0x13,
    "minus": 0xBD,
    "-": 0xBD,
    "equal": 0xBB,
    "=": 0xBB,
    "bracketleft": 0xDB,
    "[": 0xDB,
    "bracketright": 0xDD,
    "]": 0xDD,
    "backslash": 0xDC,
    "\\": 0xDC,
    "semicolon": 0xBA,
    ";": 0xBA,
    "apostrophe": 0xDE,
    "'": 0xDE,
    "comma": 0xBC,
    ",": 0xBC,
    "period": 0xBE,
    ".": 0xBE,
    "slash": 0xBF,
    "/": 0xBF,
    "grave": 0xC0,
    "`": 0xC0,
}
for _i in range(1, 13):
    KEY_NAME_MAP[f"f{_i}"] = 0x6F + _i
for _ch in "abcdefghijklmnopqrstuvwxyz":
    KEY_NAME_MAP[_ch] = ord(_ch.upper())
for _d in "0123456789":
    KEY_NAME_MAP[_d] = ord(_d)

EXTENDED_VKS: frozenset[int] = frozenset({
    0x21, 0x22, 0x23, 0x24,  # PgUp, PgDn, End, Home
    0x25, 0x26, 0x27, 0x28,  # Left, Up, Right, Down
    0x2C, 0x2D, 0x2E,        # PrintScreen, Insert, Delete
    0x5B, 0x5C, 0x5D,        # LWin, RWin, Apps
    0x6F,                    # Numpad Divide
    0x90,                    # NumLock
    0xA3, 0xA5,              # RControl, RMenu
})


def resolve_key_vk(name: str) -> int:
    """Resolve a human/X11/Windows key token to a Windows VK code."""
    if not isinstance(name, str):
        raise ValueError(f"Invalid key name: {name!r}")
    token = name.strip().lower()
    if not token:
        raise ValueError("Key name cannot be empty")
    vk = KEY_NAME_MAP.get(token)
    if vk is None:
        raise ValueError(f"Unsupported key name: {name!r}")
    return vk


def parse_hwnd(raw: Any) -> int:
    """Parse hex ('0x...') or decimal hwnd integer."""
    if isinstance(raw, bool) or raw is None:
        raise ValueError(f"Invalid hwnd: {raw!r}")
    if isinstance(raw, int):
        val = raw
    elif isinstance(raw, str):
        s = raw.strip()
        if not s:
            raise ValueError("hwnd cannot be empty")
        if s.lower().startswith("0x"):
            val = int(s, 16)
        elif s.isdigit():
            val = int(s, 10)
        else:
            raise ValueError(f"Invalid hwnd format: {raw!r}")
    else:
        raise ValueError(f"Invalid hwnd type: {type(raw).__name__}")
    if val <= 0:
        raise ValueError(f"hwnd must be positive: {raw!r}")
    return val


def is_short_printable_ascii(text: str) -> bool:
    """True when text is short single-line printable ASCII suitable for KEYEVENTF_UNICODE."""
    if len(text) > ASCII_SENDINPUT_MAX_LEN:
        return False
    return all(0x20 <= ord(ch) <= 0x7E for ch in text)


SUPPORTED_RESAMPLES: tuple[str, ...] = ("lanczos", "bilinear")
DEFAULT_RESAMPLE = "bilinear"
SUPPORTED_CAPTURE_METHODS: tuple[str, ...] = ("auto", "print_window", "screen", "mss", "pillow")
_INT_TOKEN_RE = re.compile(r"^[+-]?\d+$")


class BridgeError(Exception):
    """Structured HTTP error with status code, machine error_code, and optional metadata."""

    def __init__(
        self,
        status: int,
        error_code: str,
        message: str,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error_code = error_code
        self.message = message
        self.extra = extra or {}

    def to_payload(self) -> dict[str, Any]:
        body: dict[str, Any] = {
            "ok": False,
            "error_code": self.error_code,
            "error": self.message,
        }
        body.update(self.extra)
        return body


def detect_mss_module() -> Any | None:
    """Import mss if available; return None when not installed."""
    try:
        import mss  # type: ignore[import-not-found]
        return mss
    except (ImportError, ModuleNotFoundError):
        return None


def detect_winrt_ocr_available() -> bool:
    """Check whether required winrt-Windows.Media.Ocr modules are importable."""
    required = (
        "winrt.windows.media.ocr",
        "winrt.windows.graphics.imaging",
        "winrt.windows.storage.streams",
        "winrt.windows.globalization",
    )
    try:
        return all(importlib.util.find_spec(mod) is not None for mod in required)
    except (ImportError, ModuleNotFoundError, ValueError):
        return False


def parse_method_param(raw: str | None) -> str:
    """Parse capture method ('auto', 'print_window', 'screen', 'mss', 'pillow')."""
    if raw is None:
        return "auto"
    if not isinstance(raw, str):
        raise ValueError(f"Invalid method parameter type: {type(raw).__name__}")
    mode = raw.strip().lower()
    if not mode:
        return "auto"
    if mode not in SUPPORTED_CAPTURE_METHODS:
        raise ValueError(
            f"Invalid method {raw!r}: expected one of {', '.join(SUPPORTED_CAPTURE_METHODS)}"
        )
    return mode


def parse_roi_input(raw: Any) -> tuple[int, int, int, int] | None:
    """Parse ROI crop from 'x1,y1,x2,y2' string or [x1, y1, x2, y2] list/tuple."""
    if raw is None:
        return None
    if isinstance(raw, str):
        return parse_crop_param(raw) if raw.strip() else None
    if isinstance(raw, (list, tuple)):
        if len(raw) != 4:
            raise ValueError(f"Invalid roi format {raw!r}: expected 4 integers [x1,y1,x2,y2]")
        coords: list[int] = []
        for item in raw:
            if isinstance(item, bool) or not isinstance(item, (int, str)):
                raise ValueError(f"Invalid roi coordinate {item!r}: expected integer")
            if isinstance(item, str):
                s = item.strip()
                if not _INT_TOKEN_RE.match(s):
                    raise ValueError(f"Invalid roi coordinate {item!r}: expected integer")
                val = int(s, 10)
            else:
                val = int(item)
            if abs(val) > MAX_COORD:
                raise ValueError(f"ROI coordinate {val} out of bounds [-{MAX_COORD}..{MAX_COORD}]")
            coords.append(val)
        x1, y1, x2, y2 = coords
        if x2 <= x1 or y2 <= y1:
            raise ValueError(f"Invalid roi rect ({x1}, {y1}, {x2}, {y2}): x2>x1 and y2>y1 required")
        return (x1, y1, x2, y2)
    raise ValueError(f"Invalid roi parameter type: {type(raw).__name__}")


def crop_bgra_buffer(
    bgra: bytes,
    width: int,
    height: int,
    rect: tuple[int, int, int, int],
) -> tuple[bytes, int, int]:
    """Crop a top-down 32-bit BGRA buffer to local rect (x1, y1, x2, y2)."""
    x1, y1, x2, y2 = rect
    if x1 < 0 or y1 < 0 or x2 > width or y2 > height or x2 <= x1 or y2 <= y1:
        raise ValueError(f"Invalid BGRA crop rect {rect} for image {width}x{height}")
    if x1 == 0 and y1 == 0 and x2 == width and y2 == height:
        return bgra, width, height
    stride = width * 4
    row_bytes = (x2 - x1) * 4
    x_off = x1 * 4
    mv = memoryview(bgra)
    out = bytearray(row_bytes * (y2 - y1))
    dst_off = 0
    for row in range(y1, y2):
        src_start = row * stride + x_off
        out[dst_off : dst_off + row_bytes] = mv[src_start : src_start + row_bytes]
        dst_off += row_bytes
    return bytes(out), x2 - x1, y2 - y1


def parse_crop_param(raw: str | None) -> tuple[int, int, int, int] | None:
    """Parse 'x1,y1,x2,y2' integer screen-pixel ROI crop string."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError(f"Invalid crop parameter type: {type(raw).__name__}")
    text = raw.strip()
    if not text:
        raise ValueError("Invalid crop parameter: cannot be empty")
    parts = [p.strip() for p in text.split(",")]
    if len(parts) != 4:
        raise ValueError(f"Invalid crop format {raw!r}: expected 'x1,y1,x2,y2'")
    coords: list[int] = []
    for part in parts:
        if not _INT_TOKEN_RE.match(part):
            raise ValueError(f"Invalid crop coordinate {part!r} in {raw!r}: expected integer")
        val = int(part, 10)
        if abs(val) > MAX_COORD:
            raise ValueError(f"Crop coordinate {val} out of bounds [-{MAX_COORD}..{MAX_COORD}]")
        coords.append(val)
    x1, y1, x2, y2 = coords
    if x2 <= x1 or y2 <= y1:
        raise ValueError(f"Invalid crop rect ({x1}, {y1}, {x2}, {y2}): x2>x1 and y2>y1 required")
    return (x1, y1, x2, y2)


def parse_resample_param(raw: str | None) -> str:
    """Parse and validate screenshot resampling algorithm ('bilinear' default, or 'lanczos')."""
    if raw is None:
        return DEFAULT_RESAMPLE
    if not isinstance(raw, str):
        raise ValueError(f"Invalid resample parameter type: {type(raw).__name__}")
    mode = raw.strip().lower()
    if not mode:
        return DEFAULT_RESAMPLE
    if mode not in SUPPORTED_RESAMPLES:
        raise ValueError(f"Invalid resample mode {raw!r}: expected 'lanczos' or 'bilinear'")
    return mode


def parse_bool_param(raw: str | None, name: str = "flag") -> bool:
    """Parse query flag string ('1'/'true'/'yes'/'on' vs '0'/'false'/'no'/'off')."""
    if raw is None:
        return False
    if not isinstance(raw, str):
        raise ValueError(f"Invalid boolean parameter {name} type: {type(raw).__name__}")
    norm = raw.strip().lower()
    if not norm or norm in ("0", "false", "no", "off"):
        return False
    if norm in ("1", "true", "yes", "on"):
        return True
    raise ValueError(f"Invalid boolean parameter {name}={raw!r}: expected 0|1|true|false")


def clamp_bbox(
    left: int,
    top: int,
    right: int,
    bottom: int,
    screen_w: int,
    screen_h: int,
) -> tuple[int, int, int, int]:
    """Clamp a window rect to primary screen bounds [0, 0, screen_w, screen_h]."""
    cl = max(0, min(screen_w, int(left)))
    ct = max(0, min(screen_h, int(top)))
    cr = max(0, min(screen_w, int(right)))
    cb = max(0, min(screen_h, int(bottom)))
    if cr <= cl or cb <= ct:
        raise ValueError(
            f"Clamped capture rect is empty: ({cl}, {ct}, {cr}, {cb}) for screen {screen_w}x{screen_h}"
        )
    return (cl, ct, cr, cb)


def compute_resize_dims(
    orig_w: int,
    orig_h: int,
    max_width: int,
    max_height: int,
    allow_upscale: bool = False,
    max_upscale_factor: float = MAX_UPSCALE_FACTOR,
) -> tuple[int, int]:
    """Compute proportional resize dimensions, optionally upscaling up to max_upscale_factor."""
    if orig_w <= 0 or orig_h <= 0:
        raise ValueError(f"Invalid image size: {orig_w}x{orig_h}")
    scale = min(max_width / orig_w, max_height / orig_h)
    if allow_upscale:
        scale = min(scale, max(1.0, float(max_upscale_factor)))
    else:
        scale = min(1.0, scale)
    if scale == 1.0:
        return (orig_w, orig_h)
    target_w = max(1, min(4096, round(orig_w * scale)))
    target_h = max(1, min(4096, round(orig_h * scale)))
    return (target_w, target_h)


def verify_bearer_token(auth_header: str | None, expected_token: str) -> bool:
    """Constant-time Authorization: Bearer <token> check."""
    if not auth_header or not expected_token:
        return False
    parts = auth_header.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return False
    supplied = parts[1].strip()
    if not supplied:
        return False
    return hmac.compare_digest(supplied.encode("utf-8"), expected_token.encode("utf-8"))


def match_window_title(window_title: str, pattern: str | None) -> bool:
    """Case-insensitive substring or regex match on window title."""
    if not pattern:
        return True
    if pattern.lower() in window_title.lower():
        return True
    try:
        return re.search(pattern, window_title, re.IGNORECASE) is not None
    except re.error:
        return False


def _clamp_int(val: Any, name: str, lo: int, hi: int, default: int | None = None) -> int:
    if val is None or val == "":
        if default is not None:
            return default
        raise ValueError(f"Missing integer field: {name}")
    if isinstance(val, bool):
        raise ValueError(f"Invalid integer field {name}: {val!r}")
    try:
        num = round(float(val))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid integer field {name}: {val!r}") from exc
    if num < lo or num > hi:
        raise ValueError(f"Field {name}={num} out of bounds [{lo}..{hi}]")
    return int(num)


def _load_token(token_file: str | None, token_env: str | None) -> str:
    if token_env:
        env_val = os.environ.get(token_env, "").strip()
        if env_val:
            return env_val
    if token_file and os.path.isfile(token_file):
        with open(token_file, "r", encoding="utf-8") as fh:
            file_val = fh.read().strip()
        if file_val:
            return file_val
    return ""


class WinRTOcrWorker:
    """Dedicated MTA daemon thread executing Windows.Media.Ocr without COM STA deadlocks."""

    def __init__(self, available: bool | None = None) -> None:
        self._available = (
            bool(available)
            if available is not None
            else (sys.platform == "win32" and detect_winrt_ocr_available())
        )
        self._queue: queue.Queue[Any] = queue.Queue()
        self._start_lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._closed = False

    @property
    def available(self) -> bool:
        return self._available

    def _ensure_started(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        with self._start_lock:
            if self._closed:
                raise BridgeError(503, "ocr_worker_closed", "WinRT OCR worker is closed")
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(
                    target=self._run_loop,
                    name="winrt-ocr-mta",
                    daemon=True,
                )
                self._thread.start()

    def _run_loop(self) -> None:
        com_initialized = False
        ole32 = None
        if sys.platform == "win32":
            try:
                ole32 = ctypes.windll.ole32
                hr = ole32.CoInitializeEx(None, COINIT_MULTITHREADED)
                # S_OK (0) or S_FALSE (1) require matching CoUninitialize.
                com_initialized = hr in (0, 1)
            except OSError:
                com_initialized = False

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        engines: dict[str, Any] = {}
        try:
            while True:
                item = self._queue.get()
                if item is None:
                    break
                bgra_bytes, width, height, lang_tag, done_event, box = item
                try:
                    box["result"] = loop.run_until_complete(
                        self._recognize_async(engines, bgra_bytes, width, height, lang_tag)
                    )
                except Exception as exc:  # noqa: BLE001
                    box["error"] = exc
                finally:
                    done_event.set()
        finally:
            try:
                loop.close()
            except Exception:  # noqa: BLE001
                pass
            if com_initialized and ole32 is not None:
                try:
                    ole32.CoUninitialize()
                except Exception:  # noqa: BLE001
                    pass

    @staticmethod
    def _list_available_languages(ocr_engine_cls: Any) -> list[str]:
        try:
            langs = getattr(ocr_engine_cls, "available_recognizer_languages", None)
            if langs is None and hasattr(ocr_engine_cls, "get_available_recognizer_languages"):
                langs = ocr_engine_cls.get_available_recognizer_languages()
            if langs is None:
                return []
            return [str(getattr(lang, "language_tag", lang)) for lang in langs]
        except Exception:  # noqa: BLE001
            return []

    async def _recognize_async(
        self,
        engines: dict[str, Any],
        bgra_bytes: bytes,
        width: int,
        height: int,
        lang_tag: str,
    ) -> dict[str, Any]:
        from winrt.windows.globalization import Language  # type: ignore[import-not-found]
        from winrt.windows.graphics.imaging import (  # type: ignore[import-not-found]
            BitmapAlphaMode,
            BitmapPixelFormat,
            SoftwareBitmap,
        )
        from winrt.windows.media.ocr import OcrEngine  # type: ignore[import-not-found]
        from winrt.windows.storage.streams import DataWriter  # type: ignore[import-not-found]

        t0 = time.perf_counter()
        cache_key = "__auto__" if lang_tag.lower() == "auto" else lang_tag.lower()
        eng_entry = engines.get(cache_key)
        if eng_entry is None:
            if cache_key == "__auto__":
                eng = OcrEngine.try_create_from_user_profile_languages()
                if eng is None:
                    avail = self._list_available_languages(OcrEngine)
                    raise BridgeError(
                        400,
                        "ocr_language_unavailable",
                        "No WinRT OCR recognizer available for user profile languages",
                        extra={"available_languages": avail},
                    )
                used_lang = str(eng.recognizer_language.language_tag)
            else:
                eng = OcrEngine.try_create_from_language(Language(lang_tag))
                if eng is None:
                    avail = self._list_available_languages(OcrEngine)
                    raise BridgeError(
                        400,
                        "ocr_language_unavailable",
                        f"WinRT OCR language not installed: {lang_tag!r}",
                        extra={"requested_lang": lang_tag, "available_languages": avail},
                    )
                used_lang = str(eng.recognizer_language.language_tag)
            eng_entry = (eng, used_lang)
            engines[cache_key] = eng_entry

        eng, used_lang = eng_entry
        writer = DataWriter()
        writer.write_bytes(bgra_bytes if isinstance(bgra_bytes, bytes) else bytes(bgra_bytes))
        buf = writer.detach_buffer()
        sb = SoftwareBitmap.create_copy_from_buffer(
            buf,
            BitmapPixelFormat.BGRA8,
            int(width),
            int(height),
            BitmapAlphaMode.IGNORE,
        )
        ocr_result = await eng.recognize_async(sb)
        lines: list[dict[str, Any]] = []
        for ln in ocr_result.lines:
            words = list(ln.words)
            if words:
                min_x = min(float(wd.bounding_rect.x) for wd in words)
                min_y = min(float(wd.bounding_rect.y) for wd in words)
                max_x = max(float(wd.bounding_rect.x) + float(wd.bounding_rect.width) for wd in words)
                max_y = max(float(wd.bounding_rect.y) + float(wd.bounding_rect.height) for wd in words)
                bbox = [
                    round(min_x),
                    round(min_y),
                    round(max(0.0, max_x - min_x)),
                    round(max(0.0, max_y - min_y)),
                ]
            else:
                bbox = [0, 0, 0, 0]
            lines.append({"text": str(ln.text), "bbox": bbox})
        ocr_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return {"lang": used_lang, "ocr_ms": ocr_ms, "lines": lines}

    def recognize_bgra(
        self,
        bgra_bytes: bytes,
        width: int,
        height: int,
        lang: str = DEFAULT_OCR_LANG,
        timeout_sec: float = MAX_OCR_TIMEOUT_SEC,
    ) -> dict[str, Any]:
        if not self._available:
            raise BridgeError(
                501,
                "ocr_unavailable",
                "winrt-Windows.Media.Ocr is not installed on this host",
            )
        if width <= 0 or height <= 0:
            raise ValueError(f"Invalid OCR image size: {width}x{height}")
        expected_len = width * height * 4
        if len(bgra_bytes) != expected_len:
            raise ValueError(f"Invalid BGRA buffer length: got {len(bgra_bytes)}, expected {expected_len}")
        lang_tag = (lang or DEFAULT_OCR_LANG).strip() or DEFAULT_OCR_LANG
        self._ensure_started()
        done_event = threading.Event()
        box: dict[str, Any] = {}
        self._queue.put((bgra_bytes, width, height, lang_tag, done_event, box))
        if not done_event.wait(timeout=timeout_sec):
            raise BridgeError(504, "ocr_timeout", f"WinRT OCR timed out after {timeout_sec:.1f}s")
        if "error" in box:
            err = box["error"]
            if isinstance(err, BridgeError):
                raise err
            raise BridgeError(500, "ocr_failed", f"{type(err).__name__}: {err}")
        return box["result"]

    def close(self) -> None:
        self._closed = True
        if self._thread is not None and self._thread.is_alive():
            self._queue.put(None)
            self._thread.join(timeout=2.0)


class Win32Backend:
    """Windows Session-1 Win32 + mss/PIL + PrintWindow + WinRT OCR backend."""

    def __init__(self, ocr_worker: WinRTOcrWorker | None = None) -> None:
        if sys.platform != "win32":
            raise RuntimeError("Win32Backend requires Windows (sys.platform == 'win32')")

        from PIL import Image, ImageGrab  # type: ignore[import-not-found]

        self._Image = Image
        self._ImageGrab = ImageGrab
        self._mss_mod = detect_mss_module()
        self._mss_local = threading.local()
        self._mss_instances: list[Any] = []
        self._mss_lock = threading.Lock()
        self._ocr_worker = ocr_worker if ocr_worker is not None else WinRTOcrWorker()
        self._lock = threading.Lock()
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self._init_structures()
        self._init_signatures()
        self.dpi_aware = self._enable_dpi_awareness()

    def _init_structures(self) -> None:
        ulong_ptr = ctypes.c_size_t

        class MOUSEINPUT(ctypes.Structure):
            _fields_ = [
                ("dx", wintypes.LONG),
                ("dy", wintypes.LONG),
                ("mouseData", wintypes.DWORD),
                ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD),
                ("dwExtraInfo", ulong_ptr),
            ]

        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [
                ("wVk", wintypes.WORD),
                ("wScan", wintypes.WORD),
                ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD),
                ("dwExtraInfo", ulong_ptr),
            ]

        class HARDWAREINPUT(ctypes.Structure):
            _fields_ = [
                ("uMsg", wintypes.DWORD),
                ("wParamL", wintypes.WORD),
                ("wParamH", wintypes.WORD),
            ]

        class _INPUT_UNION(ctypes.Union):
            _fields_ = [
                ("mi", MOUSEINPUT),
                ("ki", KEYBDINPUT),
                ("hi", HARDWAREINPUT),
            ]

        class INPUT(ctypes.Structure):
            _anonymous_ = ("union",)
            _fields_ = [
                ("type", wintypes.DWORD),
                ("union", _INPUT_UNION),
            ]

        class BITMAPINFOHEADER(ctypes.Structure):
            _fields_ = [
                ("biSize", wintypes.DWORD),
                ("biWidth", wintypes.LONG),
                ("biHeight", wintypes.LONG),
                ("biPlanes", wintypes.WORD),
                ("biBitCount", wintypes.WORD),
                ("biCompression", wintypes.DWORD),
                ("biSizeImage", wintypes.DWORD),
                ("biXPelsPerMeter", wintypes.LONG),
                ("biYPelsPerMeter", wintypes.LONG),
                ("biClrUsed", wintypes.DWORD),
                ("biClrImportant", wintypes.DWORD),
            ]

        class BITMAPINFO(ctypes.Structure):
            _fields_ = [
                ("bmiHeader", BITMAPINFOHEADER),
                ("bmiColors", wintypes.DWORD * 3),
            ]

        self._MOUSEINPUT = MOUSEINPUT
        self._KEYBDINPUT = KEYBDINPUT
        self._INPUT = INPUT
        self._BITMAPINFOHEADER = BITMAPINFOHEADER
        self._BITMAPINFO = BITMAPINFO
        self._WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def _init_signatures(self) -> None:
        u = self.user32
        g = self.gdi32
        k = self.kernel32

        u.GetSystemMetrics.argtypes = [ctypes.c_int]
        u.GetSystemMetrics.restype = ctypes.c_int

        u.EnumWindows.argtypes = [self._WNDENUMPROC, wintypes.LPARAM]
        u.EnumWindows.restype = wintypes.BOOL

        u.IsWindow.argtypes = [wintypes.HWND]
        u.IsWindow.restype = wintypes.BOOL

        u.IsWindowVisible.argtypes = [wintypes.HWND]
        u.IsWindowVisible.restype = wintypes.BOOL

        u.IsIconic.argtypes = [wintypes.HWND]
        u.IsIconic.restype = wintypes.BOOL

        u.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        u.GetWindowTextLengthW.restype = ctypes.c_int

        u.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        u.GetWindowTextW.restype = ctypes.c_int

        u.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        u.GetWindowRect.restype = wintypes.BOOL

        u.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        u.ShowWindow.restype = wintypes.BOOL

        u.SetForegroundWindow.argtypes = [wintypes.HWND]
        u.SetForegroundWindow.restype = wintypes.BOOL

        u.BringWindowToTop.argtypes = [wintypes.HWND]
        u.BringWindowToTop.restype = wintypes.BOOL

        u.GetForegroundWindow.argtypes = []
        u.GetForegroundWindow.restype = wintypes.HWND

        u.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        u.GetWindowThreadProcessId.restype = wintypes.DWORD

        u.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
        u.AttachThreadInput.restype = wintypes.BOOL

        u.MapVirtualKeyW.argtypes = [wintypes.UINT, wintypes.UINT]
        u.MapVirtualKeyW.restype = wintypes.UINT

        u.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(self._INPUT), ctypes.c_int]
        u.SendInput.restype = wintypes.UINT

        u.OpenClipboard.argtypes = [wintypes.HWND]
        u.OpenClipboard.restype = wintypes.BOOL

        u.EmptyClipboard.argtypes = []
        u.EmptyClipboard.restype = wintypes.BOOL

        u.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
        u.SetClipboardData.restype = ctypes.c_void_p

        u.CloseClipboard.argtypes = []
        u.CloseClipboard.restype = wintypes.BOOL

        u.GetDC.argtypes = [wintypes.HWND]
        u.GetDC.restype = wintypes.HDC

        u.GetWindowDC.argtypes = [wintypes.HWND]
        u.GetWindowDC.restype = wintypes.HDC

        u.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
        u.ReleaseDC.restype = ctypes.c_int

        u.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
        u.PrintWindow.restype = wintypes.BOOL

        g.CreateCompatibleDC.argtypes = [wintypes.HDC]
        g.CreateCompatibleDC.restype = wintypes.HDC

        g.DeleteDC.argtypes = [wintypes.HDC]
        g.DeleteDC.restype = wintypes.BOOL

        g.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
        g.CreateCompatibleBitmap.restype = wintypes.HBITMAP

        g.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
        g.SelectObject.restype = wintypes.HGDIOBJ

        g.DeleteObject.argtypes = [wintypes.HGDIOBJ]
        g.DeleteObject.restype = wintypes.BOOL

        g.GetDIBits.argtypes = [
            wintypes.HDC,
            wintypes.HBITMAP,
            wintypes.UINT,
            wintypes.UINT,
            ctypes.c_void_p,
            ctypes.POINTER(self._BITMAPINFO),
            wintypes.UINT,
        ]
        g.GetDIBits.restype = ctypes.c_int

        k.GetCurrentThreadId.argtypes = []
        k.GetCurrentThreadId.restype = wintypes.DWORD

        k.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
        k.GlobalAlloc.restype = ctypes.c_void_p

        k.GlobalLock.argtypes = [ctypes.c_void_p]
        k.GlobalLock.restype = ctypes.c_void_p

        k.GlobalUnlock.argtypes = [ctypes.c_void_p]
        k.GlobalUnlock.restype = wintypes.BOOL

        k.GlobalFree.argtypes = [ctypes.c_void_p]
        k.GlobalFree.restype = ctypes.c_void_p

    def _enable_dpi_awareness(self) -> bool:
        try:
            self.user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
            self.user32.SetProcessDpiAwarenessContext.restype = wintypes.BOOL
            ok = bool(self.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)))
            if ok:
                return True
            # ERROR_ACCESS_DENIED (5) means DPI awareness was already locked in.
            if ctypes.get_last_error() == 5:
                return True
        except (AttributeError, OSError):
            pass
        try:
            self.user32.SetProcessDPIAware.argtypes = []
            self.user32.SetProcessDPIAware.restype = wintypes.BOOL
            return bool(self.user32.SetProcessDPIAware())
        except (AttributeError, OSError):
            return False

    def get_screen_size(self) -> tuple[int, int]:
        w = int(self.user32.GetSystemMetrics(SM_CXSCREEN))
        h = int(self.user32.GetSystemMetrics(SM_CYSCREEN))
        return (max(1, w), max(1, h))

    def _get_window_title(self, hwnd: int) -> str:
        length = self.user32.GetWindowTextLengthW(wintypes.HWND(hwnd))
        if length <= 0:
            return ""
        buf = ctypes.create_unicode_buffer(length + 1)
        self.user32.GetWindowTextW(wintypes.HWND(hwnd), buf, length + 1)
        return buf.value

    def _get_window_rect(self, hwnd: int) -> tuple[int, int, int, int]:
        rect = wintypes.RECT()
        if not self.user32.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(rect)):
            raise OSError(f"GetWindowRect failed for hwnd 0x{hwnd:x} (err={ctypes.get_last_error()})")
        return (int(rect.left), int(rect.top), int(rect.right), int(rect.bottom))

    def list_windows(self, title_pattern: str | None = None) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []

        def _enum_cb(hwnd_val: int, _lparam: int) -> bool:
            if not hwnd_val:
                return True
            hwnd_int = int(hwnd_val)
            if not self.user32.IsWindowVisible(wintypes.HWND(hwnd_int)):
                return True
            title = self._get_window_title(hwnd_int).strip()
            if not title or not match_window_title(title, title_pattern):
                return True
            try:
                left, top, right, bottom = self._get_window_rect(hwnd_int)
            except OSError:
                return True
            width = right - left
            height = bottom - top
            if width <= 0 or height <= 0:
                return True
            results.append({
                "hwnd": f"0x{hwnd_int:x}",
                "title": title,
                "x": left,
                "y": top,
                "width": width,
                "height": height,
            })
            return True

        cb = self._WNDENUMPROC(_enum_cb)
        self.user32.EnumWindows(cb, 0)
        return results

    def activate_window(self, hwnd_raw: Any = None, title: str | None = None) -> dict[str, Any]:
        hwnd_int: int | None = None
        if hwnd_raw is not None and str(hwnd_raw).strip() != "":
            hwnd_int = parse_hwnd(hwnd_raw)
            if not self.user32.IsWindow(wintypes.HWND(hwnd_int)):
                raise LookupError(f"Window not found: 0x{hwnd_int:x}")
        elif title:
            candidates = self.list_windows(title)
            if not candidates:
                raise LookupError(f"No visible window matching title: {title!r}")
            candidates.sort(key=lambda w: w["width"] * w["height"], reverse=True)
            hwnd_int = parse_hwnd(candidates[0]["hwnd"])
        else:
            raise ValueError("Either 'hwnd' or 'title' is required")

        hwnd_handle = wintypes.HWND(hwnd_int)
        if self.user32.IsIconic(hwnd_handle) or not self.user32.IsWindowVisible(hwnd_handle):
            self.user32.ShowWindow(hwnd_handle, SW_RESTORE)
        else:
            self.user32.ShowWindow(hwnd_handle, SW_SHOW)

        fg_ok = bool(self.user32.SetForegroundWindow(hwnd_handle))
        if not fg_ok:
            fg_hwnd = self.user32.GetForegroundWindow()
            cur_tid = int(self.kernel32.GetCurrentThreadId())
            fg_tid = int(self.user32.GetWindowThreadProcessId(fg_hwnd, None)) if fg_hwnd else 0
            tgt_tid = int(self.user32.GetWindowThreadProcessId(hwnd_handle, None))
            attached_fg = False
            attached_tgt = False
            try:
                if fg_tid and fg_tid != cur_tid:
                    attached_fg = bool(self.user32.AttachThreadInput(cur_tid, fg_tid, True))
                if tgt_tid and tgt_tid != cur_tid:
                    attached_tgt = bool(self.user32.AttachThreadInput(cur_tid, tgt_tid, True))
                self.user32.BringWindowToTop(hwnd_handle)
                if self.user32.IsIconic(hwnd_handle):
                    self.user32.ShowWindow(hwnd_handle, SW_RESTORE)
                fg_ok = bool(self.user32.SetForegroundWindow(hwnd_handle))
            finally:
                if attached_tgt:
                    self.user32.AttachThreadInput(cur_tid, tgt_tid, False)
                if attached_fg:
                    self.user32.AttachThreadInput(cur_tid, fg_tid, False)

        time.sleep(0.05)
        left, top, right, bottom = self._get_window_rect(hwnd_int)
        return {
            "ok": True,
            "hwnd": f"0x{hwnd_int:x}",
            "title": self._get_window_title(hwnd_int),
            "x": left,
            "y": top,
            "width": right - left,
            "height": bottom - top,
            "foreground": fg_ok,
        }

    def get_capabilities_info(self) -> dict[str, Any]:
        mss_available = getattr(self, "_mss_mod", None) is not None
        ocr_worker = getattr(self, "_ocr_worker", None)
        ocr_available = bool(ocr_worker and ocr_worker.available)
        return {
            "capture_backend": "mss" if mss_available else "pillow",
            "mss_available": mss_available,
            "print_window_available": True,
            "ocr_available": ocr_available,
        }

    def _get_mss_instance(self) -> Any:
        mss_mod = getattr(self, "_mss_mod", None)
        if mss_mod is None:
            raise BridgeError(501, "mss_unavailable", "mss is not installed on this host")
        local = getattr(self, "_mss_local", None)
        if local is None:
            local = threading.local()
            self._mss_local = local
        sct = getattr(local, "sct", None)
        if sct is None:
            sct = mss_mod.mss()
            local.sct = sct
            lock = getattr(self, "_mss_lock", None)
            instances = getattr(self, "_mss_instances", None)
            if lock is not None and instances is not None:
                with lock:
                    instances.append(sct)
        return sct

    def _reset_mss_instance(self) -> None:
        local = getattr(self, "_mss_local", None)
        if local is None:
            return
        sct = getattr(local, "sct", None)
        if sct is not None:
            local.sct = None
            lock = getattr(self, "_mss_lock", None)
            instances = getattr(self, "_mss_instances", None)
            if lock is not None and instances is not None:
                with lock:
                    try:
                        instances.remove(sct)
                    except ValueError:
                        pass
            try:
                sct.close()
            except Exception:  # noqa: BLE001
                pass

    def _grab_screen_bgra(
        self,
        bbox: tuple[int, int, int, int] | None,
        screen_w: int,
        screen_h: int,
        method_hint: str = "auto",
    ) -> tuple[bytes, int, int, str]:
        mss_mod = getattr(self, "_mss_mod", None)
        if method_hint != "pillow" and mss_mod is not None:
            if bbox is None:
                region = {"left": 0, "top": 0, "width": screen_w, "height": screen_h}
            else:
                region = {
                    "left": bbox[0],
                    "top": bbox[1],
                    "width": bbox[2] - bbox[0],
                    "height": bbox[3] - bbox[1],
                }
            try:
                sct = self._get_mss_instance()
                sct_img = sct.grab(region)
                return bytes(sct_img.bgra), int(sct_img.width), int(sct_img.height), "mss"
            except Exception as exc:  # noqa: BLE001
                self._reset_mss_instance()
                if method_hint == "mss":
                    raise BridgeError(
                        500,
                        "mss_capture_failed",
                        f"mss grab failed: {type(exc).__name__}: {exc}",
                    ) from exc
        elif method_hint == "mss":
            raise BridgeError(501, "mss_unavailable", "mss is not installed on this host")

        img = self._ImageGrab.grab(bbox=bbox)
        w, h = img.size
        rgba = img if img.mode == "RGBA" else img.convert("RGBA")
        return rgba.tobytes("raw", "BGRA"), w, h, "pillow"

    def _grab_screen_image(
        self,
        bbox: tuple[int, int, int, int] | None,
        screen_w: int,
        screen_h: int,
        method_hint: str = "auto",
    ) -> tuple[Any, str]:
        mss_mod = getattr(self, "_mss_mod", None)
        if method_hint != "pillow" and mss_mod is not None:
            if bbox is None:
                region = {"left": 0, "top": 0, "width": screen_w, "height": screen_h}
            else:
                region = {
                    "left": bbox[0],
                    "top": bbox[1],
                    "width": bbox[2] - bbox[0],
                    "height": bbox[3] - bbox[1],
                }
            try:
                sct = self._get_mss_instance()
                sct_img = sct.grab(region)
                img = self._Image.frombytes("RGB", (int(sct_img.width), int(sct_img.height)), sct_img.bgra, "raw", "BGRX")
                return img, "mss"
            except Exception as exc:  # noqa: BLE001
                self._reset_mss_instance()
                if method_hint == "mss":
                    raise BridgeError(
                        500,
                        "mss_capture_failed",
                        f"mss grab failed: {type(exc).__name__}: {exc}",
                    ) from exc
        elif method_hint == "mss":
            raise BridgeError(501, "mss_unavailable", "mss is not installed on this host")

        img = self._ImageGrab.grab(bbox=bbox)
        return img, "pillow"

    def _capture_print_window_bgra(self, hwnd_int: int, width: int, height: int) -> bytes:
        custom_fn = getattr(self, "_print_window_fn", None)
        if custom_fn is not None:
            return custom_fn(hwnd_int, width, height)
        if width <= 0 or height <= 0:
            raise BridgeError(
                400,
                "invalid_window_size",
                f"Window 0x{hwnd_int:x} has invalid size {width}x{height}",
                extra={"hwnd": f"0x{hwnd_int:x}"},
            )

        hwnd_handle = wintypes.HWND(hwnd_int)
        hdc_src = self.user32.GetDC(None)
        dc_owner = None
        if not hdc_src:
            hdc_src = self.user32.GetWindowDC(hwnd_handle)
            dc_owner = hwnd_handle
        if not hdc_src:
            err = ctypes.get_last_error()
            raise BridgeError(
                500,
                "print_window_dc_failed",
                f"GetDC/GetWindowDC failed for hwnd 0x{hwnd_int:x} (err={err})",
                extra={"hwnd": f"0x{hwnd_int:x}"},
            )

        hdc_mem = None
        hbmp = None
        old_obj = None
        try:
            hdc_mem = self.gdi32.CreateCompatibleDC(hdc_src)
            if not hdc_mem:
                err = ctypes.get_last_error()
                raise BridgeError(
                    500,
                    "print_window_dc_failed",
                    f"CreateCompatibleDC failed for hwnd 0x{hwnd_int:x} (err={err})",
                    extra={"hwnd": f"0x{hwnd_int:x}"},
                )
            hbmp = self.gdi32.CreateCompatibleBitmap(hdc_src, width, height)
            if not hbmp:
                err = ctypes.get_last_error()
                raise BridgeError(
                    500,
                    "print_window_bitmap_failed",
                    f"CreateCompatibleBitmap({width}x{height}) failed for hwnd 0x{hwnd_int:x} (err={err})",
                    extra={"hwnd": f"0x{hwnd_int:x}"},
                )
            old_obj = self.gdi32.SelectObject(hdc_mem, hbmp)
            ok = bool(self.user32.PrintWindow(hwnd_handle, hdc_mem, PW_RENDERFULLCONTENT))
            if not ok:
                err = ctypes.get_last_error()
                raise BridgeError(
                    500,
                    "print_window_failed",
                    f"PrintWindow(PW_RENDERFULLCONTENT) failed for hwnd 0x{hwnd_int:x} (err={err})",
                    extra={"hwnd": f"0x{hwnd_int:x}"},
                )
            bmi = self._BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(self._BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = width
            bmi.bmiHeader.biHeight = -height  # negative for top-down DIB
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 32
            bmi.bmiHeader.biCompression = BI_RGB
            buf_size = width * height * 4
            buf = ctypes.create_string_buffer(buf_size)
            rows = int(self.gdi32.GetDIBits(hdc_mem, hbmp, 0, height, buf, ctypes.byref(bmi), DIB_RGB_COLORS))
            if rows != height:
                err = ctypes.get_last_error()
                raise BridgeError(
                    500,
                    "print_window_dib_failed",
                    f"GetDIBits returned {rows}/{height} rows for hwnd 0x{hwnd_int:x} (err={err})",
                    extra={"hwnd": f"0x{hwnd_int:x}"},
                )
            return buf.raw
        finally:
            if old_obj and hdc_mem:
                self.gdi32.SelectObject(hdc_mem, old_obj)
            if hbmp:
                self.gdi32.DeleteObject(hbmp)
            if hdc_mem:
                self.gdi32.DeleteDC(hdc_mem)
            self.user32.ReleaseDC(dc_owner, hdc_src)

    def resolve_target_window(
        self,
        hwnd_raw: str | None = None,
        window_title: str | None = None,
        require_not_minimized: bool = False,
    ) -> dict[str, Any]:
        if hwnd_raw is not None and str(hwnd_raw).strip() != "":
            hwnd_int = parse_hwnd(hwnd_raw)
            if not self.user32.IsWindow(wintypes.HWND(hwnd_int)):
                raise BridgeError(
                    404,
                    "window_not_found",
                    f"Window not found: 0x{hwnd_int:x}",
                    extra={"hwnd": f"0x{hwnd_int:x}"},
                )
            is_iconic = bool(self.user32.IsIconic(wintypes.HWND(hwnd_int))) if hasattr(self.user32, "IsIconic") else False
            if require_not_minimized and is_iconic:
                raise BridgeError(
                    400,
                    "window_minimized",
                    f"Window 0x{hwnd_int:x} is minimized and cannot be captured with PrintWindow",
                    extra={"hwnd": f"0x{hwnd_int:x}"},
                )
            left, top, right, bottom = self._get_window_rect(hwnd_int)
            title = self._get_window_title(hwnd_int) if hasattr(self, "_get_window_title") else ""
            return {
                "hwnd_int": hwnd_int,
                "hwnd": f"0x{hwnd_int:x}",
                "title": title,
                "rect": [left, top, right, bottom],
                "minimized": is_iconic,
            }

        if window_title is not None and str(window_title).strip() != "":
            query = str(window_title).strip()
            if len(query) > MAX_WINDOW_TITLE_LEN:
                raise ValueError(f"window_title length exceeds {MAX_WINDOW_TITLE_LEN}")
            candidates = self.list_windows(title_pattern=query)
            if not candidates:
                raise BridgeError(
                    404,
                    "window_not_found",
                    f"No visible window matching title: {query!r}",
                    extra={"window_title": query},
                )
            q_low = query.lower()
            candidates.sort(
                key=lambda w: (
                    1 if str(w.get("title", "")).strip().lower() == q_low else 0,
                    int(w.get("width", 0)) * int(w.get("height", 0)),
                ),
                reverse=True,
            )
            chosen = candidates[0]
            hwnd_int = parse_hwnd(chosen["hwnd"])
            is_iconic = bool(self.user32.IsIconic(wintypes.HWND(hwnd_int))) if hasattr(self.user32, "IsIconic") else False
            if require_not_minimized and is_iconic:
                raise BridgeError(
                    400,
                    "window_minimized",
                    f"Window 0x{hwnd_int:x} ({chosen.get('title', '')}) is minimized and cannot be captured with PrintWindow",
                    extra={"hwnd": f"0x{hwnd_int:x}", "window_title": str(chosen.get("title", ""))},
                )
            left = int(chosen["x"])
            top = int(chosen["y"])
            right = left + int(chosen["width"])
            bottom = top + int(chosen["height"])
            return {
                "hwnd_int": hwnd_int,
                "hwnd": f"0x{hwnd_int:x}",
                "title": str(chosen.get("title", "")),
                "rect": [left, top, right, bottom],
                "minimized": is_iconic,
            }

        raise BridgeError(400, "missing_window_target", "Either 'hwnd' or 'window_title' is required")

    def _resolve_capture_plan(
        self,
        hwnd_raw: str | None,
        window_title: str | None,
        method: str | None,
    ) -> tuple[str, dict[str, Any] | None]:
        method_norm = parse_method_param(method)
        has_win_target = bool(
            (hwnd_raw is not None and str(hwnd_raw).strip() != "")
            or (window_title is not None and str(window_title).strip() != "")
        )
        if method_norm == "print_window" and not has_win_target:
            raise BridgeError(
                400,
                "missing_window_target",
                "method='print_window' requires 'hwnd' or 'window_title'",
            )
        use_print_window = method_norm == "print_window" or (method_norm == "auto" and has_win_target)
        win_info: dict[str, Any] | None = None
        if has_win_target:
            win_info = self.resolve_target_window(
                hwnd_raw=hwnd_raw,
                window_title=window_title,
                require_not_minimized=use_print_window,
            )
        chosen_method = "print_window" if use_print_window else method_norm
        return chosen_method, win_info

    def capture_screenshot_raw(
        self,
        quality: int = 72,
        max_width: int = 1280,
        max_height: int = 1280,
        hwnd_raw: str | None = None,
        window_title: str | None = None,
        crop_raw: str | None = None,
        resample: str | None = DEFAULT_RESAMPLE,
        allow_upscale: bool = False,
        method: str | None = "auto",
    ) -> tuple[dict[str, Any], bytes]:
        t_total0 = time.perf_counter()
        resample_mode = parse_resample_param(resample)
        roi_raw = parse_crop_param(crop_raw) if crop_raw is not None else None
        screen_w, screen_h = self.get_screen_size()
        chosen_method, win_info = self._resolve_capture_plan(hwnd_raw, window_title, method)

        crop_x = 0
        crop_y = 0
        t_grab0 = time.perf_counter()
        if chosen_method == "print_window":
            assert win_info is not None
            left, top, right, bottom = win_info["rect"]
            win_w = right - left
            win_h = bottom - top
            bgra = self._capture_print_window_bgra(win_info["hwnd_int"], win_w, win_h)
            crop_x, crop_y = left, top
            cap_w, cap_h = win_w, win_h
            if roi_raw is not None:
                ix1 = max(left, roi_raw[0])
                iy1 = max(top, roi_raw[1])
                ix2 = min(right, roi_raw[2])
                iy2 = min(bottom, roi_raw[3])
                if ix2 <= ix1 or iy2 <= iy1:
                    raise ValueError(
                        f"ROI {roi_raw} does not intersect window rect ({left}, {top}, {right}, {bottom})"
                    )
                bgra, cap_w, cap_h = crop_bgra_buffer(
                    bgra, win_w, win_h, (ix1 - left, iy1 - top, ix2 - left, iy2 - top)
                )
                crop_x, crop_y = ix1, iy1
            img = self._Image.frombytes("RGB", (cap_w, cap_h), bgra, "raw", "BGRX")
            backend_used = "print_window"
        else:
            bbox: tuple[int, int, int, int] | None = None
            if win_info is not None:
                left, top, right, bottom = win_info["rect"]
                bbox = clamp_bbox(left, top, right, bottom, screen_w, screen_h)
            if roi_raw is not None:
                roi_bbox = clamp_bbox(roi_raw[0], roi_raw[1], roi_raw[2], roi_raw[3], screen_w, screen_h)
                if bbox is not None:
                    bbox = clamp_bbox(
                        max(bbox[0], roi_bbox[0]),
                        max(bbox[1], roi_bbox[1]),
                        min(bbox[2], roi_bbox[2]),
                        min(bbox[3], roi_bbox[3]),
                        screen_w,
                        screen_h,
                    )
                else:
                    bbox = roi_bbox
            if bbox is not None:
                crop_x, crop_y = bbox[0], bbox[1]
            img, backend_used = self._grab_screen_image(bbox, screen_w, screen_h, method_hint=chosen_method)
        grab_ms = round((time.perf_counter() - t_grab0) * 1000.0, 2)

        orig_w, orig_h = img.size
        target_w, target_h = compute_resize_dims(
            orig_w, orig_h, max_width, max_height, allow_upscale=allow_upscale
        )
        upscaled = target_w > orig_w or target_h > orig_h

        t_resize0 = time.perf_counter()
        if (target_w, target_h) != (orig_w, orig_h):
            resampling_ns = getattr(self._Image, "Resampling", self._Image)
            resample_filter = resampling_ns.BILINEAR if resample_mode == "bilinear" else resampling_ns.LANCZOS
            img = img.resize((target_w, target_h), resample=resample_filter)
        if img.mode != "RGB":
            img = img.convert("RGB")
        resize_ms = round((time.perf_counter() - t_resize0) * 1000.0, 2)

        t_encode0 = time.perf_counter()
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality)
        raw_bytes = buf.getvalue()
        encode_ms = round((time.perf_counter() - t_encode0) * 1000.0, 2)

        total_ms = round((time.perf_counter() - t_total0) * 1000.0, 2)
        meta: dict[str, Any] = {
            "width": target_w,
            "height": target_h,
            "orig_width": orig_w,
            "orig_height": orig_h,
            "crop_x": crop_x,
            "crop_y": crop_y,
            "format": "jpeg",
            "backend": backend_used,
            "resample": resample_mode,
            "upscaled": upscaled,
            "timing_ms": {
                "grab_ms": grab_ms,
                "resize_ms": resize_ms,
                "encode_ms": encode_ms,
                "total_ms": total_ms,
            },
        }
        if win_info is not None:
            meta["hwnd"] = win_info["hwnd"]
            meta["window_title"] = win_info["title"]
            meta["rect"] = win_info["rect"]
        return meta, raw_bytes

    def capture_screenshot(
        self,
        quality: int = 72,
        max_width: int = 1280,
        max_height: int = 1280,
        hwnd_raw: str | None = None,
        window_title: str | None = None,
        crop_raw: str | None = None,
        resample: str | None = DEFAULT_RESAMPLE,
        allow_upscale: bool = False,
        method: str | None = "auto",
    ) -> dict[str, Any]:
        meta, raw_bytes = self.capture_screenshot_raw(
            quality=quality,
            max_width=max_width,
            max_height=max_height,
            hwnd_raw=hwnd_raw,
            window_title=window_title,
            crop_raw=crop_raw,
            resample=resample,
            allow_upscale=allow_upscale,
            method=method,
        )
        return {
            "ok": True,
            **meta,
            "base64": base64.b64encode(raw_bytes).decode("ascii"),
        }

    def run_ocr(
        self,
        lang: str | None = None,
        hwnd_raw: str | None = None,
        window_title: str | None = None,
        roi_raw: Any = None,
        method: str | None = "auto",
    ) -> dict[str, Any]:
        ocr_worker = getattr(self, "_ocr_worker", None)
        if ocr_worker is None or not ocr_worker.available:
            raise BridgeError(
                501,
                "ocr_unavailable",
                "winrt-Windows.Media.Ocr is not installed on this host",
            )
        t_total0 = time.perf_counter()
        lang_tag = (str(lang).strip() if lang is not None else "") or DEFAULT_OCR_LANG
        roi_parsed = parse_roi_input(roi_raw)
        screen_w, screen_h = self.get_screen_size()
        chosen_method, win_info = self._resolve_capture_plan(hwnd_raw, window_title, method)

        crop_x = 0
        crop_y = 0
        t_grab0 = time.perf_counter()
        if chosen_method == "print_window":
            assert win_info is not None
            left, top, right, bottom = win_info["rect"]
            win_w = right - left
            win_h = bottom - top
            bgra = self._capture_print_window_bgra(win_info["hwnd_int"], win_w, win_h)
            crop_x, crop_y = left, top
            cap_w, cap_h = win_w, win_h
            if roi_parsed is not None:
                ix1 = max(left, roi_parsed[0])
                iy1 = max(top, roi_parsed[1])
                ix2 = min(right, roi_parsed[2])
                iy2 = min(bottom, roi_parsed[3])
                if ix2 <= ix1 or iy2 <= iy1:
                    raise ValueError(
                        f"ROI {roi_parsed} does not intersect window rect ({left}, {top}, {right}, {bottom})"
                    )
                bgra, cap_w, cap_h = crop_bgra_buffer(
                    bgra, win_w, win_h, (ix1 - left, iy1 - top, ix2 - left, iy2 - top)
                )
                crop_x, crop_y = ix1, iy1
            backend_used = "print_window"
        else:
            bbox: tuple[int, int, int, int] | None = None
            if win_info is not None:
                left, top, right, bottom = win_info["rect"]
                bbox = clamp_bbox(left, top, right, bottom, screen_w, screen_h)
            if roi_parsed is not None:
                roi_bbox = clamp_bbox(roi_parsed[0], roi_parsed[1], roi_parsed[2], roi_parsed[3], screen_w, screen_h)
                if bbox is not None:
                    bbox = clamp_bbox(
                        max(bbox[0], roi_bbox[0]),
                        max(bbox[1], roi_bbox[1]),
                        min(bbox[2], roi_bbox[2]),
                        min(bbox[3], roi_bbox[3]),
                        screen_w,
                        screen_h,
                    )
                else:
                    bbox = roi_bbox
            if bbox is not None:
                crop_x, crop_y = bbox[0], bbox[1]
            bgra, cap_w, cap_h, backend_used = self._grab_screen_bgra(
                bbox, screen_w, screen_h, method_hint=chosen_method
            )
        grab_ms = round((time.perf_counter() - t_grab0) * 1000.0, 2)

        ocr_res = ocr_worker.recognize_bgra(bgra, cap_w, cap_h, lang=lang_tag)
        total_ms = round((time.perf_counter() - t_total0) * 1000.0, 2)
        result: dict[str, Any] = {
            "ok": True,
            "lang": ocr_res["lang"],
            "elapsed_ms": total_ms,
            "backend": backend_used,
            "width": cap_w,
            "height": cap_h,
            "crop_x": crop_x,
            "crop_y": crop_y,
            "line_count": len(ocr_res["lines"]),
            "lines": ocr_res["lines"],
            "timing_ms": {
                "grab_ms": grab_ms,
                "ocr_ms": ocr_res["ocr_ms"],
                "total_ms": total_ms,
            },
        }
        if win_info is not None:
            result["hwnd"] = win_info["hwnd"]
            result["window_title"] = win_info["title"]
            result["rect"] = win_info["rect"]
        return result

    def close(self) -> None:
        ocr_worker = getattr(self, "_ocr_worker", None)
        if ocr_worker is not None:
            ocr_worker.close()
        lock = getattr(self, "_mss_lock", None)
        instances = getattr(self, "_mss_instances", None)
        if lock is not None and instances is not None:
            with lock:
                to_close = list(instances)
                instances.clear()
            for sct in to_close:
                try:
                    sct.close()
                except Exception:  # noqa: BLE001
                    pass

    def _send_inputs(self, inputs: list[Any]) -> None:
        if not inputs:
            return
        arr_type = self._INPUT * len(inputs)
        arr = arr_type(*inputs)
        sent = int(self.user32.SendInput(len(inputs), arr, ctypes.sizeof(self._INPUT)))
        if sent != len(inputs):
            raise OSError(f"SendInput sent {sent}/{len(inputs)} events (err={ctypes.get_last_error()})")

    def _mouse_abs_input(self, x: int, y: int, flags: int = 0, mouse_data: int = 0) -> Any:
        screen_w, screen_h = self.get_screen_size()
        cx = max(0, min(screen_w - 1, int(x)))
        cy = max(0, min(screen_h - 1, int(y)))
        dx = int(round(cx * 65535 / max(1, screen_w - 1)))
        dy = int(round(cy * 65535 / max(1, screen_h - 1)))
        inp = self._INPUT()
        inp.type = INPUT_MOUSE
        inp.mi = self._MOUSEINPUT(
            dx=dx,
            dy=dy,
            mouseData=ctypes.c_uint32(mouse_data).value,
            dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | flags,
            time=0,
            dwExtraInfo=0,
        )
        return inp

    def _mouse_flag_input(self, flags: int, mouse_data: int = 0) -> Any:
        inp = self._INPUT()
        inp.type = INPUT_MOUSE
        inp.mi = self._MOUSEINPUT(
            dx=0,
            dy=0,
            mouseData=ctypes.c_uint32(mouse_data).value,
            dwFlags=flags,
            time=0,
            dwExtraInfo=0,
        )
        return inp

    def _key_input(self, vk: int, key_up: bool = False) -> Any:
        scan = int(self.user32.MapVirtualKeyW(vk, 0))
        flags = 0
        if vk in EXTENDED_VKS:
            flags |= KEYEVENTF_EXTENDEDKEY
        if key_up:
            flags |= KEYEVENTF_KEYUP
        inp = self._INPUT()
        inp.type = INPUT_KEYBOARD
        inp.ki = self._KEYBDINPUT(wVk=vk, wScan=scan, dwFlags=flags, time=0, dwExtraInfo=0)
        return inp

    def _unicode_char_inputs(self, ch: str) -> list[Any]:
        encoded = ch.encode("utf-16-le")
        events: list[Any] = []
        for idx in range(0, len(encoded), 2):
            code_unit = encoded[idx] | (encoded[idx + 1] << 8)
            down = self._INPUT()
            down.type = INPUT_KEYBOARD
            down.ki = self._KEYBDINPUT(wVk=0, wScan=code_unit, dwFlags=KEYEVENTF_UNICODE, time=0, dwExtraInfo=0)
            up = self._INPUT()
            up.type = INPUT_KEYBOARD
            up.ki = self._KEYBDINPUT(
                wVk=0,
                wScan=code_unit,
                dwFlags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                time=0,
                dwExtraInfo=0,
            )
            events.append(down)
            events.append(up)
        return events

    def _set_clipboard_unicode(self, text: str) -> None:
        raw = (text + "\0").encode("utf-16-le")
        opened = False
        for _ in range(5):
            if self.user32.OpenClipboard(None):
                opened = True
                break
            time.sleep(0.02)
        if not opened:
            raise OSError(f"OpenClipboard failed (err={ctypes.get_last_error()})")

        hmem = None
        try:
            if not self.user32.EmptyClipboard():
                raise OSError(f"EmptyClipboard failed (err={ctypes.get_last_error()})")
            hmem = self.kernel32.GlobalAlloc(GMEM_MOVEABLE, len(raw))
            if not hmem:
                raise OSError(f"GlobalAlloc failed (err={ctypes.get_last_error()})")
            ptr = self.kernel32.GlobalLock(hmem)
            if not ptr:
                raise OSError(f"GlobalLock failed (err={ctypes.get_last_error()})")
            try:
                ctypes.memmove(ptr, raw, len(raw))
            finally:
                self.kernel32.GlobalUnlock(hmem)
            if not self.user32.SetClipboardData(CF_UNICODETEXT, hmem):
                raise OSError(f"SetClipboardData failed (err={ctypes.get_last_error()})")
            # Ownership transferred to Windows clipboard on success.
            hmem = None
        finally:
            if hmem:
                self.kernel32.GlobalFree(hmem)
            self.user32.CloseClipboard()

    def _press_combo(self, key_names: list[str], hold_ms: int = 20) -> list[int]:
        vks = [resolve_key_vk(k) for k in key_names]
        if not vks:
            raise ValueError("No keys specified")
        for vk in vks:
            self._send_inputs([self._key_input(vk, key_up=False)])
        if hold_ms > 0:
            time.sleep(hold_ms / 1000.0)
        for vk in reversed(vks):
            self._send_inputs([self._key_input(vk, key_up=True)])
        return vks

    def execute_action(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("Action payload must be a JSON object")
        action_type = str(payload.get("type") or "").strip().lower()
        if not action_type:
            raise ValueError("Action 'type' is required")

        with self._lock:
            if action_type == "move":
                x = _clamp_int(payload.get("x"), "x", 0, MAX_COORD)
                y = _clamp_int(payload.get("y"), "y", 0, MAX_COORD)
                self._send_inputs([self._mouse_abs_input(x, y)])
                return {"ok": True, "type": "move", "method": "sendinput_mouse", "x": x, "y": y}

            if action_type in ("click", "double_click", "dblclick", "right_click", "rightclick"):
                x = _clamp_int(payload.get("x"), "x", 0, MAX_COORD)
                y = _clamp_int(payload.get("y"), "y", 0, MAX_COORD)
                if action_type in ("right_click", "rightclick"):
                    button = "right"
                    clicks = 1
                elif action_type in ("double_click", "dblclick"):
                    button = "left"
                    clicks = 2
                else:
                    button = str(payload.get("button") or "left").strip().lower()
                    clicks = _clamp_int(payload.get("clicks"), "clicks", 1, 2, default=1)
                btn_map = {
                    "left": (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
                    "right": (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
                    "middle": (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
                }
                if button not in btn_map:
                    raise ValueError(f"Unsupported mouse button: {button!r}")
                down_flag, up_flag = btn_map[button]
                self._send_inputs([self._mouse_abs_input(x, y)])
                time.sleep(0.025)
                for idx in range(clicks):
                    self._send_inputs([self._mouse_flag_input(down_flag), self._mouse_flag_input(up_flag)])
                    if idx + 1 < clicks:
                        time.sleep(0.05)
                return {
                    "ok": True,
                    "type": action_type,
                    "method": "sendinput_mouse",
                    "x": x,
                    "y": y,
                    "button": button,
                    "clicks": clicks,
                }

            if action_type == "drag":
                x = _clamp_int(payload.get("x"), "x", 0, MAX_COORD)
                y = _clamp_int(payload.get("y"), "y", 0, MAX_COORD)
                to_x = _clamp_int(payload.get("to_x"), "to_x", 0, MAX_COORD)
                to_y = _clamp_int(payload.get("to_y"), "to_y", 0, MAX_COORD)
                steps = _clamp_int(payload.get("steps"), "steps", 1, MAX_DRAG_STEPS, default=10)
                duration_ms = _clamp_int(
                    payload.get("duration_ms"), "duration_ms", 0, MAX_DRAG_DURATION_MS, default=200
                )
                self._send_inputs([self._mouse_abs_input(x, y)])
                time.sleep(0.02)
                self._send_inputs([self._mouse_flag_input(MOUSEEVENTF_LEFTDOWN)])
                step_sleep = (duration_ms / 1000.0) / steps if duration_ms > 0 else 0.0
                for i in range(1, steps + 1):
                    nx = round(x + ((to_x - x) * i) / steps)
                    ny = round(y + ((to_y - y) * i) / steps)
                    self._send_inputs([self._mouse_abs_input(nx, ny)])
                    if step_sleep > 0:
                        time.sleep(step_sleep)
                self._send_inputs([self._mouse_flag_input(MOUSEEVENTF_LEFTUP)])
                return {
                    "ok": True,
                    "type": "drag",
                    "method": "sendinput_drag",
                    "x": x,
                    "y": y,
                    "to_x": to_x,
                    "to_y": to_y,
                    "steps": steps,
                }

            if action_type == "scroll":
                if payload.get("x") is not None and payload.get("y") is not None:
                    x = _clamp_int(payload.get("x"), "x", 0, MAX_COORD)
                    y = _clamp_int(payload.get("y"), "y", 0, MAX_COORD)
                    self._send_inputs([self._mouse_abs_input(x, y)])
                    time.sleep(0.015)
                direction = payload.get("direction")
                if direction is not None and str(direction).strip() != "":
                    dir_norm = str(direction).strip().lower()
                    if dir_norm not in ("up", "down"):
                        raise ValueError(f"Invalid scroll direction: {direction!r}")
                    amount = _clamp_int(payload.get("amount"), "amount", 1, MAX_SCROLL_AMOUNT, default=3)
                    wheel_delta = amount * WHEEL_DELTA * (1 if dir_norm == "up" else -1)
                elif payload.get("delta") is not None:
                    wheel_delta = _clamp_int(payload.get("delta"), "delta", -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA)
                else:
                    raise ValueError("scroll requires either 'delta' or 'direction'")
                self._send_inputs([self._mouse_flag_input(MOUSEEVENTF_WHEEL, mouse_data=wheel_delta)])
                return {"ok": True, "type": "scroll", "method": "sendinput_wheel", "delta": wheel_delta}

            if action_type == "type":
                text = payload.get("text")
                if text is None or not isinstance(text, str):
                    raise ValueError("type requires string 'text'")
                if len(text) > MAX_TEXT_LEN:
                    raise ValueError(f"text length exceeds {MAX_TEXT_LEN}")
                if not text:
                    return {"ok": True, "type": "type", "method": "noop", "length": 0}
                if is_short_printable_ascii(text):
                    events: list[Any] = []
                    for ch in text:
                        events.extend(self._unicode_char_inputs(ch))
                    self._send_inputs(events)
                    return {"ok": True, "type": "type", "method": "unicode_sendinput", "length": len(text)}
                self._set_clipboard_unicode(text)
                time.sleep(0.02)
                self._press_combo(["ctrl", "v"], hold_ms=25)
                return {"ok": True, "type": "type", "method": "clipboard_paste", "length": len(text)}

            if action_type in ("key", "hotkey"):
                hold_ms = _clamp_int(payload.get("hold_ms"), "hold_ms", 0, MAX_HOLD_MS, default=20)
                keys_raw = payload.get("keys")
                key_raw = payload.get("key")
                if isinstance(keys_raw, list) and keys_raw:
                    key_names = [str(k).strip() for k in keys_raw if str(k).strip()]
                elif isinstance(keys_raw, str) and keys_raw.strip():
                    key_names = [k.strip() for k in keys_raw.split("+") if k.strip()]
                elif isinstance(key_raw, str) and key_raw.strip():
                    key_names = [k.strip() for k in key_raw.split("+") if k.strip()]
                else:
                    raise ValueError(f"{action_type} requires 'key' or 'keys'")
                self._press_combo(key_names, hold_ms=hold_ms)
                return {
                    "ok": True,
                    "type": action_type,
                    "method": "sendinput_key",
                    "keys": key_names,
                    "hold_ms": hold_ms,
                }

            if action_type == "wait":
                ms = _clamp_int(payload.get("ms"), "ms", 0, MAX_WAIT_MS, default=0)
                if ms > 0:
                    time.sleep(ms / 1000.0)
                return {"ok": True, "type": "wait", "method": "sleep", "ms": ms}

        raise ValueError(f"Unsupported action type: {action_type!r}")


class BridgeHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], handler_cls: type[BaseHTTPRequestHandler], backend: Any, token: str):
        super().__init__(server_address, handler_cls)
        self.backend = backend
        self.token = token


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = KEEP_ALIVE_TIMEOUT_SEC
    disable_nagle_algorithm = True  # StreamRequestHandler.setup enables TCP_NODELAY.

    def setup(self) -> None:
        self._requests_served = 0
        super().setup()

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Suppress default access logs to avoid noisy stdout or accidental header leaks.
        return

    def _should_keep_alive(self, status: int) -> bool:
        if status >= 400 or self.close_connection:
            return False
        conn_tokens = {
            tok.strip().lower()
            for tok in self.headers.get("Connection", "").split(",")
            if tok.strip()
        }
        if "close" in conn_tokens:
            return False
        if self.request_version == "HTTP/1.0" and "keep-alive" not in conn_tokens:
            return False
        if self._requests_served + 1 >= KEEP_ALIVE_MAX_REQUESTS:
            return False
        return True

    def _send_bytes(
        self,
        status: int,
        content_type: str,
        raw: bytes,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        keep_alive = self._should_keep_alive(status)
        self._requests_served += 1
        self.close_connection = not keep_alive
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(raw)))
            if keep_alive:
                self.send_header("Connection", "keep-alive")
                self.send_header(
                    "Keep-Alive",
                    f"timeout={KEEP_ALIVE_TIMEOUT_SEC}, max={KEEP_ALIVE_MAX_REQUESTS}",
                )
            else:
                self.send_header("Connection", "close")
            if extra_headers:
                for key, value in extra_headers.items():
                    self.send_header(key, value)
            # end_headers() would send a separate, small write before the body.
            # Include both in the stdlib buffer so flush_headers() writes once.
            if self.request_version == "HTTP/0.9":
                self.wfile.write(raw)
            else:
                self._headers_buffer.extend((b"\r\n", raw))
                self.flush_headers()
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            self.close_connection = True

    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", raw)

    def _require_auth(self) -> bool:
        srv: BridgeHTTPServer = self.server  # type: ignore[assignment]
        if verify_bearer_token(self.headers.get("Authorization"), srv.token):
            return True
        self._send_json(401, {"ok": False, "error": "unauthorized"})
        return False

    def _read_json_body(self) -> dict[str, Any]:
        if self.headers.get("Transfer-Encoding"):
            raise ValueError("Transfer-Encoding is not supported")
        length_hdr = self.headers.get("Content-Length")
        if length_hdr is None:
            return {}
        try:
            length = int(length_hdr)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length") from exc
        if length < 0 or length > MAX_BODY_BYTES:
            raise OverflowError(f"Request body exceeds {MAX_BODY_BYTES} bytes")
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise ValueError("Incomplete request body")
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def do_GET(self) -> None:  # noqa: N802
        if not self._require_auth():
            return
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        srv: BridgeHTTPServer = self.server  # type: ignore[assignment]

        try:
            if parsed.path == "/health":
                w, h = srv.backend.get_screen_size()
                cap_info = (
                    srv.backend.get_capabilities_info()
                    if hasattr(srv.backend, "get_capabilities_info")
                    else {}
                )
                self._send_json(200, {
                    "ok": True,
                    "pid": os.getpid(),
                    "screen": {"width": w, "height": h},
                    "dpi_aware": bool(srv.backend.dpi_aware),
                    "version": VERSION,
                    **cap_info,
                    "disable_nagle_algorithm": self.disable_nagle_algorithm,
                })
                return

            if parsed.path == "/windows":
                title = query.get("title", [None])[0]
                windows = srv.backend.list_windows(title_pattern=title)
                self._send_json(200, {"ok": True, "windows": windows})
                return

            if parsed.path == "/screenshot":
                raw_query = parse_qs(parsed.query, keep_blank_values=True)
                quality = _clamp_int(query.get("quality", [72])[0], "quality", 10, 100, default=72)
                max_width = _clamp_int(query.get("max_width", [1280])[0], "max_width", 64, 4096, default=1280)
                max_height = _clamp_int(query.get("max_height", [1280])[0], "max_height", 64, 4096, default=1280)
                hwnd_raw = query.get("hwnd", [None])[0]
                window_title = raw_query["window_title"][0] if "window_title" in raw_query else None
                if window_title is not None and not window_title.strip():
                    window_title = None
                method_raw = raw_query["method"][0] if "method" in raw_query else None
                method = parse_method_param(method_raw)
                crop_raw = raw_query["crop"][0] if "crop" in raw_query else None
                if crop_raw is not None:
                    crop_parsed = parse_crop_param(crop_raw)
                    screen_w, screen_h = srv.backend.get_screen_size()
                    if crop_parsed is not None and not (hwnd_raw or window_title):
                        clamp_bbox(crop_parsed[0], crop_parsed[1], crop_parsed[2], crop_parsed[3], screen_w, screen_h)
                resample_raw = raw_query["resample"][0] if "resample" in raw_query else None
                resample = parse_resample_param(resample_raw)
                raw_mode = parse_bool_param(raw_query["raw"][0], "raw") if "raw" in raw_query else False
                allow_upscale = (
                    parse_bool_param(raw_query["allow_upscale"][0], "allow_upscale")
                    if "allow_upscale" in raw_query
                    else False
                )
                if raw_mode:
                    meta, raw_bytes = srv.backend.capture_screenshot_raw(
                        quality=quality,
                        max_width=max_width,
                        max_height=max_height,
                        hwnd_raw=hwnd_raw,
                        window_title=window_title,
                        crop_raw=crop_raw,
                        resample=resample,
                        allow_upscale=allow_upscale,
                        method=method,
                    )
                    headers = {
                        "X-CUA-Width": str(meta["width"]),
                        "X-CUA-Height": str(meta["height"]),
                        "X-CUA-Orig-Width": str(meta["orig_width"]),
                        "X-CUA-Orig-Height": str(meta["orig_height"]),
                        "X-CUA-Crop-X": str(meta["crop_x"]),
                        "X-CUA-Crop-Y": str(meta["crop_y"]),
                        "X-CUA-Format": str(meta["format"]),
                        "X-CUA-Backend": str(meta.get("backend") or "pillow"),
                        "X-CUA-Upscaled": "1" if meta.get("upscaled") else "0",
                        "X-CUA-Timing-Ms": json.dumps(meta.get("timing_ms") or {}, separators=(",", ":")),
                    }
                    if meta.get("hwnd"):
                        headers["X-CUA-Hwnd"] = str(meta["hwnd"])
                    if meta.get("window_title"):
                        # HTTP headers must be ASCII/latin-1 safe; percent-encode Unicode titles.
                        headers["X-CUA-Window-Title"] = quote(str(meta["window_title"]), safe="")
                    if meta.get("rect"):
                        headers["X-CUA-Rect"] = ",".join(str(v) for v in meta["rect"])
                    self._send_bytes(200, "image/jpeg", raw_bytes, extra_headers=headers)
                    return

                shot = srv.backend.capture_screenshot(
                    quality=quality,
                    max_width=max_width,
                    max_height=max_height,
                    hwnd_raw=hwnd_raw,
                    window_title=window_title,
                    crop_raw=crop_raw,
                    resample=resample,
                    allow_upscale=allow_upscale,
                    method=method,
                )
                self._send_json(200, shot)
                return

            if parsed.path == "/ocr":
                raw_query = parse_qs(parsed.query, keep_blank_values=True)
                lang = raw_query["lang"][0] if "lang" in raw_query else None
                hwnd_raw = query.get("hwnd", [None])[0]
                window_title = raw_query["window_title"][0] if "window_title" in raw_query else None
                if window_title is not None and not window_title.strip():
                    window_title = None
                roi_raw = raw_query["roi"][0] if "roi" in raw_query else (
                    raw_query["crop"][0] if "crop" in raw_query else None
                )
                method_raw = raw_query["method"][0] if "method" in raw_query else None
                result = srv.backend.run_ocr(
                    lang=lang,
                    hwnd_raw=hwnd_raw,
                    window_title=window_title,
                    roi_raw=roi_raw,
                    method=method_raw,
                )
                self._send_json(200, result)
                return

            self._send_json(404, {"ok": False, "error": "not_found"})
        except BridgeError as exc:
            self._send_json(exc.status, exc.to_payload())
        except LookupError as exc:
            self._send_json(404, {"ok": False, "error": str(exc)})
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            self._send_json(500, {"ok": False, "error": f"{type(exc).__name__}: {exc}"})

    def do_POST(self) -> None:  # noqa: N802
        if not self._require_auth():
            return
        parsed = urlparse(self.path)
        srv: BridgeHTTPServer = self.server  # type: ignore[assignment]

        try:
            body = self._read_json_body()
            if parsed.path == "/activate":
                result = srv.backend.activate_window(hwnd_raw=body.get("hwnd"), title=body.get("title"))
                self._send_json(200, result)
                return

            if parsed.path == "/action":
                result = srv.backend.execute_action(body)
                self._send_json(200, result)
                return

            if parsed.path == "/ocr":
                roi_val = body.get("roi") if "roi" in body else body.get("crop")
                result = srv.backend.run_ocr(
                    lang=body.get("lang"),
                    hwnd_raw=body.get("hwnd"),
                    window_title=body.get("window_title"),
                    roi_raw=roi_val,
                    method=body.get("method"),
                )
                self._send_json(200, result)
                return

            self._send_json(404, {"ok": False, "error": "not_found"})
        except BridgeError as exc:
            self._send_json(exc.status, exc.to_payload())
        except OverflowError as exc:
            self._send_json(413, {"ok": False, "error": str(exc)})
        except LookupError as exc:
            self._send_json(404, {"ok": False, "error": str(exc)})
        except (ValueError, json.JSONDecodeError) as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            self._send_json(500, {"ok": False, "error": f"{type(exc).__name__}: {exc}"})


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Windows Session-1 HTTP CUA Bridge")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind host (default: {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Bind port (default: {DEFAULT_PORT})")
    parser.add_argument("--token-file", default=DEFAULT_TOKEN_FILE, help="Path to bearer token file")
    parser.add_argument("--token-env", default=DEFAULT_TOKEN_ENV, help="Environment variable holding bearer token")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass
    args = parse_args(argv)
    token = _load_token(args.token_file, args.token_env)
    if not token:
        print(
            f"ERROR: No bearer token found in env {args.token_env!r} or file {args.token_file!r}",
            file=sys.stderr,
        )
        return 2

    backend = Win32Backend()
    caps = backend.get_capabilities_info()
    server = BridgeHTTPServer((args.host, args.port), BridgeHandler, backend, token)
    print(
        f"win_cua_bridge v{VERSION} listening on http://{args.host}:{args.port} "
        f"(pid={os.getpid()}, dpi_aware={backend.dpi_aware}, "
        f"capture={caps.get('capture_backend')}, ocr={caps.get('ocr_available')})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        backend.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
