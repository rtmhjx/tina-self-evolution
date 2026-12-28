#!/usr/bin/env python3
"""Unit tests for scripts/win_cua_bridge.py (W-1130 staging verification).

Runs entirely locally with mocked PIL.ImageGrab and a real ThreadingHTTPServer.
"""

from __future__ import annotations

import base64
import http.client
import io
import json
import os
import socket
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import win_cua_bridge as bridge  # noqa: E402


class FakeUser32:
    def __init__(self, iconic_hwnds: set[int] | None = None, valid_hwnds: set[int] | None = None) -> None:
        self.iconic_hwnds = iconic_hwnds or set()
        self.valid_hwnds = valid_hwnds

    def IsWindow(self, hwnd: object) -> bool:  # noqa: N802
        val = int(getattr(hwnd, "value", hwnd) or 0)
        if self.valid_hwnds is not None:
            return val in self.valid_hwnds
        return True

    def IsIconic(self, hwnd: object) -> bool:  # noqa: N802
        val = int(getattr(hwnd, "value", hwnd) or 0)
        return val in self.iconic_hwnds


class FakeMssImage:
    def __init__(self, width: int, height: int, bgra: bytes) -> None:
        self.width = width
        self.height = height
        self.size = (width, height)
        self.bgra = bgra


class FakeMssInstance:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.closed = False
        self.calls: list[dict[str, int]] = []

    def grab(self, region: dict[str, int]) -> FakeMssImage:
        self.calls.append(dict(region))
        if self.fail:
            raise RuntimeError("mock_mss_failure")
        w = int(region["width"])
        h = int(region["height"])
        # BGRA solid pixel: B=200, G=120, R=40, A=255
        return FakeMssImage(w, h, bytes((200, 120, 40, 255)) * (w * h))

    def close(self) -> None:
        self.closed = True


class FakeMssModule:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.instances: list[FakeMssInstance] = []

    def mss(self) -> FakeMssInstance:
        inst = FakeMssInstance(fail=self.fail)
        self.instances.append(inst)
        return inst


class FakeOcrWorker:
    def __init__(self, available: bool = True) -> None:
        self.available = available
        self.calls: list[dict[str, object]] = []

    def recognize_bgra(
        self,
        bgra_bytes: bytes,
        width: int,
        height: int,
        lang: str = "zh-Hans-CN",
        timeout_sec: float = 30.0,
    ) -> dict[str, object]:
        if not self.available:
            raise bridge.BridgeError(501, "ocr_unavailable", "winrt-Windows.Media.Ocr is not installed on this host")
        self.calls.append({
            "width": width,
            "height": height,
            "len": len(bgra_bytes),
            "lang": lang,
            "first_pixel": list(bgra_bytes[:4]),
        })
        return {
            "lang": lang,
            "ocr_ms": 12.34,
            "lines": [{"text": "平台考核", "bbox": [10, 20, 100, 24]}],
        }

    def close(self) -> None:
        return


class FakeImageGrab:
    def __init__(self, screen_size: tuple[int, int] = (1920, 1080), mode: str = "RGB") -> None:
        self.screen_size = screen_size
        self.mode = mode
        self.calls: list[tuple[int, int, int, int] | None] = []

    def grab(self, bbox: tuple[int, int, int, int] | None = None) -> Image.Image:
        self.calls.append(bbox)
        if bbox is not None:
            left, top, right, bottom = bbox
            size = (right - left, bottom - top)
        else:
            size = self.screen_size
        color = (40, 120, 200, 255) if self.mode == "RGBA" else (40, 120, 200)
        return Image.new(self.mode, size, color=color)


class FakeBackend:
    def __init__(self, screen_size: tuple[int, int] = (1920, 1080), mode: str = "RGB") -> None:
        self.dpi_aware = True
        self._screen_size = screen_size
        self.image_grab = FakeImageGrab(screen_size=screen_size, mode=mode)
        self.should_fail = False
        self.missing_hwnd = False
        self.pw_should_fail = False
        self.pw_calls: list[tuple[int, int, int]] = []
        self.actions: list[dict[str, object]] = []
        self.ocr_worker = FakeOcrWorker(available=True)
        self.windows: list[dict[str, object]] = [
            {"hwnd": "0x303", "title": "Mock App", "x": 200, "y": 100, "width": 1600, "height": 900},
            {"hwnd": "0x24d0370", "title": "Cortico 桌宠", "x": 0, "y": 0, "width": 1920, "height": 1077},
        ]

        # Reuse Win32Backend's real capture_screenshot_raw / capture_screenshot / run_ocr paths.
        real = bridge.Win32Backend.__new__(bridge.Win32Backend)
        real._Image = Image
        real._ImageGrab = self.image_grab
        real._mss_mod = None
        real._mss_local = threading.local()
        real._mss_instances = []
        real._mss_lock = threading.Lock()
        real._ocr_worker = self.ocr_worker
        real._print_window_fn = self._fake_print_window
        real.user32 = FakeUser32()
        real.get_screen_size = self.get_screen_size  # type: ignore[method-assign]
        real._get_window_rect = self._get_window_rect  # type: ignore[method-assign]
        real._get_window_title = self._get_window_title  # type: ignore[method-assign]
        real.list_windows = self.list_windows  # type: ignore[method-assign]
        self._real = real

    def _fake_print_window(self, hwnd_int: int, width: int, height: int) -> bytes:
        self.pw_calls.append((hwnd_int, width, height))
        if self.pw_should_fail:
            raise bridge.BridgeError(
                500,
                "print_window_failed",
                f"PrintWindow(PW_RENDERFULLCONTENT) failed for hwnd 0x{hwnd_int:x}",
                extra={"hwnd": f"0x{hwnd_int:x}"},
            )
        # BGRA green-tinted frame: B=60, G=200, R=40, A=255
        return bytes((60, 200, 40, 255)) * (width * height)

    def get_screen_size(self) -> tuple[int, int]:
        return self._screen_size

    def get_capabilities_info(self) -> dict[str, object]:
        return self._real.get_capabilities_info()

    def _get_window_title(self, hwnd: int) -> str:
        hx = f"0x{hwnd:x}"
        for row in self.windows:
            if str(row["hwnd"]).lower() == hx.lower():
                return str(row["title"])
        return "Mock App"

    def _get_window_rect(self, hwnd: int) -> tuple[int, int, int, int]:
        if self.missing_hwnd:
            raise LookupError(f"Window not found: 0x{hwnd:x}")
        hx = f"0x{hwnd:x}"
        for row in self.windows:
            if str(row["hwnd"]).lower() == hx.lower():
                x, y, w, h = int(row["x"]), int(row["y"]), int(row["width"]), int(row["height"])
                return (x, y, x + w, y + h)
        return (200, 100, 1800, 1000)

    def list_windows(self, title_pattern: str | None = None) -> list[dict[str, object]]:
        if title_pattern:
            return [r for r in self.windows if bridge.match_window_title(str(r["title"]), title_pattern)]
        return list(self.windows)

    def activate_window(self, hwnd_raw: object = None, title: str | None = None) -> dict[str, object]:
        return {"ok": True, "hwnd": str(hwnd_raw or "0x303"), "title": title or "Mock App"}

    def execute_action(self, payload: dict[str, object]) -> dict[str, object]:
        self.actions.append(payload)
        return {"ok": True, "type": payload.get("type"), "method": "mock"}

    def capture_screenshot_raw(self, **kwargs: object) -> tuple[dict[str, object], bytes]:
        if self.should_fail:
            raise RuntimeError("boom_capture")
        if self.missing_hwnd and kwargs.get("hwnd_raw"):
            raise bridge.BridgeError(404, "window_not_found", f"Window not found: {kwargs['hwnd_raw']}")
        return self._real.capture_screenshot_raw(**kwargs)  # type: ignore[arg-type]

    def capture_screenshot(self, **kwargs: object) -> dict[str, object]:
        if self.should_fail:
            raise RuntimeError("boom_capture")
        if self.missing_hwnd and kwargs.get("hwnd_raw"):
            raise bridge.BridgeError(404, "window_not_found", f"Window not found: {kwargs['hwnd_raw']}")
        return self._real.capture_screenshot(**kwargs)  # type: ignore[arg-type]

    def run_ocr(self, **kwargs: object) -> dict[str, object]:
        if self.should_fail:
            raise RuntimeError("boom_ocr")
        return self._real.run_ocr(**kwargs)  # type: ignore[arg-type]


class CountingBridgeServer(bridge.BridgeHTTPServer):
    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.conn_lock = threading.Lock()
        self.connection_count = 0

    def process_request(self, request: object, client_address: object) -> None:
        with self.conn_lock:
            self.connection_count += 1
        super().process_request(request, client_address)


class TestWinCuaBridgeHelpers(unittest.TestCase):
    def test_single_write_for_json_binary_and_errors(self) -> None:
        handler = bridge.BridgeHandler.__new__(bridge.BridgeHandler)
        handler.request_version = "HTTP/1.1"
        handler.requestline = "GET / HTTP/1.1"
        handler.headers = {}
        handler.close_connection = False
        handler._requests_served = 0
        handler.wfile = mock.Mock()

        def read_write(status: bytes, content_type: bytes) -> bytes:
            handler.wfile.write.assert_called_once()
            data = handler.wfile.write.call_args.args[0]
            handler.wfile.write.reset_mock()
            headers, body = data.split(b"\r\n\r\n", 1)
            self.assertTrue(headers.startswith(b"HTTP/1.1 " + status + b"\r\n"))
            self.assertIn(b"Content-Type: " + content_type, headers)
            self.assertIn(f"Content-Length: {len(body)}".encode("ascii"), headers.split(b"\r\n"))
            self.assertIn(b"Connection: close" if handler.close_connection else b"Connection: keep-alive", headers)
            self.assertEqual(headers.count(b"HTTP/1.1"), 1)
            return body

        payload = {"ok": True, "text": "平台考核"}
        handler._send_json(200, payload)
        self.assertEqual(json.loads(read_write(b"200 OK", b"application/json; charset=utf-8")), payload)
        self.assertFalse(handler.close_connection)

        raw = b"\xff\xd8\x00\r\n\r\n\xff\xd9"
        handler._send_bytes(200, "image/jpeg", raw, {"X-CUA-Width": "640"})
        self.assertIn(b"X-CUA-Width: 640\r\n", handler.wfile.write.call_args.args[0])
        self.assertEqual(read_write(b"200 OK", b"image/jpeg"), raw)

        handler._send_json(401, {"ok": False, "error": "unauthorized"})
        self.assertNotIn(b"X-CUA-Width", handler.wfile.write.call_args.args[0])
        self.assertEqual(json.loads(read_write(b"401 Unauthorized", b"application/json"))["error"], "unauthorized")
        self.assertTrue(handler.close_connection)
        self.assertEqual(handler._requests_served, 3)

    def test_parse_bool_param(self) -> None:
        for truthy in ("1", "true", "TRUE", "yes", "on", " 1 "):
            self.assertTrue(bridge.parse_bool_param(truthy, "raw"))
        for falsy in (None, "", "0", "false", "no", "off"):
            self.assertFalse(bridge.parse_bool_param(falsy, "raw"))
        with self.assertRaises(ValueError):
            bridge.parse_bool_param("maybe", "raw")
        with self.assertRaises(ValueError):
            bridge.parse_bool_param("2", "allow_upscale")

    def test_compute_resize_dims_upscale_and_clamp(self) -> None:
        # Default: never upscales
        self.assertEqual(bridge.compute_resize_dims(400, 300, 800, 800), (400, 300))
        self.assertEqual(bridge.compute_resize_dims(1920, 1080, 1280, 1280), (1280, 720))

        # allow_upscale=True: proportional upscale up to max_width/max_height
        self.assertEqual(bridge.compute_resize_dims(400, 300, 800, 800, allow_upscale=True), (800, 600))
        self.assertEqual(bridge.compute_resize_dims(400, 600, 800, 800, allow_upscale=True), (533, 800))
        self.assertEqual(bridge.compute_resize_dims(1920, 1080, 1280, 1280, allow_upscale=True), (1280, 720))

        # Safety cap: MAX_UPSCALE_FACTOR (4.0)
        self.assertEqual(bridge.compute_resize_dims(50, 50, 1000, 1000, allow_upscale=True), (200, 200))
        self.assertEqual(bridge.compute_resize_dims(100, 100, 1600, 1600, allow_upscale=True), (400, 400))

        with self.assertRaises(ValueError):
            bridge.compute_resize_dims(0, 100, 800, 800)

    def test_w1134_param_helpers_and_crop_bgra(self) -> None:
        self.assertEqual(bridge.parse_resample_param(None), "bilinear")
        self.assertEqual(bridge.parse_resample_param(""), "bilinear")
        self.assertEqual(bridge.parse_resample_param("LANCZOS"), "lanczos")
        self.assertEqual(bridge.parse_resample_param("bilinear"), "bilinear")
        with self.assertRaises(ValueError):
            bridge.parse_resample_param("nearest")

        self.assertEqual(bridge.parse_method_param(None), "auto")
        for mode in ("auto", "print_window", "screen", "mss", "pillow"):
            self.assertEqual(bridge.parse_method_param(f" {mode.upper()} "), mode)
        with self.assertRaises(ValueError):
            bridge.parse_method_param("dxcam")

        self.assertIsNone(bridge.parse_roi_input(None))
        self.assertEqual(bridge.parse_roi_input("10,20,110,120"), (10, 20, 110, 120))
        self.assertEqual(bridge.parse_roi_input([10, 20, 110, 120]), (10, 20, 110, 120))
        self.assertEqual(bridge.parse_roi_input((1, 2, 3, 4)), (1, 2, 3, 4))
        with self.assertRaises(ValueError):
            bridge.parse_roi_input([10, 20, 5, 120])

        # 4x2 BGRA image where pixel (x, y) is (x, y, 0, 255)
        buf = bytearray()
        for y in range(2):
            for x in range(4):
                buf.extend((x, y, 0, 255))
        cropped, cw, ch = bridge.crop_bgra_buffer(bytes(buf), 4, 2, (1, 1, 3, 2))
        self.assertEqual((cw, ch), (2, 1))
        self.assertEqual(list(cropped), [1, 1, 0, 255, 2, 1, 0, 255])
        with self.assertRaises(ValueError):
            bridge.crop_bgra_buffer(bytes(buf), 4, 2, (0, 0, 5, 2))


class TestWinCuaBridgeHTTP(unittest.TestCase):
    def setUp(self) -> None:
        self.token = "test-bridge-token-" + os.urandom(8).hex()
        self.backend = FakeBackend()
        self.server = CountingBridgeServer(("127.0.0.1", 0), bridge.BridgeHandler, self.backend, self.token)
        self.host, self.port = self.server.server_address
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def _auth_headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        hdrs = {"Authorization": f"Bearer {self.token}"}
        if extra:
            hdrs.update(extra)
        return hdrs

    def test_health_reports_tcp_nodelay_on_the_accepted_socket(self) -> None:
        self.assertIs(bridge.BridgeHandler.disable_nagle_algorithm, True)
        nodelay = []

        class InspectSocket(bridge.BridgeHandler):
            def setup(self) -> None:
                super().setup()
                nodelay.append(self.connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY))

        self.server.RequestHandlerClass = InspectSocket
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        self.addCleanup(conn.close)
        conn.request("GET", "/health", headers=self._auth_headers({"Connection": "close"}))
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        health = json.loads(response.read())
        self.assertIs(health["disable_nagle_algorithm"], True)
        self.assertEqual(nodelay, [1])

    def test_keep_alive_connection_reuse_and_explicit_close(self) -> None:
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            conn.request("GET", "/health", headers=self._auth_headers())
            r1 = conn.getresponse()
            body1 = json.loads(r1.read().decode("utf-8"))
            self.assertEqual(r1.status, 200)
            self.assertTrue(body1["ok"])
            self.assertEqual(r1.getheader("Connection").lower(), "keep-alive")
            self.assertIsNotNone(r1.getheader("Keep-Alive"))
            sock_id_1 = conn.sock.fileno()

            conn.request("GET", "/screenshot?raw=1&max_width=640&max_height=640", headers=self._auth_headers())
            r2 = conn.getresponse()
            raw2 = r2.read()
            self.assertEqual(r2.status, 200)
            self.assertEqual(r2.getheader("Connection").lower(), "keep-alive")
            self.assertEqual(r2.getheader("Content-Type"), "image/jpeg")
            self.assertEqual(int(r2.getheader("Content-Length")), len(raw2))
            self.assertEqual(conn.sock.fileno(), sock_id_1)

            payload = json.dumps({"type": "move", "x": 100, "y": 200}).encode("utf-8")
            conn.request(
                "POST",
                "/action",
                body=payload,
                headers=self._auth_headers({"Content-Type": "application/json", "Content-Length": str(len(payload))}),
            )
            r3 = conn.getresponse()
            body3 = json.loads(r3.read().decode("utf-8"))
            self.assertEqual(r3.status, 200)
            self.assertTrue(body3["ok"])
            self.assertEqual(r3.getheader("Connection").lower(), "keep-alive")
            self.assertEqual(conn.sock.fileno(), sock_id_1)
            self.assertEqual(self.server.connection_count, 1)

            # Client requesting Connection: close receives close and drops socket
            conn.request("GET", "/windows", headers=self._auth_headers({"Connection": "close"}))
            r4 = conn.getresponse()
            r4.read()
            self.assertEqual(r4.status, 200)
            self.assertEqual(r4.getheader("Connection").lower(), "close")
            self.assertIsNone(conn.sock)
        finally:
            conn.close()

    def test_raw_screenshot_headers_bytes_and_no_base64(self) -> None:
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            with mock.patch.object(bridge.base64, "b64encode", side_effect=AssertionError("b64encode called")):
                conn.request(
                    "GET",
                    "/screenshot?raw=1&crop=100,150,900,600&max_width=640&max_height=640&quality=80",
                    headers=self._auth_headers(),
                )
                resp = conn.getresponse()
                raw = resp.read()

            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("Content-Type"), "image/jpeg")
            self.assertEqual(int(resp.getheader("Content-Length")), len(raw))
            self.assertTrue(raw.startswith(b"\xff\xd8"))
            self.assertEqual(resp.getheader("X-CUA-Width"), "640")
            self.assertEqual(resp.getheader("X-CUA-Height"), "360")
            self.assertEqual(resp.getheader("X-CUA-Orig-Width"), "800")
            self.assertEqual(resp.getheader("X-CUA-Orig-Height"), "450")
            self.assertEqual(resp.getheader("X-CUA-Crop-X"), "100")
            self.assertEqual(resp.getheader("X-CUA-Crop-Y"), "150")
            self.assertEqual(resp.getheader("X-CUA-Format"), "jpeg")
            self.assertEqual(resp.getheader("X-CUA-Upscaled"), "0")

            timing = json.loads(resp.getheader("X-CUA-Timing-Ms"))
            for key in ("grab_ms", "resize_ms", "encode_ms", "total_ms"):
                self.assertIn(key, timing)
                self.assertIsInstance(timing[key], (int, float))
                self.assertGreaterEqual(timing[key], 0.0)

            with Image.open(io.BytesIO(raw)) as img:
                self.assertEqual(img.format, "JPEG")
                self.assertEqual(img.size, (640, 360))
        finally:
            conn.close()

    def test_json_backward_compat_and_timing_ms(self) -> None:
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            for query in ("/screenshot?max_width=640&max_height=640", "/screenshot?raw=0&max_width=640&max_height=640"):
                conn.request("GET", query, headers=self._auth_headers())
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertIn("application/json", resp.getheader("Content-Type"))
                self.assertTrue(body["ok"])
                self.assertEqual(body["format"], "jpeg")
                self.assertEqual(body["width"], 640)
                self.assertEqual(body["height"], 360)
                self.assertEqual(body["orig_width"], 1920)
                self.assertEqual(body["orig_height"], 1080)
                self.assertEqual(body["crop_x"], 0)
                self.assertEqual(body["crop_y"], 0)
                self.assertFalse(body["upscaled"])
                self.assertIn("timing_ms", body)
                for key in ("grab_ms", "resize_ms", "encode_ms", "total_ms"):
                    self.assertIn(key, body["timing_ms"])
                    self.assertGreaterEqual(body["timing_ms"][key], 0.0)
                decoded = base64.b64decode(body["base64"])
                with Image.open(io.BytesIO(decoded)) as img:
                    self.assertEqual(img.size, (640, 360))
        finally:
            conn.close()

    def test_allow_upscale_and_rgba_conversion(self) -> None:
        self.backend.image_grab.mode = "RGBA"
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            # Without allow_upscale=1, ROI stays 400x300
            conn.request(
                "GET",
                "/screenshot?raw=1&crop=300,150,700,450&max_width=800&max_height=800",
                headers=self._auth_headers(),
            )
            r_no = conn.getresponse()
            raw_no = r_no.read()
            self.assertEqual(r_no.status, 200)
            self.assertEqual(r_no.getheader("X-CUA-Width"), "400")
            self.assertEqual(r_no.getheader("X-CUA-Height"), "300")
            self.assertEqual(r_no.getheader("X-CUA-Upscaled"), "0")
            with Image.open(io.BytesIO(raw_no)) as img:
                self.assertEqual(img.size, (400, 300))

            # With allow_upscale=1, Pillow upscales to 800x600 before JPEG encode
            conn.request(
                "GET",
                "/screenshot?raw=1&crop=300,150,700,450&max_width=800&max_height=800&allow_upscale=1&resample=bilinear",
                headers=self._auth_headers(),
            )
            r_up = conn.getresponse()
            raw_up = r_up.read()
            self.assertEqual(r_up.status, 200)
            self.assertEqual(r_up.getheader("X-CUA-Width"), "800")
            self.assertEqual(r_up.getheader("X-CUA-Height"), "600")
            self.assertEqual(r_up.getheader("X-CUA-Orig-Width"), "400")
            self.assertEqual(r_up.getheader("X-CUA-Orig-Height"), "300")
            self.assertEqual(r_up.getheader("X-CUA-Crop-X"), "300")
            self.assertEqual(r_up.getheader("X-CUA-Crop-Y"), "150")
            self.assertEqual(r_up.getheader("X-CUA-Upscaled"), "1")
            with Image.open(io.BytesIO(raw_up)) as img:
                self.assertEqual(img.size, (800, 600))

            # Tiny ROI clamped safely at 4x (50x50 -> 200x200 even with max_width=1000)
            conn.request(
                "GET",
                "/screenshot?raw=1&crop=10,10,60,60&max_width=1000&max_height=1000&allow_upscale=1",
                headers=self._auth_headers(),
            )
            r_cap = conn.getresponse()
            raw_cap = r_cap.read()
            self.assertEqual(r_cap.status, 200)
            self.assertEqual(r_cap.getheader("X-CUA-Width"), "200")
            self.assertEqual(r_cap.getheader("X-CUA-Height"), "200")
            self.assertEqual(r_cap.getheader("X-CUA-Upscaled"), "1")
            with Image.open(io.BytesIO(raw_cap)) as img:
                self.assertEqual(img.size, (200, 200))
        finally:
            conn.close()

    def test_auth_and_error_responses_close_connection(self) -> None:
        # Missing auth
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        conn.request("GET", "/screenshot?raw=1")
        r = conn.getresponse()
        r.read()
        self.assertEqual(r.status, 401)
        self.assertEqual(r.getheader("Connection").lower(), "close")
        conn.close()

        # Wrong token on POST with body closes cleanly
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        payload = json.dumps({"type": "click", "x": 10, "y": 10}).encode("utf-8")
        conn.request(
            "POST",
            "/action",
            body=payload,
            headers={"Authorization": "Bearer wrong", "Content-Type": "application/json"},
        )
        r = conn.getresponse()
        r.read()
        self.assertEqual(r.status, 401)
        self.assertEqual(r.getheader("Connection").lower(), "close")
        conn.close()

        # Invalid query param -> 400 + close
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        conn.request("GET", "/screenshot?raw=invalid", headers=self._auth_headers())
        r = conn.getresponse()
        r.read()
        self.assertEqual(r.status, 400)
        self.assertEqual(r.getheader("Connection").lower(), "close")
        conn.close()

        # Missing hwnd -> 404 + close
        self.backend.missing_hwnd = True
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        conn.request("GET", "/screenshot?hwnd=0x999", headers=self._auth_headers())
        r = conn.getresponse()
        r.read()
        self.assertEqual(r.status, 404)
        self.assertEqual(r.getheader("Connection").lower(), "close")
        conn.close()
        self.backend.missing_hwnd = False

        # Internal failure -> 500 + close
        self.backend.should_fail = True
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        conn.request("GET", "/screenshot?raw=1", headers=self._auth_headers())
        r = conn.getresponse()
        r.read()
        self.assertEqual(r.status, 500)
        self.assertEqual(r.getheader("Connection").lower(), "close")
        conn.close()
        self.backend.should_fail = False

        # Unknown route -> 404 + close
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        conn.request("GET", "/nope", headers=self._auth_headers())
        r = conn.getresponse()
        r.read()
        self.assertEqual(r.status, 404)
        self.assertEqual(r.getheader("Connection").lower(), "close")
        conn.close()

    def test_http10_default_closes_and_transfer_encoding_rejected(self) -> None:
        # Raw HTTP/1.0 request without keep-alive gets Connection: close
        with socket.create_connection((self.host, self.port), timeout=5) as sock:
            sock.sendall(
                f"GET /health HTTP/1.0\r\nHost: {self.host}\r\nAuthorization: Bearer {self.token}\r\n\r\n".encode("ascii")
            )
            data = b""
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                data += chunk
        header_part = data.split(b"\r\n\r\n", 1)[0].decode("ascii")
        self.assertIn("200 OK", header_part)
        self.assertIn("connection: close", header_part.lower())

        # Transfer-Encoding on POST is rejected with 400 + Connection: close
        with socket.create_connection((self.host, self.port), timeout=5) as sock:
            sock.sendall(
                (
                    f"POST /action HTTP/1.1\r\nHost: {self.host}\r\n"
                    f"Authorization: Bearer {self.token}\r\n"
                    "Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
                ).encode("ascii")
            )
            data = b""
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                data += chunk
        header_part = data.split(b"\r\n\r\n", 1)[0].decode("ascii")
        self.assertIn("400", header_part)
        self.assertIn("connection: close", header_part.lower())

    def test_w1134_mss_backend_fallback_and_health(self) -> None:
        fake_mss = FakeMssModule(fail=False)
        self.backend._real._mss_mod = fake_mss
        self.backend._real._mss_local = threading.local()

        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            conn.request("GET", "/health", headers=self._auth_headers())
            r_h = conn.getresponse()
            health = json.loads(r_h.read().decode("utf-8"))
            self.assertEqual(r_h.status, 200)
            self.assertEqual(health["capture_backend"], "mss")
            self.assertTrue(health["mss_available"])
            self.assertTrue(health["print_window_available"])
            self.assertTrue(health["ocr_available"])

            # 1920x1080 with max_width=1920 skips resize and uses mss
            conn.request(
                "GET",
                "/screenshot?raw=1&max_width=1920&max_height=1080&quality=75",
                headers=self._auth_headers(),
            )
            r1 = conn.getresponse()
            raw1 = r1.read()
            self.assertEqual(r1.status, 200)
            self.assertEqual(r1.getheader("X-CUA-Backend"), "mss")
            self.assertEqual(r1.getheader("X-CUA-Width"), "1920")
            self.assertEqual(r1.getheader("X-CUA-Height"), "1080")
            self.assertEqual(len(self.backend.image_grab.calls), 0)
            with Image.open(io.BytesIO(raw1)) as img:
                self.assertEqual(img.size, (1920, 1080))
                px = img.getpixel((10, 10))
                # BGRX (200,120,40,255) -> RGB near (40,120,200)
                self.assertLess(abs(px[0] - 40), 10)
                self.assertLess(abs(px[1] - 120), 10)
                self.assertLess(abs(px[2] - 200), 10)

            # Default resample on resize is bilinear (JSON mode verifies field)
            conn.request("GET", "/screenshot?max_width=1280&max_height=720", headers=self._auth_headers())
            r2 = conn.getresponse()
            body2 = json.loads(r2.read().decode("utf-8"))
            self.assertEqual(r2.status, 200)
            self.assertEqual(body2["backend"], "mss")
            self.assertEqual(body2["resample"], "bilinear")
            self.assertEqual((body2["width"], body2["height"]), (1280, 720))

            # Fallback to pillow if mss raises at runtime in auto mode
            fake_mss.fail = True
            self.backend._real._mss_local = threading.local()
            conn.request("GET", "/screenshot?raw=1&max_width=640&max_height=640", headers=self._auth_headers())
            r3 = conn.getresponse()
            r3.read()
            self.assertEqual(r3.status, 200)
            self.assertEqual(r3.getheader("X-CUA-Backend"), "pillow")
            self.assertEqual(len(self.backend.image_grab.calls), 1)
        finally:
            conn.close()

    def test_w1134_print_window_title_unicode_and_errors(self) -> None:
        from urllib.parse import quote, unquote

        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            # Unicode window_title resolves and percent-encodes X-CUA-Window-Title
            encoded_query = quote("Cortico 桌宠")
            conn.request(
                "GET",
                f"/screenshot?raw=1&window_title={encoded_query}&max_width=1920&max_height=1920",
                headers=self._auth_headers(),
            )
            r1 = conn.getresponse()
            raw1 = r1.read()
            self.assertEqual(r1.status, 200)
            self.assertEqual(r1.getheader("X-CUA-Backend"), "print_window")
            self.assertEqual(r1.getheader("X-CUA-Hwnd"), "0x24d0370")
            self.assertEqual(unquote(r1.getheader("X-CUA-Window-Title")), "Cortico 桌宠")
            self.assertEqual(r1.getheader("X-CUA-Rect"), "0,0,1920,1077")
            self.assertEqual(r1.getheader("X-CUA-Width"), "1920")
            self.assertEqual(r1.getheader("X-CUA-Height"), "1077")
            self.assertTrue(raw1.startswith(b"\xff\xd8"))
            self.assertEqual(self.backend.pw_calls[-1], (0x24D0370, 1920, 1077))

            # Decimal hwnd + ROI crop
            conn.request(
                "GET",
                f"/screenshot?hwnd={0x303}&crop=250,150,650,450&max_width=800&max_height=800",
                headers=self._auth_headers(),
            )
            r2 = conn.getresponse()
            body2 = json.loads(r2.read().decode("utf-8"))
            self.assertEqual(r2.status, 200)
            self.assertEqual(body2["backend"], "print_window")
            self.assertEqual(body2["hwnd"], "0x303")
            self.assertEqual(body2["rect"], [200, 100, 1800, 1000])
            self.assertEqual((body2["crop_x"], body2["crop_y"]), (250, 150))
            self.assertEqual((body2["width"], body2["height"]), (400, 300))

            # Missing window title -> 404 structured error
            conn.request("GET", "/screenshot?window_title=NoSuchWindowXYZ", headers=self._auth_headers())
            r3 = conn.getresponse()
            body3 = json.loads(r3.read().decode("utf-8"))
            self.assertEqual(r3.status, 404)
            self.assertEqual(body3["error_code"], "window_not_found")
            conn.close()

            # Minimized hwnd -> 400 structured error
            self.backend._real.user32 = FakeUser32(iconic_hwnds={0x303})
            conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
            conn.request("GET", "/screenshot?hwnd=0x303", headers=self._auth_headers())
            r4 = conn.getresponse()
            body4 = json.loads(r4.read().decode("utf-8"))
            self.assertEqual(r4.status, 400)
            self.assertEqual(body4["error_code"], "window_minimized")
            conn.close()
            self.backend._real.user32 = FakeUser32()

            # PrintWindow failure -> 500 structured error (no silent wrong capture)
            self.backend.pw_should_fail = True
            conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
            conn.request("GET", "/screenshot?hwnd=0x303", headers=self._auth_headers())
            r5 = conn.getresponse()
            body5 = json.loads(r5.read().decode("utf-8"))
            self.assertEqual(r5.status, 500)
            self.assertEqual(body5["error_code"], "print_window_failed")
        finally:
            conn.close()

    def test_w1134_ocr_get_post_and_unavailable(self) -> None:
        fake_mss = FakeMssModule(fail=False)
        self.backend._real._mss_mod = fake_mss
        self.backend._real._mss_local = threading.local()

        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            # GET /ocr uses mss raw BGRA directly with ROI
            conn.request("GET", "/ocr?lang=zh-Hans-CN&roi=100,200,500,400", headers=self._auth_headers())
            r1 = conn.getresponse()
            body1 = json.loads(r1.read().decode("utf-8"))
            self.assertEqual(r1.status, 200)
            self.assertTrue(body1["ok"])
            self.assertEqual(body1["lang"], "zh-Hans-CN")
            self.assertEqual(body1["backend"], "mss")
            self.assertEqual((body1["width"], body1["height"]), (400, 200))
            self.assertEqual((body1["crop_x"], body1["crop_y"]), (100, 200))
            self.assertIn("elapsed_ms", body1)
            self.assertEqual(body1["lines"], [{"text": "平台考核", "bbox": [10, 20, 100, 24]}])
            self.assertEqual(self.backend.ocr_worker.calls[-1]["first_pixel"], [200, 120, 40, 255])

            # POST /ocr with window_title uses PrintWindow directly
            payload = json.dumps({"window_title": "Mock App", "lang": "zh-Hans-CN", "roi": [200, 100, 600, 300]}).encode("utf-8")
            conn.request(
                "POST",
                "/ocr",
                body=payload,
                headers=self._auth_headers({"Content-Type": "application/json", "Content-Length": str(len(payload))}),
            )
            r2 = conn.getresponse()
            body2 = json.loads(r2.read().decode("utf-8"))
            self.assertEqual(r2.status, 200)
            self.assertEqual(body2["backend"], "print_window")
            self.assertEqual(body2["hwnd"], "0x303")
            self.assertEqual((body2["width"], body2["height"]), (400, 200))
            self.assertEqual(self.backend.ocr_worker.calls[-1]["first_pixel"], [60, 200, 40, 255])

            # Graceful 501 when winrt is not installed
            self.backend.ocr_worker.available = False
            conn.request("GET", "/ocr", headers=self._auth_headers())
            r3 = conn.getresponse()
            body3 = json.loads(r3.read().decode("utf-8"))
            self.assertEqual(r3.status, 501)
            self.assertFalse(body3["ok"])
            self.assertEqual(body3["error_code"], "ocr_unavailable")
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
