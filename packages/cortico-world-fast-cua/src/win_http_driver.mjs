import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { redactSecrets } from './cerebellum.mjs';
import {
  DEFAULT_GRID_STEP_PX,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_MAX_FRAME_WIDTH,
  DEFAULT_MIN_WINDOW_HEIGHT,
  DEFAULT_MIN_WINDOW_WIDTH,
  DEFAULT_ROI_MAX_HEIGHT,
  DEFAULT_WIN_BRIDGE_URL,
  DEFAULT_WIN_DISPLAY,
  normalizeWinBridgeUrl,
  parseCropRect,
  validateResample,
  validateTokenFilePath,
} from './config.mjs';
import { createWin3TierRouter } from './win_3tier_router.mjs';
import {
  annotateFrameWithFfmpeg,
  buildGridOverlayFilter,
  computeUpscaleTarget,
  qualityToFfmpegQscale,
  readJpegDimensions,
  resolveRoiCrop,
  sampleSmoothPath,
} from './x11_driver.mjs';
export { createWin3TierRouter } from './win_3tier_router.mjs';
const HWND_RE = /^0x[0-9a-fA-F]+$/;
const KEY_TOKEN_RE = /^[A-Za-z0-9_+\-]+$/;

function roundMs(val) {
  return Math.max(0, Math.round(Number(val) * 100) / 100);
}

function toFiniteNonNeg(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? roundMs(n) : null;
}

function parseHeaderInt(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function parseHeaderTimingJson(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseHeaderRect(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  const parts = s.split(',').map(p => p.trim());
  if (parts.length !== 4) return null;
  const nums = parts.map(p => Number(p));
  return nums.every(n => Number.isFinite(n)) ? nums.map(n => Math.trunc(n)) : null;
}

function safeDecodeHeader(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const SUPPORTED_CAPTURE_METHODS = Object.freeze(['auto', 'print_window', 'screen', 'mss', 'pillow']);

function parseOptionalCoord(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function defaultExecFileImpl(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function abortableSleep(ms, signal) {
  const clamped = Math.min(10000, Math.max(0, Math.round(Number(ms) || 0)));
  if (clamped === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('ABORTED'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, clamped);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('ABORTED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isFullScreenTarget(titlePattern) {
  if (titlePattern === undefined || titlePattern === null) return true;
  const norm = String(titlePattern).trim().toLowerCase();
  return norm === '' || norm === '*' || norm === 'desktop';
}

export function validateHwnd(hwnd) {
  if (typeof hwnd !== 'string' || !HWND_RE.test(hwnd)) {
    throw new Error(`INVALID_WINDOW_ID: expected hex hwnd like 0x1a04bc; got ${String(hwnd ?? '')}`);
  }
  return hwnd;
}

export function resolveWinBridgeToken({ winBridgeToken = '', winBridgeTokenFile = '' } = {}) {
  if (typeof winBridgeToken === 'string' && winBridgeToken.trim()) {
    return winBridgeToken.trim();
  }
  const validatedPath = validateTokenFilePath(winBridgeTokenFile);
  if (validatedPath) {
    try {
      return readFileSync(validatedPath, 'utf8').trim();
    } catch {
      return '';
    }
  }
  return '';
}

function checkCoord(v, name) {
  const n = Number(v);
  if (v === null || v === undefined || typeof v === 'boolean' || v === '' || !Number.isSafeInteger(n) || n < 0 || n > 16384) {
    throw new Error(`INVALID_COORD: ${name} must be a non-negative integer <= 16384; got ${v}`);
  }
  return n;
}

function validateKeyToken(token) {
  const k = String(token ?? '').trim();
  if (!k || !KEY_TOKEN_RE.test(k) || k.startsWith('-')) {
    throw new Error(`INVALID_KEY: invalid key token ${k}`);
  }
  return k;
}

export function buildWinBridgeActionPayload(action) {
  if (!action || typeof action !== 'object') {
    throw new Error('INVALID_ACTION: action object required');
  }

  switch (action.type) {
    case 'click': {
      const payload = {
        type: 'click',
        x: checkCoord(action.x, 'x'),
        y: checkCoord(action.y, 'y'),
      };
      if (action.button) {
        const button = String(action.button).trim().toLowerCase();
        if (!['left', 'right', 'middle'].includes(button)) {
          throw new Error(`INVALID_BUTTON: unsupported mouse button ${button}`);
        }
        payload.button = button;
      }
      if (action.clicks !== undefined) {
        const clicks = Number(action.clicks);
        if (!Number.isInteger(clicks) || (clicks !== 1 && clicks !== 2)) {
          throw new Error(`INVALID_CLICKS: clicks must be 1 or 2; got ${action.clicks}`);
        }
        payload.clicks = clicks;
      }
      return payload;
    }
    case 'dblclick':
    case 'double_click':
      return {
        type: 'double_click',
        x: checkCoord(action.x, 'x'),
        y: checkCoord(action.y, 'y'),
      };
    case 'rightclick':
    case 'right_click':
      return {
        type: 'right_click',
        x: checkCoord(action.x, 'x'),
        y: checkCoord(action.y, 'y'),
      };
    case 'move':
      return {
        type: 'move',
        x: checkCoord(action.x, 'x'),
        y: checkCoord(action.y, 'y'),
      };
    case 'drag': {
      const payload = {
        type: 'drag',
        x: checkCoord(action.x, 'x'),
        y: checkCoord(action.y, 'y'),
        to_x: checkCoord(action.to_x ?? action.toX, 'to_x'),
        to_y: checkCoord(action.to_y ?? action.toY, 'to_y'),
      };
      if (action.steps !== undefined) {
        const steps = Math.round(Number(action.steps));
        if (!Number.isFinite(steps) || steps < 1 || steps > 100) {
          throw new Error(`INVALID_DRAG_STEPS: steps must be 1..100; got ${action.steps}`);
        }
        payload.steps = steps;
      }
      if (action.duration_ms !== undefined || action.durationMs !== undefined) {
        const durationMs = Math.round(Number(action.duration_ms ?? action.durationMs));
        if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 5000) {
          throw new Error(`INVALID_DRAG_DURATION: duration_ms must be 0..5000; got ${action.duration_ms ?? action.durationMs}`);
        }
        payload.duration_ms = durationMs;
      }
      return payload;
    }
    case 'path': {
      const rawPts = Array.isArray(action.points) ? action.points : [];
      if (rawPts.length < 2) {
        throw new Error('INVALID_PATH: at least 2 points required');
      }
      const pts = rawPts.map((p, idx) => ({
        x: checkCoord(p?.x, `points[${idx}].x`),
        y: checkCoord(p?.y, `points[${idx}].y`),
      }));
      const sampled = sampleSmoothPath(pts);
      const segments = [];
      for (let i = 0; i < sampled.length - 1; i++) {
        const a = sampled[i];
        const b = sampled[i + 1];
        if (a.x === b.x && a.y === b.y) continue;
        segments.push({
          type: 'drag',
          x: a.x,
          y: a.y,
          to_x: b.x,
          to_y: b.y,
          steps: 2,
          duration_ms: 12,
        });
      }
      if (segments.length === 0) return null;
      return {
        type: 'path_segmented_drag',
        points: pts,
        sampledPoints: sampled,
        segments,
        degradedFrom: 'path',
      };
    }
    case 'scroll': {
      const payload = { type: 'scroll' };
      if (action.x !== undefined && action.y !== undefined && action.x !== null && action.y !== null) {
        payload.x = checkCoord(action.x, 'x');
        payload.y = checkCoord(action.y, 'y');
      }
      if (action.direction) {
        const direction = String(action.direction).trim().toLowerCase();
        if (direction !== 'up' && direction !== 'down') {
          throw new Error(`INVALID_SCROLL_DIRECTION: expected up|down; got ${action.direction}`);
        }
        const amount = Math.min(100, Math.max(1, Math.round(Number(action.amount) || 3)));
        payload.direction = direction;
        payload.amount = amount;
        return payload;
      }
      if (action.delta !== undefined) {
        const delta = Math.round(Number(action.delta));
        if (!Number.isFinite(delta) || delta === 0) return null;
        payload.delta = Math.min(12000, Math.max(-12000, delta));
        return payload;
      }
      const dy = Math.round(Number(action.dy));
      if (!Number.isFinite(dy) || dy === 0) return null;
      // Match X11/RIL convention: positive dy scrolls down, negative dy scrolls up.
      payload.direction = dy > 0 ? 'down' : 'up';
      payload.amount = Math.min(100, Math.abs(dy));
      return payload;
    }
    case 'type':
      return {
        type: 'type',
        text: String(action.text ?? ''),
      };
    case 'key':
    case 'hotkey': {
      const holdRaw = action.hold_ms ?? action.holdMs;
      const holdObj = {};
      if (holdRaw !== undefined) {
        const holdMs = Math.round(Number(holdRaw));
        if (!Number.isFinite(holdMs) || holdMs < 0 || holdMs > 10000) {
          throw new Error(`INVALID_HOLD_MS: hold_ms must be 0..10000; got ${holdRaw}`);
        }
        holdObj.hold_ms = holdMs;
      }
      if (Array.isArray(action.keys) && action.keys.length > 0) {
        const keys = action.keys.map(validateKeyToken);
        return { type: 'hotkey', keys, ...holdObj };
      }
      const rawKey = String(action.key ?? action.keys ?? '').trim();
      if (!rawKey) {
        throw new Error('INVALID_KEY: key or keys is required');
      }
      if (rawKey.includes('+')) {
        const parts = rawKey.split('+').map(p => p.trim()).filter(Boolean).map(validateKeyToken);
        if (parts.length === 0) {
          throw new Error(`INVALID_KEY: invalid key token ${rawKey}`);
        }
        return { type: 'hotkey', keys: parts, ...holdObj };
      }
      return { type: 'key', key: validateKeyToken(rawKey), ...holdObj };
    }
    case 'wait': {
      const ms = Math.min(10000, Math.max(0, Math.round(Number(action.ms) || 0)));
      return { type: 'wait', ms };
    }
    case 'done':
    case 'fail':
      return null;
    default:
      throw new Error(`UNKNOWN_ACTION_TYPE: ${action.type}`);
  }
}

export function createWinHttpDriver(options = {}) {
  const baseUrl = normalizeWinBridgeUrl(options.winBridgeUrl || DEFAULT_WIN_BRIDGE_URL);
  const displayLabel = typeof options.display === 'string' && options.display.trim()
    ? options.display.trim()
    : DEFAULT_WIN_DISPLAY;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const execFileImpl = options.execFileImpl || defaultExecFileImpl;
  const tempBaseDir = options.tempDir || tmpdir();
  const requestTimeoutMs = Math.min(60000, Math.max(500, Math.round(Number(options.requestTimeoutMs) || 10000)));
  const explicitToken = typeof options.winBridgeToken === 'string' ? options.winBridgeToken.trim() : '';
  const tokenFile = validateTokenFilePath(options.winBridgeTokenFile);

  function getToken() {
    return resolveWinBridgeToken({ winBridgeToken: explicitToken, winBridgeTokenFile: tokenFile });
  }

  async function executeRequest(method, pathAndQuery, { body, headers: extraHeaders, signal } = {}, handleResponse) {
    signal?.throwIfAborted();
    const token = getToken();
    if (!token) {
      throw new Error('MISSING_WIN_BRIDGE_TOKEN: winBridgeToken or readable winBridgeTokenFile is required');
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(new Error('WIN_BRIDGE_TIMEOUT')), requestTimeoutMs);
    const onExternalAbort = () => controller.abort(signal.reason || new Error('ABORTED'));
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    const headers = {
      authorization: `Bearer ${token}`,
      ...(extraHeaders || {}),
    };
    const fetchOpts = {
      method,
      headers,
      signal: controller.signal,
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body);
    }

    try {
      const resp = await fetchImpl(`${baseUrl}${pathAndQuery}`, fetchOpts);
      return await handleResponse(resp, token);
    } catch (err) {
      if (err?.message && !String(err.message).includes('WIN_BRIDGE_')) {
        const wrapped = new Error(redactSecrets(err.message, token));
        wrapped.cause = err;
        throw wrapped;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async function throwHttpError(resp, token) {
    const rawText = await resp.text().catch(() => '');
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }
    const detail = data?.error || rawText.slice(0, 200) || `HTTP ${resp.status}`;
    const err = new Error(`WIN_BRIDGE_HTTP_${resp.status}: ${redactSecrets(detail, token)}`);
    err.status = resp.status;
    err.body = data;
    throw err;
  }

  async function requestJson(method, pathAndQuery, { body, signal } = {}) {
    return executeRequest(method, pathAndQuery, { body, signal }, async (resp, token) => {
      const rawText = await resp.text().catch(() => '');
      let data = null;
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = null;
        }
      }
      if (!resp.ok) {
        const detail = data?.error || rawText.slice(0, 200) || `HTTP ${resp.status}`;
        const err = new Error(`WIN_BRIDGE_HTTP_${resp.status}: ${redactSecrets(detail, token)}`);
        err.status = resp.status;
        err.body = data;
        throw err;
      }
      if (!data || typeof data !== 'object') {
        throw new Error(`WIN_BRIDGE_BAD_JSON: expected JSON object from ${pathAndQuery}`);
      }
      return data;
    });
  }

  async function requestScreenshot(pathAndQuery, { signal } = {}) {
    return executeRequest(
      'GET',
      pathAndQuery,
      { headers: { accept: 'image/jpeg, application/json' }, signal },
      async (resp, token) => {
        if (!resp.ok) {
          await throwHttpError(resp, token);
        }
        const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
        const isBinaryImage = (
          contentType.includes('image/jpeg')
          || contentType.includes('image/png')
          || contentType.includes('application/octet-stream')
        );
        if (isBinaryImage && typeof resp.arrayBuffer === 'function') {
          const buffer = Buffer.from(await resp.arrayBuffer());
          const hdrFormat = String(resp.headers?.get?.('x-cua-format') || '').trim().toLowerCase();
          const format = hdrFormat || (contentType.includes('image/png') ? 'png' : 'jpeg');
          const hdrUpscaled = String(resp.headers?.get?.('x-cua-upscaled') || '').trim().toLowerCase();
          const hdrBackend = String(resp.headers?.get?.('x-cua-backend') || '').trim() || null;
          const hdrHwnd = String(resp.headers?.get?.('x-cua-hwnd') || '').trim() || null;
          const hdrWindowTitle = safeDecodeHeader(resp.headers?.get?.('x-cua-window-title'));
          const hdrRect = parseHeaderRect(resp.headers?.get?.('x-cua-rect'));
          return {
            transferMode: format === 'png' || contentType.includes('image/png') ? 'raw_png' : 'raw_jpeg',
            buffer,
            base64: null,
            meta: {
              width: parseHeaderInt(resp.headers?.get?.('x-cua-width')),
              height: parseHeaderInt(resp.headers?.get?.('x-cua-height')),
              orig_width: parseHeaderInt(resp.headers?.get?.('x-cua-orig-width')),
              orig_height: parseHeaderInt(resp.headers?.get?.('x-cua-orig-height')),
              crop_x: parseHeaderInt(resp.headers?.get?.('x-cua-crop-x')),
              crop_y: parseHeaderInt(resp.headers?.get?.('x-cua-crop-y')),
              format,
              backend: hdrBackend,
              hwnd: hdrHwnd,
              window_title: hdrWindowTitle,
              rect: hdrRect,
              upscaled: hdrUpscaled === '1' || hdrUpscaled === 'true',
              timing_ms: parseHeaderTimingJson(resp.headers?.get?.('x-cua-timing-ms')),
            },
          };
        }

        const rawText = await resp.text().catch(() => '');
        let data = null;
        if (rawText) {
          try {
            data = JSON.parse(rawText);
          } catch {
            data = null;
          }
        }
        if (!data || typeof data !== 'object') {
          throw new Error(`WIN_BRIDGE_BAD_JSON: expected JSON object from ${pathAndQuery}`);
        }
        const base64 = typeof data.base64 === 'string' ? data.base64 : '';
        return {
          transferMode: 'json_base64',
          buffer: Buffer.from(base64, 'base64'),
          base64,
          meta: data,
        };
      },
    );
  }

  async function probeCapabilities({ signal } = {}) {
    let hasFfmpeg = false;
    let ffmpegPath = null;
    try {
      const res = await execFileImpl('which', ['ffmpeg'], { timeout: Math.min(requestTimeoutMs, 3000) });
      const resolved = String(res?.stdout ?? '').trim().split(/\r?\n/)[0] || '';
      if (resolved) {
        hasFfmpeg = true;
        ffmpegPath = resolved;
      }
    } catch {
      hasFfmpeg = false;
      ffmpegPath = null;
    }

    try {
      const health = await requestJson('GET', '/health', { signal });
      const ok = health?.ok === true;
      return {
        ok,
        tools: { win_http_bridge: ok, ffmpeg: hasFfmpeg },
        paths: { win_http_bridge: ok ? baseUrl : null, ffmpeg: ffmpegPath },
        missing: ok ? [] : ['win_http_bridge'],
        ...(ok ? { health } : {}),
      };
    } catch (err) {
      const token = getToken();
      return {
        ok: false,
        tools: { win_http_bridge: false, ffmpeg: hasFfmpeg },
        paths: { win_http_bridge: null, ffmpeg: ffmpegPath },
        missing: ['win_http_bridge'],
        error: redactSecrets(err?.message || String(err), token),
      };
    }
  }

  async function getScreenGeometry({ signal } = {}) {
    try {
      const health = await requestJson('GET', '/health', { signal });
      const width = Number(health?.screen?.width);
      const height = Number(health?.screen?.height);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width, height };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function probeWindowState(
    titlePattern = '*',
    {
      minWidth = DEFAULT_MIN_WINDOW_WIDTH,
      minHeight = DEFAULT_MIN_WINDOW_HEIGHT,
      signal,
    } = {},
  ) {
    if (isFullScreenTarget(titlePattern)) {
      const screen = await getScreenGeometry({ signal });
      if (!screen) {
        return { viewable: null, hidden: null, candidatesCount: 0 };
      }
      const full = {
        id: 'desktop',
        hwnd: '0x0',
        title: 'desktop',
        x: 0,
        y: 0,
        width: screen.width,
        height: screen.height,
        area: screen.width * screen.height,
        mapState: 'IsViewable',
        fullScreen: true,
      };
      return { viewable: full, hidden: null, candidatesCount: 1 };
    }

    const qs = `?title=${encodeURIComponent(String(titlePattern))}`;
    const data = await requestJson('GET', `/windows${qs}`, { signal });
    const list = Array.isArray(data.windows) ? data.windows : [];
    const safeMinW = Number.isFinite(Number(minWidth)) && Number(minWidth) >= 0 ? Number(minWidth) : DEFAULT_MIN_WINDOW_WIDTH;
    const safeMinH = Number.isFinite(Number(minHeight)) && Number(minHeight) >= 0 ? Number(minHeight) : DEFAULT_MIN_WINDOW_HEIGHT;

    const viewableList = [];
    const hiddenList = [];

    for (const w of list) {
      if (!w || typeof w !== 'object') continue;
      const width = Number(w.width);
      const height = Number(w.height);
      const x = Number(w.x);
      const y = Number(w.y);
      const hwnd = String(w.hwnd || '');
      if (!HWND_RE.test(hwnd)) continue;

      const isMinimized = w.minimized === true || (Number.isFinite(x) && Number.isFinite(y) && x <= -30000 && y <= -30000);
      const entry = {
        id: hwnd,
        hwnd,
        title: String(w.title || ''),
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        width: Number.isFinite(width) ? width : 0,
        height: Number.isFinite(height) ? height : 0,
        area: (Number.isFinite(width) ? width : 0) * (Number.isFinite(height) ? height : 0),
        mapState: isMinimized ? 'IsUnMapped' : 'IsViewable',
      };

      if (isMinimized) {
        hiddenList.push(entry);
      } else if (entry.width >= safeMinW && entry.height >= safeMinH) {
        viewableList.push(entry);
      }
    }

    viewableList.sort((a, b) => b.area - a.area);
    hiddenList.sort((a, b) => b.area - a.area);

    return {
      viewable: viewableList[0] || null,
      hidden: hiddenList[0] || null,
      candidatesCount: viewableList.length + hiddenList.length,
    };
  }

  async function findWindowGeometry(titlePattern = '*', options = {}) {
    const state = await probeWindowState(titlePattern, options);
    return state.viewable;
  }

  async function activateWindow(windowId, { dryRun = false, settleMs = 180, signal } = {}) {
    const t0 = Date.now();
    if (windowId === 'desktop') {
      return {
        ok: true,
        dryRun: Boolean(dryRun),
        executed: false,
        command: 'win_http',
        args: ['activate', 'desktop'],
        method: 'desktop_noop',
        windowId: 'desktop',
        settleMs: 0,
        actMs: Date.now() - t0,
      };
    }

    const validHwnd = validateHwnd(windowId);
    const args = ['activate', validHwnd];
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        executed: false,
        command: 'win_http',
        args,
      };
    }
    if (signal?.aborted) {
      throw (signal.reason || new Error('ABORTED'));
    }

    let res;
    try {
      res = await requestJson('POST', '/activate', { body: { hwnd: validHwnd }, signal });
    } catch (err) {
      const wrapped = new Error(`WINDOW_ACTIVATE_FAILED: ${err?.message || String(err)}`);
      wrapped.cause = err;
      throw wrapped;
    }

    const clampedSettleMs = Math.min(10000, Math.max(0, Math.round(Number(settleMs) || 0)));
    await abortableSleep(clampedSettleMs, signal);

    return {
      ok: true,
      dryRun: false,
      executed: true,
      command: 'win_http',
      args,
      method: 'win_http_activate',
      windowId: validHwnd,
      window: res,
      settleMs: clampedSettleMs,
      actMs: Date.now() - t0,
    };
  }

  async function captureFrame({
    windowGeom = null,
    screenGeom = null,
    roi = null,
    upscale = undefined,
    maxWidth = DEFAULT_MAX_FRAME_WIDTH,
    maxHeight = undefined,
    jpegQuality = DEFAULT_JPEG_QUALITY,
    crop = null,
    resample = undefined,
    windowTitle = undefined,
    method = undefined,
    outPath = '',
    keepFile = false,
    gridOverlay = false,
    gridStepPx = DEFAULT_GRID_STEP_PX,
    markLastAction = false,
    lastAction = null,
    signal,
  } = {}) {
    const t0 = Date.now();
    const tPerf0 = performance.now();
    const clampedMaxW = Math.min(1920, Math.max(256, Math.round(Number(maxWidth) || DEFAULT_MAX_FRAME_WIDTH)));
    const clampedMaxH = Math.min(1920, Math.max(256, Math.round(Number(maxHeight) || clampedMaxW)));
    const clampedQuality = Math.min(100, Math.max(20, Math.round(Number(jpegQuality) || DEFAULT_JPEG_QUALITY)));
    const parsedCrop = parseCropRect(crop);

    const effectiveScreen = screenGeom
      || (windowGeom?.fullScreen && Number(windowGeom.width) > 0 && Number(windowGeom.height) > 0
        ? { width: Number(windowGeom.width), height: Number(windowGeom.height) }
        : null);
    let baseCrop = null;
    if (parsedCrop) {
      baseCrop = { x: parsedCrop.x1, y: parsedCrop.y1, width: parsedCrop.width, height: parsedCrop.height };
    } else if (windowGeom && !windowGeom.fullScreen && Number(windowGeom.width) > 0 && Number(windowGeom.height) > 0) {
      baseCrop = {
        x: Math.round(Number(windowGeom.x) || 0),
        y: Math.round(Number(windowGeom.y) || 0),
        width: Math.round(Number(windowGeom.width)),
        height: Math.round(Number(windowGeom.height)),
      };
    }
    const roiCrop = roi ? resolveRoiCrop(roi, baseCrop, effectiveScreen) : null;
    const shouldUpscale = Boolean(upscale === true || (roiCrop && upscale !== false));
    const wantsOverlay = Boolean(gridOverlay || (markLastAction && lastAction));

    const params = new URLSearchParams({
      quality: String(clampedQuality),
      max_width: String(clampedMaxW),
      max_height: String(clampedMaxH),
      raw: '1',
    });
    if (shouldUpscale && !wantsOverlay) {
      params.set('allow_upscale', '1');
    }

    const rawHwnd = windowGeom && !windowGeom.fullScreen ? (windowGeom.hwnd || windowGeom.id) : null;
    if (rawHwnd && rawHwnd !== 'desktop' && rawHwnd !== '0x0') {
      params.set('hwnd', validateHwnd(rawHwnd));
    } else if (typeof windowTitle === 'string' && windowTitle.trim()) {
      params.set('window_title', windowTitle.trim());
    }
    if (method !== undefined && method !== null && String(method).trim() !== '') {
      const normMethod = String(method).trim().toLowerCase();
      if (!SUPPORTED_CAPTURE_METHODS.includes(normMethod)) {
        throw new Error(`INVALID_CAPTURE_METHOD: expected ${SUPPORTED_CAPTURE_METHODS.join('|')}; got ${method}`);
      }
      params.set('method', normMethod);
    }
    const effectiveCropParam = roiCrop
      ? `${roiCrop.x},${roiCrop.y},${roiCrop.x + roiCrop.width},${roiCrop.y + roiCrop.height}`
      : (parsedCrop ? parsedCrop.param : null);
    if (effectiveCropParam) {
      params.set('crop', effectiveCropParam);
    }
    if (resample !== undefined && resample !== null && String(resample).trim() !== '') {
      params.set('resample', validateResample(resample));
    }

    const tHttp0 = performance.now();
    const shot = await requestScreenshot(`/screenshot?${params.toString()}`, { signal });
    const httpMs = roundMs(performance.now() - tHttp0);

    const res = shot.meta || {};
    let buffer = shot.buffer;
    let base64 = shot.base64;
    const dims = readJpegDimensions(buffer);

    let imageWidth = Number(res.width) > 0 ? Number(res.width) : (dims?.width || clampedMaxW);
    let imageHeight = Number(res.height) > 0 ? Number(res.height) : (dims?.height || Math.round(clampedMaxW * 0.75));
    const parsedCropX = parseOptionalCoord(res.crop_x);
    const parsedCropY = parseOptionalCoord(res.crop_y);
    const cropX = parsedCropX !== null ? parsedCropX : (roiCrop ? roiCrop.x : (parsedCrop ? parsedCrop.x1 : 0));
    const cropY = parsedCropY !== null ? parsedCropY : (roiCrop ? roiCrop.y : (parsedCrop ? parsedCrop.y1 : 0));
    const origWidth = Number(res.orig_width) > 0 ? Number(res.orig_width) : (roiCrop ? roiCrop.width : imageWidth);
    const origHeight = Number(res.orig_height) > 0 ? Number(res.orig_height) : (roiCrop ? roiCrop.height : imageHeight);
    const cropWidth = origWidth;
    const cropHeight = origHeight;

    const effectiveRoiMaxH = roiCrop
      ? Math.min(1920, Math.max(256, Math.round(Number(maxHeight) || DEFAULT_ROI_MAX_HEIGHT)))
      : clampedMaxH;
    const bridgeUpscaled = Boolean(
      res.upscaled === true
      || (origWidth > 0 && origHeight > 0 && (imageWidth > origWidth || imageHeight > origHeight)),
    );
    const needsUpscale = Boolean(
      shouldUpscale &&
      imageWidth > 0 &&
      imageHeight > 0 &&
      ((!bridgeUpscaled && imageWidth < clampedMaxW && imageHeight < effectiveRoiMaxH) || imageHeight > effectiveRoiMaxH),
    );
    let upscaleApplied = bridgeUpscaled;
    let overlayApplied = false;
    let ffmpegMs = 0;

    if ((needsUpscale || wantsOverlay) && buffer.length > 0) {
      const upscalePlan = needsUpscale
        ? computeUpscaleTarget(imageWidth, imageHeight, clampedMaxW, effectiveRoiMaxH)
        : null;
      const targetW = upscalePlan ? upscalePlan.targetW : imageWidth;
      const targetH = upscalePlan ? upscalePlan.targetH : imageHeight;
      const scaleFilter = upscalePlan ? upscalePlan.filter : '';
      const overlayFilter = wantsOverlay
        ? buildGridOverlayFilter(targetW, targetH, {
            gridOverlay: Boolean(gridOverlay),
            gridStepPx,
            lastAction: markLastAction ? lastAction : null,
          })
        : '';
      const fullFilter = [scaleFilter, overlayFilter].filter(Boolean).join(',');
      if (fullFilter) {
        const tFfmpeg0 = performance.now();
        const token = randomBytes(6).toString('hex');
        const tmpInPath = join(tempBaseDir, `fast-cua-win-in-${token}.jpg`);
        const tmpOutPath = join(tempBaseDir, `fast-cua-win-out-${token}.jpg`);
        const qv = qualityToFfmpegQscale(clampedQuality);
        try {
          mkdirSync(tempBaseDir, { recursive: true });
          writeFileSync(tmpInPath, buffer);
          let ranFilter = false;
          try {
            await execFileImpl(
              'ffmpeg',
              ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpInPath, '-vf', fullFilter, '-frames:v', '1', '-q:v', String(qv), tmpOutPath],
              { timeout: requestTimeoutMs },
            );
            if (existsSync(tmpOutPath)) {
              ranFilter = true;
              upscaleApplied = bridgeUpscaled || needsUpscale;
              overlayApplied = Boolean(overlayFilter);
            }
          } catch {
            if (scaleFilter && overlayFilter) {
              try {
                await execFileImpl(
                  'ffmpeg',
                  ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpInPath, '-vf', scaleFilter, '-frames:v', '1', '-q:v', String(qv), tmpOutPath],
                  { timeout: requestTimeoutMs },
                );
                if (existsSync(tmpOutPath)) {
                  ranFilter = true;
                  upscaleApplied = true;
                  overlayApplied = false;
                }
              } catch {
                ranFilter = false;
              }
            }
          }
          if (ranFilter && existsSync(tmpOutPath)) {
            const processed = readFileSync(tmpOutPath);
            if (processed.length > 0) {
              buffer = processed;
              base64 = buffer.toString('base64');
              const outDims = readJpegDimensions(buffer);
              imageWidth = outDims?.width || (upscaleApplied ? targetW : imageWidth);
              imageHeight = outDims?.height || (upscaleApplied ? targetH : imageHeight);
            }
          }
        } finally {
          try { rmSync(tmpInPath, { force: true }); } catch { /* ignore */ }
          try { rmSync(tmpOutPath, { force: true }); } catch { /* ignore */ }
          ffmpegMs = roundMs(performance.now() - tFfmpeg0);
        }
      }
    }

    if (base64 === null) {
      base64 = buffer.toString('base64');
    }

    const sha256 = createHash('sha256').update(buffer).digest('hex');

    let savedPath = null;
    if (outPath || keepFile) {
      savedPath = outPath || null;
      if (savedPath) {
        mkdirSync(dirname(savedPath), { recursive: true });
        writeFileSync(savedPath, buffer);
      }
    }

    const hasAnyCrop = Boolean(roiCrop || parsedCrop);
    const screenWidth = Number(screenGeom?.width) > 0
      ? Number(screenGeom.width)
      : (!hasAnyCrop && windowGeom?.fullScreen && cropX === 0 && cropY === 0 ? origWidth : null);
    const screenHeight = Number(screenGeom?.height) > 0
      ? Number(screenGeom.height)
      : (!hasAnyCrop && windowGeom?.fullScreen && cropX === 0 && cropY === 0 ? origHeight : null);

    const bridgeTiming = res.timing_ms && typeof res.timing_ms === 'object' ? res.timing_ms : null;
    const totalMs = roundMs(performance.now() - tPerf0);
    const captureTimings = {
      bridgeGrabMs: toFiniteNonNeg(bridgeTiming?.grab_ms),
      bridgeResizeMs: toFiniteNonNeg(bridgeTiming?.resize_ms),
      bridgeEncodeMs: toFiniteNonNeg(bridgeTiming?.encode_ms),
      bridgeTotalMs: toFiniteNonNeg(bridgeTiming?.total_ms),
      httpMs,
      ffmpegMs,
      totalMs,
      transferMode: shot.transferMode,
      backend: typeof res.backend === 'string' && res.backend.trim() ? res.backend.trim() : null,
    };

    const windowMetaFields = {};
    if (typeof res.hwnd === 'string' && res.hwnd.trim()) {
      windowMetaFields.windowHwnd = res.hwnd.trim();
    }
    if (typeof res.window_title === 'string' && res.window_title.trim()) {
      windowMetaFields.windowTitle = res.window_title.trim();
    }
    if (Array.isArray(res.rect) && res.rect.length === 4 && res.rect.every(n => Number.isFinite(Number(n)))) {
      windowMetaFields.windowRect = res.rect.map(n => Math.trunc(Number(n)));
    }

    return {
      ok: true,
      path: savedPath,
      mimeType: res.format === 'png' && !upscaleApplied && !overlayApplied ? 'image/png' : 'image/jpeg',
      bytes: buffer.length,
      sha256,
      base64,
      imageWidth,
      imageHeight,
      cropX,
      cropY,
      cropWidth,
      cropHeight,
      origWidth,
      origHeight,
      screenWidth,
      screenHeight,
      roiApplied: hasAnyCrop,
      upscaleApplied,
      overlayApplied,
      windowGeom: windowGeom || null,
      ...windowMetaFields,
      captureMs: Date.now() - t0,
      captureTimings,
    };
  }

  async function executeAction(action, { dryRun = false, signal } = {}) {
    const t0 = Date.now();
    if (!action || typeof action !== 'object') {
      return {
        ok: false,
        errorCode: 'INVALID_ACTION',
        error: 'Action object required',
        dryRun: Boolean(dryRun),
        executed: false,
        actMs: Date.now() - t0,
      };
    }

    const payload = buildWinBridgeActionPayload(action);
    if (!payload) {
      return {
        ok: true,
        dryRun: Boolean(dryRun),
        executed: false,
        command: null,
        args: [],
        action,
        actMs: Date.now() - t0,
      };
    }

    if (payload.type === 'path_segmented_drag') {
      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          executed: false,
          command: 'win_http',
          args: payload.segments,
          plannedArgs: payload.segments,
          method: 'win_http_path_segmented_drag_dry_run',
          degraded: true,
          degradeReason: 'win_bridge_no_native_path_using_segmented_drag',
          segmentCount: payload.segments.length,
          sampledPointCount: payload.sampledPoints.length,
          action,
          actMs: Date.now() - t0,
        };
      }
      const results = [];
      try {
        for (const seg of payload.segments) {
          signal?.throwIfAborted();
          const segRes = await requestJson('POST', '/action', { body: seg, signal });
          if (segRes.ok !== true) throw new Error('Segment was not acknowledged');
          results.push(segRes);
        }
      } catch (cause) {
        // An interrupted stroke may already have changed the screen.
        if (!results.length) throw cause;
        throw Object.assign(new Error('Incomplete segmented drag', { cause }), { dispatched: true });
      }
      return {
        ok: true,
        dryRun: false,
        executed: true,
        command: 'win_http',
        args: payload.segments,
        method: 'win_http_path_segmented_drag',
        degraded: true,
        degradeReason: 'win_bridge_no_native_path_using_segmented_drag',
        segmentCount: payload.segments.length,
        sampledPointCount: payload.sampledPoints.length,
        result: { ok: true, segments: results },
        action,
        actMs: Date.now() - t0,
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        executed: false,
        command: 'win_http',
        args: [payload],
        plannedArgs: [payload],
        method: 'win_http_dry_run',
        action,
        actMs: Date.now() - t0,
      };
    }

    if (signal?.aborted) {
      throw (signal.reason || new Error('ABORTED'));
    }

    const res = await requestJson('POST', '/action', { body: payload, signal });
    if (res.ok !== true) throw new Error('Bridge did not acknowledge input');
    return {
      ok: true,
      dryRun: false,
      executed: true,
      command: 'win_http',
      args: [payload],
      method: res.method || 'win_http',
      result: res,
      action,
      actMs: Date.now() - t0,
    };
  }
  async function saveAnnotatedFrame(params = {}) {
    return annotateFrameWithFfmpeg({
      ...params,
      execFileImpl,
      tempDir: tempBaseDir,
      commandTimeoutMs: requestTimeoutMs,
      display: undefined,
    });
  }

  const driver = {
    display: displayLabel,
    probeCapabilities,
    getScreenGeometry,
    probeWindowState,
    findWindowGeometry,
    activateWindow,
    captureFrame,
    executeAction,
    saveAnnotatedFrame,
  };

  // Non-enumerable optional hook so Object.keys(driver) stays strictly identical to createX11Driver.
  let cachedRouter = null;
  Object.defineProperty(driver, 'locateTarget', {
    enumerable: false,
    configurable: true,
    writable: false,
    value(spec = {}) {
      if (!cachedRouter) {
        cachedRouter = createWin3TierRouter({
          winDriver: driver,
          winBridgeUrl: baseUrl,
          getWinBridgeToken: getToken,
          uiaBridgeUrl: options.uiaBridgeUrl,
          uiaBridgeToken: options.uiaBridgeToken,
          uiaBridgeTokenFile: options.uiaBridgeTokenFile,
          ocrLang: options.ocrLang,
          ocrBackend: options.ocrBackend,
          ppocrEnabled: options.ppocrEnabled,
          ppocrClient: options.ppocrClient,
          ppocrPython: options.ppocrPython,
          ppocrWorkerPath: options.ppocrWorkerPath,
          ppocrModelDir: options.ppocrModelDir,
          ppocrDetWidth: options.ppocrDetWidth,
          ppocrDetHeight: options.ppocrDetHeight,
          ppocrThreads: options.ppocrThreads,
          ppocrMaxBoxes: options.ppocrMaxBoxes,
          ppocrDetThr: options.ppocrDetThr,
          ppocrExpandRatio: options.ppocrExpandRatio,
          ppocrTimeoutMs: options.ppocrTimeoutMs,
          ppocrIdleTimeoutMs: options.ppocrIdleTimeoutMs,
          ppocrFallbackOnMiss: options.ppocrFallbackOnMiss,
          ppocrSpawnImpl: options.ppocrSpawnImpl,
          uiaTimeoutMs: options.uiaTimeoutMs,
          ocrTimeoutMs: options.ocrTimeoutMs,
          frameReuseTtlMs: options.frameReuseTtlMs,
          redactFragments: options.redactFragments,
          fetchImpl,
        });
      }
      return cachedRouter.locate(spec);
    },
  });

  Object.defineProperty(driver, 'disposeLocalOcr', {
    enumerable: false,
    configurable: true,
    writable: false,
    value() {
      return cachedRouter ? cachedRouter.dispose() : Promise.resolve();
    },
  });

  return driver;
}
