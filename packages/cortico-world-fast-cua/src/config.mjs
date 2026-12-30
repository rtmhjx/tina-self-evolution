import { normalize } from 'node:path';

export const ID = 'fast-cua';
export const LABEL = '轻量视觉小脑';

export const DEFAULT_DRIVER = 'x11';
export const SUPPORTED_DRIVERS = Object.freeze(['x11', 'win_http']);
export const DEFAULT_WIN_BRIDGE_URL = 'http://127.0.0.1:18795';
export const DEFAULT_WIN_DISPLAY = 'win-http';
export const DEFAULT_DISPLAY = /^:[0-9]+([.][0-9]+)?$/.test(process.env.DISPLAY) ? process.env.DISPLAY : ':0';
export const DEFAULT_WINDOW_TITLE = 'QQ';
export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1/chat/completions';
export const DEFAULT_MODEL = 'deepseek-chat';
export const DEFAULT_API_KEY_ENV = 'FAST_CUA_API_KEY';
// A positive user budget terminates the loop. Zero leaves the decision to the model or host.
export const DEFAULT_MAX_STEPS = 0;
export const DEFAULT_QQ_STICKER_MAX_STEPS = 0;
export const DEFAULT_STEP_TIMEOUT_MS = 12000;
export const DEFAULT_MAX_TOKENS = 48;
export const DEFAULT_MAX_FRAME_WIDTH = 1024;
export const DEFAULT_ROI_MAX_HEIGHT = 640;
export const DEFAULT_AUTO_ROI_ZOOM = false;
export const DEFAULT_AUTO_ROI_WIDTH = 640;
export const DEFAULT_AUTO_ROI_HEIGHT = 360;
export const DEFAULT_AUTO_ROI_REPEAT_DISTANCE_PX = 24;
export const DEFAULT_JPEG_QUALITY = 75;
export const DEFAULT_MIN_WINDOW_WIDTH = 120;
export const DEFAULT_MIN_WINDOW_HEIGHT = 120;
export const DEFAULT_AUTO_ACTIVATE_WINDOW = true;
export const DEFAULT_DEBUG_DIR = '';
export const DEFAULT_SAVE_DEBUG_FRAMES = false;
export const DEFAULT_ASYNC_DEBUG_FRAMES = true;
export const DEFAULT_CLAMP_SCROLL = true;
export const DEFAULT_GRID_OVERLAY = false;
export const DEFAULT_GRID_STEP_PX = 100;
export const DEFAULT_MARK_LAST_ACTION = false;
export const DEFAULT_REPEAT_CLICK_LIMIT = 3;
export const DEFAULT_REPEAT_COORD_TOLERANCE_PX = 12;
export const DEFAULT_OSCILLATION_WINDOW = 6;
export const SUPPORTED_RESAMPLES = Object.freeze(['lanczos', 'bilinear']);
export const DEFAULT_RESAMPLE = 'lanczos';
export const SUPPORTED_OCR_BACKENDS = Object.freeze(['winrt', 'auto', 'ppocr_cpu']);
export const DEFAULT_OCR_BACKEND = 'winrt';
export const DEFAULT_PPOCR_ENABLED = false;
export const DEFAULT_PPOCR_PYTHON = 'python3';
export const DEFAULT_PPOCR_MODEL_DIR = 'models/ppocr';
export const DEFAULT_PPOCR_DET_WIDTH = 960;
export const DEFAULT_PPOCR_DET_HEIGHT = 544;
export const DEFAULT_PPOCR_THREADS = 4;
export const DEFAULT_PPOCR_MAX_BOXES = 150;
export const DEFAULT_PPOCR_DET_THR = 0.32;
export const DEFAULT_PPOCR_EXPAND_RATIO = 0.39;
export const DEFAULT_PPOCR_TIMEOUT_MS = 10000;
export const DEFAULT_PPOCR_IDLE_TIMEOUT_MS = 120000;
export const DEFAULT_FRAME_REUSE_TTL_MS = 2500;
const INT_TOKEN_RE = /^[+-]?\d+$/;
const MAX_CROP_COORD = 16384;

export function parseCropRect(crop) {
  if (crop === undefined || crop === null || crop === '') return null;
  let parts;
  if (Array.isArray(crop)) {
    if (crop.length !== 4) {
      throw new Error(`INVALID_CROP: expected [x1,y1,x2,y2] with 4 integers; got length ${crop.length}`);
    }
    parts = crop;
  } else if (typeof crop === 'string') {
    const trimmed = crop.trim();
    if (!trimmed) return null;
    parts = trimmed.split(',').map(p => p.trim());
    if (parts.length !== 4) {
      throw new Error(`INVALID_CROP: expected "x1,y1,x2,y2"; got ${crop}`);
    }
  } else {
    throw new Error(`INVALID_CROP: expected array or "x1,y1,x2,y2" string; got ${typeof crop}`);
  }

  const coords = parts.map((raw) => {
    if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '') {
      throw new Error(`INVALID_CROP: crop coordinates must be integers; got ${String(raw)}`);
    }
    if (typeof raw === 'string') {
      if (!INT_TOKEN_RE.test(raw)) {
        throw new Error(`INVALID_CROP: crop coordinates must be integers; got ${raw}`);
      }
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || Math.abs(n) > MAX_CROP_COORD) {
        throw new Error(`INVALID_CROP: crop coordinate ${raw} out of bounds [-${MAX_CROP_COORD}..${MAX_CROP_COORD}]`);
      }
      return n;
    }
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || Math.abs(raw) > MAX_CROP_COORD) {
      throw new Error(`INVALID_CROP: crop coordinates must be integers within [-${MAX_CROP_COORD}..${MAX_CROP_COORD}]; got ${raw}`);
    }
    return raw;
  });

  const [x1, y1, x2, y2] = coords;
  if (x2 <= x1 || y2 <= y1) {
    throw new Error(`INVALID_CROP: empty or inverted crop rect (${x1},${y1},${x2},${y2})`);
  }
  return {
    x1,
    y1,
    x2,
    y2,
    width: x2 - x1,
    height: y2 - y1,
    param: `${x1},${y1},${x2},${y2}`,
  };
}

export function clampCropRect(rect, maxWidth, maxHeight) {
  if (!rect) return null;
  const x1 = Math.max(0, Math.min(maxWidth, Math.round(rect.x1)));
  const y1 = Math.max(0, Math.min(maxHeight, Math.round(rect.y1)));
  const x2 = Math.max(0, Math.min(maxWidth, Math.round(rect.x2)));
  const y2 = Math.max(0, Math.min(maxHeight, Math.round(rect.y2)));
  if (x2 <= x1 || y2 <= y1) return null;
  return { x1, y1, x2, y2, width: x2 - x1, height: y2 - y1 };
}

export function validateResample(resample) {
  if (resample === undefined || resample === null || String(resample).trim() === '') {
    return DEFAULT_RESAMPLE;
  }
  const value = String(resample).trim().toLowerCase();
  if (!SUPPORTED_RESAMPLES.includes(value)) {
    throw new Error(`INVALID_RESAMPLE: expected one of ${SUPPORTED_RESAMPLES.join('|')}; got ${resample}`);
  }
  return value;
}

function clampMinWindowDim(value, fallback = DEFAULT_MIN_WINDOW_WIDTH) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1920, Math.max(32, Math.round(n)));
}

export function defaults() {
  return {
    enabled: false,
    driver: DEFAULT_DRIVER,
    winBridgeUrl: DEFAULT_WIN_BRIDGE_URL,
    winBridgeToken: '',
    winBridgeTokenFile: '',
    uiaBridgeUrl: '',
    uiaBridgeToken: '',
    uiaBridgeTokenFile: '',
    display: DEFAULT_DISPLAY,
    windowTitle: DEFAULT_WINDOW_TITLE,
    baseUrl: DEFAULT_BASE_URL,
    model: DEFAULT_MODEL,
    apiKeyEnv: DEFAULT_API_KEY_ENV,
    envFilePath: '',
    maxSteps: DEFAULT_MAX_STEPS,
    qqStickerMaxSteps: DEFAULT_QQ_STICKER_MAX_STEPS,
    stepTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    maxTokens: DEFAULT_MAX_TOKENS,
    temperature: 0,
    maxFrameWidth: DEFAULT_MAX_FRAME_WIDTH,
    jpegQuality: DEFAULT_JPEG_QUALITY,
    minWindowWidth: DEFAULT_MIN_WINDOW_WIDTH,
    minWindowHeight: DEFAULT_MIN_WINDOW_HEIGHT,
    autoActivateWindow: DEFAULT_AUTO_ACTIVATE_WINDOW,
    dryRunDefault: false,
    debugDir: DEFAULT_DEBUG_DIR,
    saveDebugFramesDefault: DEFAULT_SAVE_DEBUG_FRAMES,
    asyncDebugFrames: DEFAULT_ASYNC_DEBUG_FRAMES,
    clampScroll: DEFAULT_CLAMP_SCROLL,
    gridOverlayDefault: DEFAULT_GRID_OVERLAY,
    gridStepPx: DEFAULT_GRID_STEP_PX,
    markLastActionDefault: DEFAULT_MARK_LAST_ACTION,
    roiMaxHeight: DEFAULT_ROI_MAX_HEIGHT,
    autoRoiZoomDefault: DEFAULT_AUTO_ROI_ZOOM,
    ppocrEnabled: DEFAULT_PPOCR_ENABLED,
    ocrBackend: DEFAULT_OCR_BACKEND,
    ppocrPython: DEFAULT_PPOCR_PYTHON,
    ppocrModelDir: DEFAULT_PPOCR_MODEL_DIR,
    ppocrDetWidth: DEFAULT_PPOCR_DET_WIDTH,
    ppocrDetHeight: DEFAULT_PPOCR_DET_HEIGHT,
    ppocrThreads: DEFAULT_PPOCR_THREADS,
    ppocrMaxBoxes: DEFAULT_PPOCR_MAX_BOXES,
    ppocrDetThr: DEFAULT_PPOCR_DET_THR,
    ppocrTimeoutMs: DEFAULT_PPOCR_TIMEOUT_MS,
    ppocrIdleTimeoutMs: DEFAULT_PPOCR_IDLE_TIMEOUT_MS,
    frameReuseTtlMs: DEFAULT_FRAME_REUSE_TTL_MS,
  };
}

export function normalizeChatCompletionsUrl(rawUrl) {
  const trimmed = String(rawUrl || DEFAULT_BASE_URL).trim();
  if (!trimmed) return DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`INVALID_BASE_URL: expected valid http(s) URL; got ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`INVALID_BASE_URL_PROTOCOL: only http/https supported; got ${parsed.protocol}`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/chat/completions')) {
    parsed.pathname = cleanPath;
  } else if (cleanPath.endsWith('/v1')) {
    parsed.pathname = `${cleanPath}/chat/completions`;
  } else if (!cleanPath || cleanPath === '') {
    parsed.pathname = '/v1/chat/completions';
  } else {
    parsed.pathname = `${cleanPath}/chat/completions`;
  }
  return parsed.toString();
}

export function clampMaxSteps(value, fallback = DEFAULT_MAX_STEPS) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

export function validateDisplay(display) {
  const d = String(display || DEFAULT_DISPLAY).trim();
  if (!/^:\d+(?:\.\d+)?$/.test(d)) {
    throw new Error(`INVALID_DISPLAY: expected X11 display like :21 or :21.0; got ${d}`);
  }
  return d;
}

export function validateDriver(driver) {
  const value = String(driver ?? DEFAULT_DRIVER).trim().toLowerCase() || DEFAULT_DRIVER;
  if (!SUPPORTED_DRIVERS.includes(value)) {
    throw new Error(`INVALID_DRIVER: expected one of ${SUPPORTED_DRIVERS.join('|')}; got ${value}`);
  }
  return value;
}

export function normalizeWinBridgeUrl(rawUrl) {
  const trimmed = String(rawUrl ?? DEFAULT_WIN_BRIDGE_URL).trim() || DEFAULT_WIN_BRIDGE_URL;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`INVALID_WIN_BRIDGE_URL: expected valid http(s) URL; got ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`INVALID_WIN_BRIDGE_URL_PROTOCOL: only http/https supported; got ${parsed.protocol}`);
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

export function validateTokenFilePath(tokenFile) {
  if (tokenFile === undefined || tokenFile === null || tokenFile === '') {
    return '';
  }
  if (typeof tokenFile !== 'string') {
    throw new Error(`INVALID_WIN_BRIDGE_TOKEN_FILE: expected string path; got ${typeof tokenFile}`);
  }
  if (tokenFile.includes('\0')) {
    throw new Error('INVALID_WIN_BRIDGE_TOKEN_FILE: path must not contain null bytes');
  }
  const trimmed = tokenFile.trim();
  if (!trimmed) return '';
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw new Error(`INVALID_WIN_BRIDGE_TOKEN_FILE: path must not contain ".." traversal segments; got ${trimmed}`);
  }
  return normalize(trimmed);
}

export function validateOcrBackend(backend) {
  if (backend === undefined || backend === null || String(backend).trim() === '') {
    return DEFAULT_OCR_BACKEND;
  }
  const value = String(backend).trim().toLowerCase();
  if (!SUPPORTED_OCR_BACKENDS.includes(value)) {
    throw new Error(`INVALID_OCR_BACKEND: expected one of ${SUPPORTED_OCR_BACKENDS.join('|')}; got ${backend}`);
  }
  return value;
}

export function validateSafePath(value, errorCode = 'INVALID_PATH') {
  if (value === undefined || value === null || value === '') {
    return '';
  }
  if (typeof value !== 'string') {
    throw new Error(`${errorCode}: expected string path; got ${typeof value}`);
  }
  if (value.includes('\0')) {
    throw new Error(`${errorCode}: path must not contain null bytes`);
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw new Error(`${errorCode}: path must not contain ".." traversal segments; got ${trimmed}`);
  }
  return normalize(trimmed);
}

export function validateDebugDir(debugDir) {
  if (debugDir === undefined || debugDir === null || debugDir === '') {
    return '';
  }
  if (typeof debugDir !== 'string') {
    throw new Error(`INVALID_DEBUG_DIR: expected string path; got ${typeof debugDir}`);
  }
  if (debugDir.includes('\0')) {
    throw new Error('INVALID_DEBUG_DIR: path must not contain null bytes');
  }
  const trimmed = debugDir.trim();
  if (!trimmed) return '';
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new Error(`INVALID_DEBUG_DIR: path must not contain ".." traversal segments; got ${trimmed}`);
  }
  return normalize(trimmed);
}

export function resolveSettings(ctx = {}) {
  const raw = { ...defaults(), ...(ctx?.cfg ?? {}) };
  if (typeof raw.dryRunDefault !== 'boolean') throw new Error('INVALID_DRY_RUN_DEFAULT: expected boolean');
  const driver = validateDriver(raw.driver);
  const winBridgeUrl = normalizeWinBridgeUrl(raw.winBridgeUrl);
  const winBridgeToken = typeof raw.winBridgeToken === 'string' ? raw.winBridgeToken.trim() : '';
  const winBridgeTokenFile = validateTokenFilePath(raw.winBridgeTokenFile);
  const uiaBridgeUrl = typeof raw.uiaBridgeUrl === 'string' && raw.uiaBridgeUrl.trim()
    ? normalizeWinBridgeUrl(raw.uiaBridgeUrl)
    : '';
  const uiaBridgeToken = typeof raw.uiaBridgeToken === 'string' ? raw.uiaBridgeToken.trim() : '';
  const uiaBridgeTokenFile = validateTokenFilePath(raw.uiaBridgeTokenFile);
  const explicitDisplay = ctx?.cfg?.display;
  const display = driver === 'win_http' && (explicitDisplay === undefined || explicitDisplay === null || String(explicitDisplay).trim() === '')
    ? DEFAULT_WIN_DISPLAY
    : validateDisplay(raw.display);
  const debugDir = validateDebugDir(raw.debugDir);
  const baseUrl = normalizeChatCompletionsUrl(raw.baseUrl);
  const model = String(raw.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const apiKeyEnv = String(raw.apiKeyEnv || DEFAULT_API_KEY_ENV).trim() || DEFAULT_API_KEY_ENV;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new Error(`INVALID_API_KEY_ENV: invalid env var name ${apiKeyEnv}`);
  }

  const maxSteps = clampMaxSteps(raw.maxSteps, DEFAULT_MAX_STEPS);
  const qqStickerMaxSteps = clampMaxSteps(raw.qqStickerMaxSteps, DEFAULT_QQ_STICKER_MAX_STEPS);
  const stepTimeoutMs = Math.min(60000, Math.max(500, Math.round(Number(raw.stepTimeoutMs) || DEFAULT_STEP_TIMEOUT_MS)));
  const maxTokens = Math.min(256, Math.max(8, Math.round(Number(raw.maxTokens) || DEFAULT_MAX_TOKENS)));
  const temperature = Number.isFinite(Number(raw.temperature))
    ? Math.min(1, Math.max(0, Number(raw.temperature)))
    : 0;
  const maxFrameWidth = Math.min(1920, Math.max(256, Math.round(Number(raw.maxFrameWidth) || DEFAULT_MAX_FRAME_WIDTH)));
  const jpegQuality = Math.min(100, Math.max(20, Math.round(Number(raw.jpegQuality) || DEFAULT_JPEG_QUALITY)));
  const minWindowWidth = clampMinWindowDim(raw.minWindowWidth, DEFAULT_MIN_WINDOW_WIDTH);
  const minWindowHeight = clampMinWindowDim(raw.minWindowHeight, DEFAULT_MIN_WINDOW_HEIGHT);
  const autoActivateWindow = raw.autoActivateWindow !== false;
  const saveDebugFramesDefault = raw.saveDebugFramesDefault === true;
  const asyncDebugFrames = raw.asyncDebugFrames !== false;
  const clampScroll = raw.clampScroll !== false;
  const gridOverlayDefault = raw.gridOverlayDefault === true;
  const gridStepPx = Math.min(400, Math.max(40, Math.round(Number(raw.gridStepPx) || DEFAULT_GRID_STEP_PX)));
  const markLastActionDefault = raw.markLastActionDefault === true;
  const roiMaxHeight = Math.min(1920, Math.max(256, Math.round(Number(raw.roiMaxHeight) || DEFAULT_ROI_MAX_HEIGHT)));
  const autoRoiZoomDefault = raw.autoRoiZoomDefault === true;
  const ppocrEnabled = raw.ppocrEnabled === true;
  const hasExplicitOcrBackend = ctx?.cfg?.ocrBackend !== undefined
    && ctx?.cfg?.ocrBackend !== null
    && String(ctx.cfg.ocrBackend).trim() !== '';
  const ocrBackend = hasExplicitOcrBackend
    ? validateOcrBackend(raw.ocrBackend)
    : (ppocrEnabled ? 'auto' : DEFAULT_OCR_BACKEND);
  const ppocrPython = validateSafePath(raw.ppocrPython, 'INVALID_PPOCR_PYTHON') || DEFAULT_PPOCR_PYTHON;
  const ppocrModelDir = validateSafePath(raw.ppocrModelDir, 'INVALID_PPOCR_MODEL_DIR') || DEFAULT_PPOCR_MODEL_DIR;
  const ppocrDetWidth = Math.min(2048, Math.max(64, Math.round(Number(raw.ppocrDetWidth) || DEFAULT_PPOCR_DET_WIDTH)));
  const ppocrDetHeight = Math.min(2048, Math.max(64, Math.round(Number(raw.ppocrDetHeight) || DEFAULT_PPOCR_DET_HEIGHT)));
  const ppocrThreads = Math.min(16, Math.max(1, Math.round(Number(raw.ppocrThreads) || DEFAULT_PPOCR_THREADS)));
  const ppocrMaxBoxes = Math.min(500, Math.max(1, Math.round(Number(raw.ppocrMaxBoxes) || DEFAULT_PPOCR_MAX_BOXES)));
  const ppocrDetThrRaw = Number(raw.ppocrDetThr);
  const ppocrDetThr = Number.isFinite(ppocrDetThrRaw)
    ? Math.min(0.99, Math.max(0.01, ppocrDetThrRaw))
    : DEFAULT_PPOCR_DET_THR;
  const ppocrTimeoutMs = Math.min(60000, Math.max(500, Math.round(Number(raw.ppocrTimeoutMs) || DEFAULT_PPOCR_TIMEOUT_MS)));
  const ppocrIdleTimeoutMs = raw.ppocrIdleTimeoutMs === 0
    ? 0
    : Math.min(600000, Math.max(1000, Math.round(Number(raw.ppocrIdleTimeoutMs) || DEFAULT_PPOCR_IDLE_TIMEOUT_MS)));
  const rawFrameReuseTtl = raw.frameReuseTtlMs;
  const parsedFrameReuseTtl = rawFrameReuseTtl === undefined || rawFrameReuseTtl === null || rawFrameReuseTtl === ''
    ? NaN
    : Number(rawFrameReuseTtl);
  const frameReuseTtlMs = Number.isFinite(parsedFrameReuseTtl)
    ? (parsedFrameReuseTtl <= 0 ? 0 : Math.min(60000, Math.round(parsedFrameReuseTtl)))
    : DEFAULT_FRAME_REUSE_TTL_MS;

  const explicitWindowTitle = ctx?.cfg?.windowTitle;
  const windowTitle = driver === 'win_http' && (explicitWindowTitle === undefined || explicitWindowTitle === null || String(explicitWindowTitle).trim() === '')
    ? '*'
    : (String(raw.windowTitle || DEFAULT_WINDOW_TITLE).trim() || DEFAULT_WINDOW_TITLE);

  return {
    enabled: raw.enabled !== false,
    driver,
    winBridgeUrl,
    winBridgeToken,
    winBridgeTokenFile,
    uiaBridgeUrl,
    uiaBridgeToken,
    uiaBridgeTokenFile,
    display,
    windowTitle,
    baseUrl,
    model,
    apiKeyEnv,
    envFilePath: typeof raw.envFilePath === 'string' ? raw.envFilePath.trim() : '',
    maxSteps,
    qqStickerMaxSteps,
    stepTimeoutMs,
    maxTokens,
    temperature,
    maxFrameWidth,
    jpegQuality,
    minWindowWidth,
    minWindowHeight,
    autoActivateWindow,
    dryRunDefault: raw.dryRunDefault === true,
    debugDir,
    saveDebugFramesDefault,
    asyncDebugFrames,
    clampScroll,
    gridOverlayDefault,
    gridStepPx,
    markLastActionDefault,
    roiMaxHeight,
    autoRoiZoomDefault,
    ppocrEnabled,
    ocrBackend,
    ppocrPython,
    ppocrModelDir,
    ppocrDetWidth,
    ppocrDetHeight,
    ppocrThreads,
    ppocrMaxBoxes,
    ppocrDetThr,
    ppocrTimeoutMs,
    ppocrIdleTimeoutMs,
    frameReuseTtlMs,
  };
}
