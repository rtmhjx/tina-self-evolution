import { readFileSync } from 'node:fs';
import { redactSecrets } from './cerebellum.mjs';
import {
  DEFAULT_FRAME_REUSE_TTL_MS,
  DEFAULT_OCR_BACKEND,
  DEFAULT_PPOCR_DET_HEIGHT,
  DEFAULT_PPOCR_DET_THR,
  DEFAULT_PPOCR_DET_WIDTH,
  DEFAULT_PPOCR_EXPAND_RATIO,
  DEFAULT_PPOCR_IDLE_TIMEOUT_MS,
  DEFAULT_PPOCR_MAX_BOXES,
  DEFAULT_PPOCR_MODEL_DIR,
  DEFAULT_PPOCR_PYTHON,
  DEFAULT_PPOCR_THREADS,
  DEFAULT_PPOCR_TIMEOUT_MS,
  DEFAULT_WIN_BRIDGE_URL,
  normalizeWinBridgeUrl,
  validateOcrBackend,
  validateTokenFilePath,
} from './config.mjs';
import {
  canReuseOcrFrame,
  isNonUiaWindowKind,
  normalizeFrameReuseTtlMs,
  normalizeHwndHex,
  normalizeRoiBounds,
} from './fast_target.mjs';
import { createPpocrWorkerClient, PPOCR_BACKEND_NAME } from './ocr_locate.mjs';

export { DEFAULT_FRAME_REUSE_TTL_MS };
export const DEFAULT_OCR_LANG = 'zh-Hans-CN';
export const DEFAULT_UIA_TIMEOUT_MS = 4000;
export const DEFAULT_OCR_TIMEOUT_MS = 10000;
export const DEFAULT_OCR_MIN_FUZZY_SCORE = 0.75;

const SENSITIVE_FRAGMENT_KEYS = (
  'key|api_key|apikey|token|access_token|auth_token|refresh_token|id_token|'
  + 'secret|client_secret|password|passwd|pwd|auth|sig|signature|session|'
  + 'session_id|sid|credential|bearer'
);
const FRAGMENT_RE = /#([^\s"'<>#]+)/g;
const FRAGMENT_PARAM_RE = new RegExp(
  `(^|[&?;])(${SENSITIVE_FRAGMENT_KEYS})=([^&;#\\s"'<>]+)`,
  'gi',
);

function roundMs(val) {
  return Math.max(0, Math.round(Number(val) * 100) / 100);
}

function round4(val) {
  return Math.round(Number(val) * 10000) / 10000;
}

export function redactUrlFragments(input) {
  const text = typeof input === 'string' ? input : String(input ?? '');
  if (!text.includes('#')) return text;
  return text.replace(FRAGMENT_RE, (_full, frag) => {
    const clean = frag.replace(FRAGMENT_PARAM_RE, '$1$2=<REDACTED>');
    return `#${clean}`;
  });
}

export function redactSensitiveDeep(value, enabled = true, seen = new WeakSet()) {
  if (!enabled || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactUrlFragments(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => redactSensitiveDeep(item, true, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactSensitiveDeep(v, true, seen);
  }
  return out;
}

export function resolveUiaBridgeToken({ uiaBridgeToken = '', uiaBridgeTokenFile = '' } = {}) {
  if (typeof uiaBridgeToken === 'string' && uiaBridgeToken.trim()) {
    return uiaBridgeToken.trim();
  }
  const validatedPath = validateTokenFilePath(uiaBridgeTokenFile);
  if (validatedPath) {
    try {
      return readFileSync(validatedPath, 'utf8').trim();
    } catch {
      return '';
    }
  }
  return '';
}

function resolveBridgeToken(explicitToken, tokenFilePath) {
  if (typeof explicitToken === 'string' && explicitToken.trim()) {
    return explicitToken.trim();
  }
  const validatedPath = validateTokenFilePath(tokenFilePath);
  if (validatedPath) {
    try {
      return readFileSync(validatedPath, 'utf8').trim();
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Normalize OCR text for WinRT zh-Hans-CN matching:
 * - NFKC converts fullwidth punctuation/digits/letters (e.g. "：" -> ":", "，" -> ",")
 * - strips all whitespace (WinRT inserts spaces between Chinese characters)
 * - lowercases Latin letters
 */
export function normalizeOcrText(text) {
  if (text === null || text === undefined) return '';
  return String(text).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = Math.min(del, ins, sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function computeFuzzySimilarity(normLine, normTarget) {
  if (!normLine || !normTarget) return 0;
  const fullMax = Math.max(normLine.length, normTarget.length);
  let best = 1 - levenshteinDistance(normLine, normTarget) / fullMax;

  if (normLine.length > normTarget.length && normLine.length <= 200 && normTarget.length <= 64) {
    const minWin = Math.max(1, normTarget.length - 1);
    const maxWin = Math.min(normLine.length, normTarget.length + 1);
    for (let win = minWin; win <= maxWin; win += 1) {
      const denom = Math.max(win, normTarget.length);
      for (let start = 0; start + win <= normLine.length; start += 1) {
        const slice = normLine.slice(start, start + win);
        const sim = 1 - levenshteinDistance(slice, normTarget) / denom;
        if (sim > best) best = sim;
        if (best >= 0.999) return best;
      }
    }
  }
  return best;
}

function normalizeBbox(rawBbox) {
  if (Array.isArray(rawBbox) && rawBbox.length === 4) {
    const nums = rawBbox.map(Number);
    if (nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      return [Math.round(nums[0]), Math.round(nums[1]), Math.round(nums[2]), Math.round(nums[3])];
    }
    return null;
  }
  if (rawBbox && typeof rawBbox === 'object') {
    const x = Number(rawBbox.x);
    const y = Number(rawBbox.y);
    const w = Number(rawBbox.w ?? rawBbox.width);
    const h = Number(rawBbox.h ?? rawBbox.height);
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) {
      return [Math.round(x), Math.round(y), Math.round(w), Math.round(h)];
    }
  }
  return null;
}

function normalizeRect(rawRect) {
  if (rawRect && typeof rawRect === 'object' && !Array.isArray(rawRect)) {
    const x = Number(rawRect.x);
    const y = Number(rawRect.y);
    const w = Number(rawRect.w ?? rawRect.width);
    const h = Number(rawRect.h ?? rawRect.height);
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) {
      return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
    }
  } else if (Array.isArray(rawRect) && rawRect.length === 4) {
    const nums = rawRect.map(Number);
    if (nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      return {
        x: Math.round(nums[0]),
        y: Math.round(nums[1]),
        w: Math.round(nums[2]),
        h: Math.round(nums[3]),
      };
    }
  }
  return null;
}

function normalizeRoiForOcr(roi) {
  if (roi === null || roi === undefined || roi === '') return null;
  if (typeof roi === 'string') {
    const trimmed = roi.trim();
    return trimmed || null;
  }
  if (Array.isArray(roi) && roi.length === 4) {
    const nums = roi.map(Number);
    if (nums.every(Number.isFinite) && nums[2] > nums[0] && nums[3] > nums[1]) {
      return nums.map(Math.round);
    }
    return null;
  }
  if (typeof roi === 'object') {
    const x1 = Number(roi.x1);
    const y1 = Number(roi.y1);
    const x2 = Number(roi.x2);
    const y2 = Number(roi.y2);
    if ([x1, y1, x2, y2].every(Number.isFinite) && x2 > x1 && y2 > y1) {
      return [Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2)];
    }
    const x = Number(roi.x);
    const y = Number(roi.y);
    const w = Number(roi.width ?? roi.w);
    const h = Number(roi.height ?? roi.h);
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) {
      return [Math.round(x), Math.round(y), Math.round(x + w), Math.round(y + h)];
    }
  }
  return null;
}

export function matchOcrLine(
  lines,
  targetText,
  {
    exact = false,
    fuzzy = true,
    minFuzzyScore = DEFAULT_OCR_MIN_FUZZY_SCORE,
    cropX = 0,
    cropY = 0,
    redactFragments = true,
  } = {},
) {
  const normTarget = normalizeOcrText(targetText);
  if (!normTarget || !Array.isArray(lines) || lines.length === 0) {
    return null;
  }

  const shiftX = Number.isFinite(Number(cropX)) ? Math.round(Number(cropX)) : 0;
  const shiftY = Number.isFinite(Number(cropY)) ? Math.round(Number(cropY)) : 0;
  const threshold = Number.isFinite(Number(minFuzzyScore)) ? Number(minFuzzyScore) : DEFAULT_OCR_MIN_FUZZY_SCORE;

  const rankMap = { exact: 3, substring: 2, fuzzy: 1 };
  let best = null;

  for (const rawLine of lines) {
    if (!rawLine || typeof rawLine !== 'object') continue;
    const localBbox = normalizeBbox(rawLine.bbox);
    if (!localBbox) continue;
    const normLine = normalizeOcrText(rawLine.text);
    if (!normLine) continue;

    let matchType = null;
    let score = 0;

    if (normLine === normTarget) {
      matchType = 'exact';
      score = 1;
    } else if (!exact && normLine.includes(normTarget)) {
      matchType = 'substring';
      score = round4(0.85 + 0.14 * (normTarget.length / normLine.length));
    } else if (!exact && fuzzy !== false && normTarget.length >= 2) {
      const sim = computeFuzzySimilarity(normLine, normTarget);
      if (sim >= threshold) {
        matchType = 'fuzzy';
        score = round4(sim);
      }
    }

    if (!matchType) continue;

    const candidate = { rawLine, localBbox, normLine, matchType, score };
    if (!best) {
      best = candidate;
      continue;
    }
    const rCand = rankMap[candidate.matchType];
    const rBest = rankMap[best.matchType];
    if (
      rCand > rBest
      || (rCand === rBest && candidate.score > best.score)
      || (rCand === rBest && candidate.score === best.score && candidate.normLine.length < best.normLine.length)
    ) {
      best = candidate;
    }
  }

  if (!best) return null;

  const screenBbox = [
    best.localBbox[0] + shiftX,
    best.localBbox[1] + shiftY,
    best.localBbox[2],
    best.localBbox[3],
  ];
  const center = [
    screenBbox[0] + Math.floor(screenBbox[2] / 2),
    screenBbox[1] + Math.floor(screenBbox[3] / 2),
  ];
  const safeLine = redactSensitiveDeep(best.rawLine, redactFragments);

  return {
    line: safeLine,
    bbox: screenBbox,
    ...(shiftX !== 0 || shiftY !== 0
      ? { local_bbox: best.localBbox, crop_x: shiftX, crop_y: shiftY }
      : {}),
    center,
    match_type: best.matchType,
    score: best.score,
  };
}

function checkUiaEligibility({ hwnd, windowTitle, fullScreen, windowKind, appType, skipUia }) {
  if (skipUia === true) {
    return { eligible: false, reason: 'uia_skipped_by_option' };
  }
  if (isNonUiaWindowKind(windowKind ?? appType)) {
    return { eligible: false, reason: 'uia_skipped_non_standard_window' };
  }
  const titleNorm = String(windowTitle ?? '').trim().toLowerCase();
  const isFullScreenTarget = fullScreen === true || (!hwnd && (!titleNorm || titleNorm === '*' || titleNorm === 'desktop'));
  if (isFullScreenTarget) {
    return { eligible: false, reason: 'uia_skipped_fullscreen_target' };
  }
  return { eligible: true, reason: null };
}

async function postJsonWithTimeout(fetchImpl, url, { token, body, timeoutMs, signal, timeoutTag }) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(timeoutTag));
  }, timeoutMs);
  const onExternalAbort = () => controller.abort(signal.reason || new Error('ABORTED'));
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (timedOut) {
      const timeoutErr = new Error(timeoutTag);
      timeoutErr.isTimeout = true;
      throw timeoutErr;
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
    return { ok: resp.ok, status: resp.status, data, rawText };
  } catch (err) {
    const msg = String(err?.message || err || '');
    const isTimeout = timedOut
      || err?.name === 'TimeoutError'
      || msg.includes(timeoutTag)
      || (err?.name === 'AbortError' && !signal?.aborted);
    if (isTimeout) {
      const timeoutErr = new Error(timeoutTag);
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

export function createWin3TierRouter(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const winDriver = options.winDriver || null;
  const rawWinUrl = options.winBridgeUrl !== undefined ? options.winBridgeUrl : DEFAULT_WIN_BRIDGE_URL;
  const winBridgeUrl = rawWinUrl ? normalizeWinBridgeUrl(rawWinUrl) : '';
  const rawUiaUrl = typeof options.uiaBridgeUrl === 'string' ? options.uiaBridgeUrl.trim() : '';
  const uiaBridgeUrl = rawUiaUrl ? normalizeWinBridgeUrl(rawUiaUrl) : '';

  const explicitWinToken = typeof options.winBridgeToken === 'string' ? options.winBridgeToken.trim() : '';
  const winTokenFile = validateTokenFilePath(options.winBridgeTokenFile);
  const getWinToken = typeof options.getWinBridgeToken === 'function'
    ? options.getWinBridgeToken
    : () => resolveBridgeToken(explicitWinToken, winTokenFile);

  const explicitUiaToken = typeof options.uiaBridgeToken === 'string' ? options.uiaBridgeToken.trim() : '';
  const uiaTokenFile = validateTokenFilePath(options.uiaBridgeTokenFile);
  const getUiaToken = typeof options.getUiaBridgeToken === 'function'
    ? options.getUiaBridgeToken
    : () => resolveUiaBridgeToken({ uiaBridgeToken: explicitUiaToken, uiaBridgeTokenFile: uiaTokenFile });

  const defaultOcrLang = (typeof options.ocrLang === 'string' && options.ocrLang.trim())
    ? options.ocrLang.trim()
    : DEFAULT_OCR_LANG;
  const ppocrEnabled = options.ppocrEnabled === true;
  const defaultOcrBackend = (
    options.ocrBackend !== undefined
    && options.ocrBackend !== null
    && String(options.ocrBackend).trim() !== ''
  )
    ? validateOcrBackend(options.ocrBackend)
    : (ppocrEnabled ? 'auto' : DEFAULT_OCR_BACKEND);
  const ppocrFallbackOnMiss = options.ppocrFallbackOnMiss === true;
  const injectedPpocrClient = options.ppocrClient || null;
  let ownedPpocrClient = null;
  function getPpocrClient() {
    if (injectedPpocrClient) return injectedPpocrClient;
    if (!ownedPpocrClient) {
      ownedPpocrClient = createPpocrWorkerClient({
        pythonPath: options.ppocrPython ?? DEFAULT_PPOCR_PYTHON,
        workerScriptPath: options.ppocrWorkerPath,
        modelDir: options.ppocrModelDir ?? DEFAULT_PPOCR_MODEL_DIR,
        detWidth: options.ppocrDetWidth ?? DEFAULT_PPOCR_DET_WIDTH,
        detHeight: options.ppocrDetHeight ?? DEFAULT_PPOCR_DET_HEIGHT,
        threads: options.ppocrThreads ?? DEFAULT_PPOCR_THREADS,
        maxBoxes: options.ppocrMaxBoxes ?? DEFAULT_PPOCR_MAX_BOXES,
        detThr: options.ppocrDetThr ?? DEFAULT_PPOCR_DET_THR,
        expandRatio: options.ppocrExpandRatio ?? DEFAULT_PPOCR_EXPAND_RATIO,
        timeoutMs: options.ppocrTimeoutMs ?? DEFAULT_PPOCR_TIMEOUT_MS,
        idleTimeoutMs: options.ppocrIdleTimeoutMs ?? DEFAULT_PPOCR_IDLE_TIMEOUT_MS,
        spawnImpl: options.ppocrSpawnImpl,
      });
    }
    return ownedPpocrClient;
  }

  async function dispose() {
    if (ownedPpocrClient) {
      const client = ownedPpocrClient;
      ownedPpocrClient = null;
      await client.dispose();
    }
  }

  function resolveWindowGeom(spec, hwndRaw) {
    let windowGeom = spec.windowGeom || null;
    if (!windowGeom && hwndRaw) {
      if (/^0x[0-9a-fA-F]+$/i.test(hwndRaw)) {
        windowGeom = { hwnd: hwndRaw, id: hwndRaw, fullScreen: false };
      } else if (/^\d+$/.test(hwndRaw)) {
        const hexHwnd = `0x${BigInt(hwndRaw).toString(16)}`;
        windowGeom = { hwnd: hexHwnd, id: hexHwnd, fullScreen: false };
      }
    }
    return windowGeom;
  }

  const uiaTimeoutMs = Math.min(60000, Math.max(100, Math.round(Number(options.uiaTimeoutMs) || DEFAULT_UIA_TIMEOUT_MS)));
  const ocrTimeoutMs = Math.min(60000, Math.max(100, Math.round(Number(options.ocrTimeoutMs) || DEFAULT_OCR_TIMEOUT_MS)));
  const defaultFrameReuseTtlMs = normalizeFrameReuseTtlMs(options.frameReuseTtlMs, DEFAULT_FRAME_REUSE_TTL_MS);
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const redactFragments = options.redactFragments !== false;
  const fallbackToVision = options.fallbackToVision !== false;
  const captureFrameFn = typeof options.captureFrameFn === 'function'
    ? options.captureFrameFn
    : (winDriver && typeof winDriver.captureFrame === 'function' ? params => winDriver.captureFrame(params) : null);

  async function locate(spec = {}) {
    const tTotal0 = performance.now();
    const fallbackReasons = [];
    const timingsMs = {
      uia_ms: null,
      ocr_ms: null,
      vision_ms: null,
      total_ms: 0,
    };
    const effFrameReuseTtlMs = normalizeFrameReuseTtlMs(spec.frameReuseTtlMs, defaultFrameReuseTtlMs);
    let lastPpocrReusableFrame = null;

    const hwndRaw = spec.hwnd ? String(spec.hwnd).trim() : '';
    const windowTitle = String(spec.windowTitle ?? spec.window_title ?? '').trim();
    const query = spec.query !== undefined && spec.query !== null ? String(spec.query).trim() : '';
    const name = spec.name !== undefined && spec.name !== null ? String(spec.name).trim() : '';
    const text = spec.text !== undefined && spec.text !== null ? String(spec.text).trim() : '';
    const automationId = spec.automation_id ?? spec.automationId ?? '';
    const controlType = spec.control_type ?? spec.controlType ?? '';
    const controlTypes = spec.control_types ?? spec.controlTypes ?? null;
    const signal = spec.signal;

    // --- Tier 1: UIA zero-screenshot lookup ---
    const uiaEligibility = checkUiaEligibility({
      hwnd: hwndRaw,
      windowTitle,
      fullScreen: spec.fullScreen,
      windowKind: spec.windowKind,
      appType: spec.appType,
      skipUia: spec.skipUia,
    });

    if (!uiaBridgeUrl) {
      fallbackReasons.push('uia_not_configured');
    } else if (!uiaEligibility.eligible) {
      fallbackReasons.push(uiaEligibility.reason);
    } else {
      const uiaToken = getUiaToken();
      if (!uiaToken) {
        fallbackReasons.push('uia_token_missing');
      } else {
        const uiaBody = {};
        if (hwndRaw) uiaBody.hwnd = hwndRaw;
        else if (windowTitle) uiaBody.window_title = windowTitle;

        if (query) uiaBody.query = query;
        else if (text && !name) uiaBody.query = text;
        if (name) uiaBody.name = name;
        if (automationId) uiaBody.automation_id = String(automationId).trim();
        if (controlType) uiaBody.control_type = String(controlType).trim();
        if (Array.isArray(controlTypes) && controlTypes.length > 0) uiaBody.control_types = controlTypes;
        if (spec.exact !== undefined) uiaBody.exact = Boolean(spec.exact);
        if (spec.onlyEnabled !== undefined || spec.only_enabled !== undefined) {
          uiaBody.only_enabled = Boolean(spec.onlyEnabled ?? spec.only_enabled);
        }
        if (spec.maxNodes !== undefined || spec.max_nodes !== undefined) {
          uiaBody.max_nodes = spec.maxNodes ?? spec.max_nodes;
        }
        if (spec.maxDepth !== undefined || spec.max_depth !== undefined) {
          uiaBody.max_depth = spec.maxDepth ?? spec.max_depth;
        }
        if (spec.uiaTimeoutMs !== undefined || spec.timeout_ms !== undefined) {
          uiaBody.timeout_ms = spec.uiaTimeoutMs ?? spec.timeout_ms;
        }

        const hasCriteria = Boolean(
          uiaBody.query || uiaBody.name || uiaBody.automation_id || uiaBody.control_type || uiaBody.control_types,
        );
        if (!hasCriteria) {
          fallbackReasons.push('uia_no_criteria');
        } else {
          const effUiaTimeout = Math.min(
            60000,
            Math.max(100, Math.round(Number(spec.uiaTimeoutMs) || uiaTimeoutMs)),
          );
          const tUia0 = performance.now();
          try {
            const resp = await postJsonWithTimeout(fetchImpl, `${uiaBridgeUrl}/uia/find`, {
              token: uiaToken,
              body: uiaBody,
              timeoutMs: effUiaTimeout,
              signal,
              timeoutTag: 'UIA_BRIDGE_TIMEOUT',
            });
            timingsMs.uia_ms = roundMs(performance.now() - tUia0);

            if (!resp.ok) {
              const errCode = String(resp.data?.error_code || '').trim();
              if (resp.status === 423 || errCode === 'foreground_lock') {
                fallbackReasons.push('uia_423_foreground_lock');
              } else if (resp.status === 404) {
                fallbackReasons.push(errCode ? `uia_404_${errCode}` : 'uia_404_window_not_found');
              } else {
                fallbackReasons.push(errCode ? `uia_http_${resp.status}_${errCode}` : `uia_http_${resp.status}`);
              }
            } else {
              const matches = Array.isArray(resp.data?.matches) ? resp.data.matches : [];
              let rejectedCenter = false;
              for (const hit of matches) {
                if (hit?.clickable !== true) continue;
                const rect = normalizeRect(hit.rect);
                if (!rect) continue;
                const center = (
                  Array.isArray(hit.center)
                  && hit.center.length === 2
                  && hit.center.every(Number.isFinite)
                )
                  ? [Math.round(hit.center[0]), Math.round(hit.center[1])]
                  : [rect.x + Math.floor(rect.w / 2), rect.y + Math.floor(rect.h / 2)];
                // UIA can return several matching controls outside the caller's ROI.
                if (typeof spec.acceptCenter === 'function' && !spec.acceptCenter(center)) {
                  rejectedCenter = true;
                  continue;
                }
                const safeNode = redactSensitiveDeep(hit, redactFragments);
                const safeTarget = resp.data?.target
                  ? redactSensitiveDeep(resp.data.target, redactFragments)
                  : undefined;
                timingsMs.total_ms = roundMs(performance.now() - tTotal0);
                return {
                  ok: true,
                  tier: 'uia',
                  center,
                  rect,
                  node: safeNode,
                  ...(safeTarget !== undefined ? { target: safeTarget } : {}),
                  fallback_reasons: fallbackReasons,
                  timings_ms: timingsMs,
                };
              }
              if (rejectedCenter) {
                fallbackReasons.push('uia_invalid_center');
              } else if (resp.data?.truncated === true) {
                fallbackReasons.push('uia_truncated_miss');
              } else if (matches.length > 0) {
                fallbackReasons.push('uia_not_clickable');
              } else {
                fallbackReasons.push('uia_miss');
              }
            }
          } catch (err) {
            timingsMs.uia_ms = roundMs(performance.now() - tUia0);
            if (err?.isTimeout) {
              fallbackReasons.push('uia_timeout');
            } else {
              const detail = redactSecrets(err?.message || String(err), uiaToken);
              fallbackReasons.push(`uia_error:${redactUrlFragments(detail)}`);
            }
          }
        }
      }
    }

    // --- Tier 2: Offline WinRT OCR (with optional local persistent PP-OCRv6 CPU backend/fallback) ---
    const ocrTargetText = text || query || name;
    const ocrLang = String(spec.ocrLang ?? spec.lang ?? defaultOcrLang).trim() || DEFAULT_OCR_LANG;
    const ocrMethod = String(spec.ocrMethod ?? spec.method ?? 'auto').trim() || 'auto';
    const normalizedRoi = normalizeRoiForOcr(spec.roi);
    const requestedBackendRaw = spec.ocrBackend !== undefined && spec.ocrBackend !== null && String(spec.ocrBackend).trim() !== ''
      ? spec.ocrBackend
      : (spec.ppocrEnabled === true ? 'auto' : defaultOcrBackend);
    let requestedOcrBackend = defaultOcrBackend;
    let invalidBackendReason = null;
    try {
      requestedOcrBackend = validateOcrBackend(requestedBackendRaw);
    } catch {
      invalidBackendReason = 'ocr_invalid_backend';
    }

    function parseRoiTuple(roiVal) {
      return normalizeRoiBounds(roiVal);
    }

    async function tryLocalPpocr(priorOcrMs = 0) {
      const tLocal0 = performance.now();
      let ocrCaptureMs = 0;
      let ppocrMs = 0;
      const effTimeout = Math.min(
        60000,
        Math.max(100, Math.round(Number(spec.ppocrTimeoutMs ?? spec.ocrTimeoutMs ?? options.ppocrTimeoutMs ?? ocrTimeoutMs) || DEFAULT_PPOCR_TIMEOUT_MS)),
      );
      const roiTuple = parseRoiTuple(normalizedRoi);

      let imageArg = null;
      let cropArg = null;
      let baseCropX = Number(spec.cropX) || 0;
      let baseCropY = Number(spec.cropY) || 0;
      let scaleX = 1;
      let scaleY = 1;

      if (Buffer.isBuffer(spec.imageBuffer) && spec.imageBuffer.length > 0) {
        imageArg = { imageBuffer: spec.imageBuffer };
        cropArg = roiTuple;
      } else if (typeof spec.imagePath === 'string' && spec.imagePath.trim()) {
        imageArg = { imagePath: spec.imagePath.trim() };
        cropArg = roiTuple;
      } else if (captureFrameFn) {
        const tCap0 = performance.now();
        let capFrame;
        const reqWindowGeom = resolveWindowGeom(spec, hwndRaw);
        const hasAbsScreenRoi = Boolean(
          roiTuple && (
            Array.isArray(spec.roi)
            || typeof spec.roi === 'string'
            || (spec.roi && typeof spec.roi === 'object' && spec.roi.x1 !== undefined && spec.roi.y1 !== undefined)
          ),
        );
        try {
          capFrame = await captureFrameFn({
            windowGeom: reqWindowGeom,
            ...(windowTitle ? { windowTitle } : {}),
            ...(spec.roi !== undefined && spec.roi !== null ? { roi: spec.roi } : {}),
            ...(hasAbsScreenRoi ? { crop: roiTuple.join(',') } : {}),
            ...(spec.method !== undefined ? { method: spec.method } : {}),
            maxWidth: 1920,
            maxHeight: 1920,
            upscale: false,
            ...(spec.captureOptions && typeof spec.captureOptions === 'object' ? spec.captureOptions : {}),
            ...(signal ? { signal } : {}),
          });
          ocrCaptureMs = roundMs(performance.now() - tCap0);
        } catch (err) {
          ocrCaptureMs = roundMs(performance.now() - tCap0);
          const winToken = getWinToken();
          const detail = redactSecrets(err?.message || String(err), winToken);
          fallbackReasons.push(`ppocr_capture_error:${redactUrlFragments(detail)}`);
          timingsMs.ocr_capture_ms = ocrCaptureMs;
          timingsMs.ppocr_ms = 0;
          timingsMs.ocr_ms = roundMs(priorOcrMs + (performance.now() - tLocal0));
          return null;
        }
        const capturedAtMs = nowFn();
        const b64 = typeof capFrame?.base64 === 'string' ? capFrame.base64 : '';
        const buf = b64 ? Buffer.from(b64, 'base64') : null;
        if (!buf || buf.length === 0) {
          fallbackReasons.push('ppocr_empty_frame');
          timingsMs.ocr_capture_ms = ocrCaptureMs;
          timingsMs.ppocr_ms = 0;
          timingsMs.ocr_ms = roundMs(priorOcrMs + (performance.now() - tLocal0));
          return null;
        }
        const roiMatchesCapture = !roiTuple || capFrame.roiApplied === true;
        if (effFrameReuseTtlMs > 0 && roiMatchesCapture) {
          const reqFullScreen = spec.fullScreen === true
            || (!hwndRaw && (!windowTitle || windowTitle === '*' || windowTitle.toLowerCase() === 'desktop'));
          lastPpocrReusableFrame = {
            frame: capFrame,
            capturedAtMs,
            ttlMs: effFrameReuseTtlMs,
            fullScreen: reqFullScreen,
            hwnd: normalizeHwndHex(capFrame.windowHwnd ?? reqWindowGeom?.hwnd ?? hwndRaw),
            windowTitle: reqFullScreen ? null : (windowTitle || null),
            roi: roiTuple,
            source: 'ppocr_cpu',
          };
        }
        imageArg = { imageBuffer: buf };
        baseCropX = Number(capFrame.cropX) || 0;
        baseCropY = Number(capFrame.cropY) || 0;
        const imgW = Number(capFrame.imageWidth) || 0;
        const imgH = Number(capFrame.imageHeight) || 0;
        const origW = Number(capFrame.origWidth) > 0 ? Number(capFrame.origWidth) : imgW;
        const origH = Number(capFrame.origHeight) > 0 ? Number(capFrame.origHeight) : imgH;
        scaleX = imgW > 0 && origW > 0 ? origW / imgW : 1;
        scaleY = imgH > 0 && origH > 0 ? origH / imgH : 1;
        if (roiTuple && capFrame.roiApplied !== true) {
          cropArg = [
            Math.floor((roiTuple[0] - baseCropX) / scaleX),
            Math.floor((roiTuple[1] - baseCropY) / scaleY),
            Math.ceil((roiTuple[2] - baseCropX) / scaleX),
            Math.ceil((roiTuple[3] - baseCropY) / scaleY),
          ];
        }
      } else {
        fallbackReasons.push('ppocr_no_image_source');
        timingsMs.ocr_capture_ms = 0;
        timingsMs.ppocr_ms = 0;
        timingsMs.ocr_ms = roundMs(priorOcrMs + (performance.now() - tLocal0));
        return null;
      }

      const tInfer0 = performance.now();
      let workerRes;
      try {
        const client = getPpocrClient();
        workerRes = await client.recognize({
          ...imageArg,
          ...(cropArg ? { crop: cropArg } : {}),
          timeoutMs: effTimeout,
          signal,
        });
      } catch (err) {
        const winToken = getWinToken();
        const detail = redactSecrets(err?.message || String(err), winToken);
        workerRes = { ok: false, error_code: 'ppocr_error', error: detail };
      }
      ppocrMs = roundMs(performance.now() - tInfer0);
      timingsMs.ocr_capture_ms = ocrCaptureMs;
      timingsMs.ppocr_ms = ppocrMs;
      timingsMs.ocr_ms = roundMs(priorOcrMs + (performance.now() - tLocal0));

      if (!workerRes || workerRes.ok !== true) {
        const code = String(workerRes?.error_code || 'ppocr_failed').trim() || 'ppocr_failed';
        fallbackReasons.push(code);
        return null;
      }

      const rawLines = Array.isArray(workerRes.lines) ? workerRes.lines : [];
      const scaledLines = (scaleX === 1 && scaleY === 1)
        ? rawLines
        : rawLines.map(ln => {
            if (!ln || !Array.isArray(ln.bbox) || ln.bbox.length !== 4) return ln;
            const [bx, by, bw, bh] = ln.bbox.map(Number);
            return {
              ...ln,
              bbox: [bx * scaleX, by * scaleY, bw * scaleX, bh * scaleY],
            };
          });
      const workerCropX = Number(workerRes.crop_x) || 0;
      const workerCropY = Number(workerRes.crop_y) || 0;
      const effCropX = cropArg ? (baseCropX + workerCropX * scaleX) : baseCropX;
      const effCropY = cropArg ? (baseCropY + workerCropY * scaleY) : baseCropY;
      const match = matchOcrLine(scaledLines, ocrTargetText, {
        exact: Boolean(spec.ocrExact ?? spec.exact ?? false),
        fuzzy: spec.ocrFuzzy !== false,
        minFuzzyScore: spec.minFuzzyScore ?? DEFAULT_OCR_MIN_FUZZY_SCORE,
        cropX: effCropX,
        cropY: effCropY,
        redactFragments,
      });
      if (!match) {
        fallbackReasons.push('ppocr_miss');
        return null;
      }
      timingsMs.total_ms = roundMs(performance.now() - tTotal0);
      return {
        ok: true,
        tier: 'ocr',
        center: match.center,
        bbox: match.bbox,
        ...(match.local_bbox !== undefined
          ? { local_bbox: match.local_bbox, crop_x: match.crop_x, crop_y: match.crop_y }
          : {}),
        line: match.line,
        match_type: match.match_type,
        score: match.score,
        backend: PPOCR_BACKEND_NAME,
        lang: 'ppocrv6_zh_en',
        ...(Array.isArray(workerRes.providers) ? { providers: workerRes.providers } : {}),
        fallback_reasons: fallbackReasons,
        timings_ms: timingsMs,
      };
    }

    if (signal?.aborted) {
      fallbackReasons.push('aborted');
    } else if (spec.skipOcr === true) {
      fallbackReasons.push('ocr_skipped_by_option');
    } else if (!ocrTargetText) {
      fallbackReasons.push('ocr_no_text_query');
    } else if (invalidBackendReason) {
      fallbackReasons.push(invalidBackendReason);
    } else if (requestedOcrBackend === 'ppocr_cpu') {
      const localHit = await tryLocalPpocr(0);
      if (localHit) return localHit;
    } else {
      let shouldFallbackLocal = false;
      if (!winBridgeUrl) {
        fallbackReasons.push('ocr_not_configured');
        shouldFallbackLocal = requestedOcrBackend === 'auto';
      } else {
        const winToken = getWinToken();
        if (!winToken) {
          fallbackReasons.push('ocr_token_missing');
          shouldFallbackLocal = requestedOcrBackend === 'auto';
        } else {
          const ocrBody = {
            lang: ocrLang,
            method: ocrMethod,
          };
          if (hwndRaw) ocrBody.hwnd = hwndRaw;
          else if (windowTitle) ocrBody.window_title = windowTitle;
          if (normalizedRoi !== null) ocrBody.roi = normalizedRoi;

          const effOcrTimeout = Math.min(
            60000,
            Math.max(100, Math.round(Number(spec.ocrTimeoutMs) || ocrTimeoutMs)),
          );
          const tOcr0 = performance.now();
          try {
            const resp = await postJsonWithTimeout(fetchImpl, `${winBridgeUrl}/ocr`, {
              token: winToken,
              body: ocrBody,
              timeoutMs: effOcrTimeout,
              signal,
              timeoutTag: 'OCR_BRIDGE_TIMEOUT',
            });
            timingsMs.ocr_ms = roundMs(performance.now() - tOcr0);

            if (!resp.ok) {
              const errCode = String(resp.data?.error_code || '').trim();
              if (resp.status === 501) {
                fallbackReasons.push(errCode ? `ocr_501_${errCode}` : 'ocr_501_unavailable');
              } else {
                fallbackReasons.push(errCode ? `ocr_http_${resp.status}_${errCode}` : `ocr_http_${resp.status}`);
              }
              shouldFallbackLocal = requestedOcrBackend === 'auto';
            } else {
              const match = matchOcrLine(resp.data?.lines, ocrTargetText, {
                exact: Boolean(spec.ocrExact ?? spec.exact ?? false),
                fuzzy: spec.ocrFuzzy !== false,
                minFuzzyScore: spec.minFuzzyScore ?? DEFAULT_OCR_MIN_FUZZY_SCORE,
                cropX: Number(resp.data?.crop_x) || 0,
                cropY: Number(resp.data?.crop_y) || 0,
                redactFragments,
              });
              if (match) {
                timingsMs.total_ms = roundMs(performance.now() - tTotal0);
                return {
                  ok: true,
                  tier: 'ocr',
                  center: match.center,
                  bbox: match.bbox,
                  ...(match.local_bbox !== undefined
                    ? { local_bbox: match.local_bbox, crop_x: match.crop_x, crop_y: match.crop_y }
                    : {}),
                  line: match.line,
                  match_type: match.match_type,
                  score: match.score,
                  backend: typeof resp.data?.backend === 'string' ? resp.data.backend : null,
                  lang: typeof resp.data?.lang === 'string' ? resp.data.lang : ocrLang,
                  fallback_reasons: fallbackReasons,
                  timings_ms: timingsMs,
                };
              }
              fallbackReasons.push('ocr_miss');
              shouldFallbackLocal = requestedOcrBackend === 'auto'
                && (spec.ppocrFallbackOnMiss === true || ppocrFallbackOnMiss);
            }
          } catch (err) {
            timingsMs.ocr_ms = roundMs(performance.now() - tOcr0);
            if (err?.isTimeout) {
              fallbackReasons.push('ocr_timeout');
            } else {
              const detail = redactSecrets(err?.message || String(err), winToken);
              fallbackReasons.push(`ocr_error:${redactUrlFragments(detail)}`);
            }
            shouldFallbackLocal = requestedOcrBackend === 'auto' && !signal?.aborted;
          }
        }
      }

      if (shouldFallbackLocal && !signal?.aborted) {
        fallbackReasons.push('ocr_fallback_ppocrv6_cpu');
        const localHit = await tryLocalPpocr(timingsMs.ocr_ms ?? 0);
        if (localHit) return localHit;
      }
    }

    // --- Tier 3: Vision cerebellum fallback (existing win_http_driver captureFrame) ---
    let frame = null;
    if (fallbackToVision && spec.fallbackToVision !== false && !signal?.aborted && captureFrameFn) {
      const windowGeom = resolveWindowGeom(spec, hwndRaw);
      const canReuse = Boolean(
        lastPpocrReusableFrame
        && canReuseOcrFrame(
          lastPpocrReusableFrame,
          {
            windowGeom,
            windowTitle,
            hwnd: hwndRaw,
            roi: spec.roi,
            maxWidth: spec.captureOptions?.maxWidth,
            maxHeight: spec.captureOptions?.maxHeight,
            upscale: spec.captureOptions?.upscale,
            gridOverlay: spec.captureOptions?.gridOverlay,
            markLastAction: spec.captureOptions?.markLastAction,
            lastAction: spec.captureOptions?.lastAction,
          },
          { nowMs: nowFn(), ttlMs: effFrameReuseTtlMs },
        ),
      );
      if (canReuse) {
        frame = lastPpocrReusableFrame.frame;
        timingsMs.vision_ms = 0;
        timingsMs.frame_reused_from_ocr = true;
        fallbackReasons.push('frame_reused_from_ocr');
      } else {
        const tVision0 = performance.now();
        const roiTuple = normalizeRoiBounds(normalizedRoi);
        const hasAbsScreenRoi = Boolean(
          roiTuple && (
            Array.isArray(spec.roi)
            || typeof spec.roi === 'string'
            || (spec.roi && typeof spec.roi === 'object' && spec.roi.x1 !== undefined && spec.roi.y1 !== undefined)
          ),
        );
        try {
          frame = await captureFrameFn({
            windowGeom,
            ...(windowTitle ? { windowTitle } : {}),
            ...(spec.roi !== undefined && spec.roi !== null ? { roi: spec.roi } : {}),
            ...(hasAbsScreenRoi ? { crop: roiTuple.join(',') } : {}),
            ...(spec.method !== undefined ? { method: spec.method } : {}),
            ...(spec.captureOptions && typeof spec.captureOptions === 'object' ? spec.captureOptions : {}),
            ...(signal ? { signal } : {}),
          });
          timingsMs.vision_ms = roundMs(performance.now() - tVision0);
        } catch (err) {
          timingsMs.vision_ms = roundMs(performance.now() - tVision0);
          const winToken = getWinToken();
          const detail = redactSecrets(err?.message || String(err), winToken);
          fallbackReasons.push(`vision_error:${redactUrlFragments(detail)}`);
          timingsMs.total_ms = roundMs(performance.now() - tTotal0);
          return {
            ok: false,
            tier: 'vision',
            frame: null,
            error: redactUrlFragments(detail),
            fallback_reasons: fallbackReasons,
            timings_ms: timingsMs,
          };
        }
      }
    }

    timingsMs.total_ms = roundMs(performance.now() - tTotal0);
    const visionResult = {
      ok: true,
      tier: 'vision',
      frame,
      fallback_reasons: fallbackReasons,
      timings_ms: timingsMs,
    };
    if (lastPpocrReusableFrame && spec.fallbackToVision === false) {
      // Non-enumerable handoff so JSON serialization never leaks raw screenshot bytes.
      Object.defineProperty(visionResult, 'reusableFrame', {
        value: lastPpocrReusableFrame,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
    return visionResult;
  }

  return {
    locate,
    dispose,
    matchOcrLine,
    normalizeOcrText,
    redactUrlFragments,
  };
}
