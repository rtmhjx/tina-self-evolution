import { DEFAULT_FRAME_REUSE_TTL_MS } from './config.mjs';
import { HARD_MAX_COORD } from './ril.mjs';

const NON_UIA_WINDOW_KINDS = new Set([
  'game', 'unity', 'unreal', 'directx', 'dx', 'opengl', 'vulkan', 'canvas', 'cef_offscreen',
]);

export function isNonUiaWindowKind(kind) {
  return NON_UIA_WINDOW_KINDS.has(String(kind ?? '').trim().toLowerCase());
}

export function normalizeFrameReuseTtlMs(value, fallback = DEFAULT_FRAME_REUSE_TTL_MS) {
  const safeFallback = Number.isFinite(Number(fallback))
    ? (Number(fallback) <= 0 ? 0 : Math.min(60000, Math.round(Number(fallback))))
    : DEFAULT_FRAME_REUSE_TTL_MS;
  if (value === undefined || value === null || value === '') return safeFallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return safeFallback;
  return n <= 0 ? 0 : Math.min(60000, Math.round(n));
}

export function normalizeHwndHex(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || s === 'desktop') return null;
  if (/^0x[0-9a-fA-F]+$/i.test(s)) {
    const val = BigInt(s);
    return val === 0n ? null : `0x${val.toString(16)}`;
  }
  if (/^\d+$/.test(s)) {
    const val = BigInt(s);
    return val === 0n ? null : `0x${val.toString(16)}`;
  }
  return null;
}

export function normalizeRoiBounds(roi) {
  if (roi === null || roi === undefined || roi === '') return null;
  if (typeof roi === 'string') {
    const parts = roi.split(',').map(p => Number(p.trim()));
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > parts[0] && parts[3] > parts[1]) {
      return parts.map(Math.round);
    }
    return null;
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

export function canReuseOcrFrame(reusable, target = {}, { nowMs = Date.now(), ttlMs } = {}) {
  if (!reusable || typeof reusable !== 'object') return false;
  const frame = reusable.frame;
  if (!frame || typeof frame !== 'object') return false;
  if (typeof frame.base64 !== 'string' || frame.base64.length === 0) return false;
  const imgW = Number(frame.imageWidth);
  const imgH = Number(frame.imageHeight);
  if (!Number.isFinite(imgW) || imgW <= 0 || !Number.isFinite(imgH) || imgH <= 0) return false;

  const cachedTtl = normalizeFrameReuseTtlMs(reusable.ttlMs, DEFAULT_FRAME_REUSE_TTL_MS);
  if (cachedTtl <= 0) return false;
  const effectiveTtl = ttlMs !== undefined
    ? normalizeFrameReuseTtlMs(ttlMs, cachedTtl)
    : cachedTtl;
  if (effectiveTtl <= 0) return false;

  const capturedAt = Number(reusable.capturedAtMs);
  if (!Number.isFinite(capturedAt)) return false;
  const ageMs = nowMs - capturedAt;
  if (ageMs < 0 || ageMs > effectiveTtl) return false;

  if (target.autoRoiActive === true) return false;
  if (target.gridOverlay === true && frame.overlayApplied !== true) return false;
  if (target.markLastAction === true && target.lastAction && frame.overlayApplied !== true) return false;

  const cachedRoi = normalizeRoiBounds(reusable.roi);
  const reqRoi = normalizeRoiBounds(target.roi ?? target.crop);
  if ((cachedRoi === null) !== (reqRoi === null)) return false;
  if (
    cachedRoi && reqRoi
    && (cachedRoi[0] !== reqRoi[0] || cachedRoi[1] !== reqRoi[1] || cachedRoi[2] !== reqRoi[2] || cachedRoi[3] !== reqRoi[3])
  ) {
    return false;
  }

  const reqGeom = target.windowGeom || null;
  const reqTitle = String(target.windowTitle ?? '').trim().toLowerCase();
  const reqHwnd = normalizeHwndHex(reqGeom?.fullScreen ? null : (reqGeom?.hwnd ?? reqGeom?.id ?? target.hwnd));
  const reqFull = reqGeom?.fullScreen === true || (!reqHwnd && (!reqTitle || reqTitle === '*' || reqTitle === 'desktop'));
  const cachedFull = reusable.fullScreen === true;
  if (cachedFull !== reqFull) return false;

  if (!reqFull) {
    const cachedHwnd = normalizeHwndHex(reusable.hwnd ?? frame.windowHwnd);
    if (cachedHwnd && reqHwnd) {
      if (cachedHwnd !== reqHwnd) return false;
    } else {
      const cachedTitle = String(reusable.windowTitle ?? '').trim().toLowerCase();
      if (!cachedTitle || !reqTitle || cachedTitle !== reqTitle) return false;
    }
  }

  const reqMaxW = Number(target.maxWidth) || 0;
  const reqMaxH = Number(target.maxHeight) || 0;
  if (reqMaxW > 0 && imgW > reqMaxW) return false;
  if (reqMaxH > 0 && imgH > reqMaxH) return false;

  const wantsUpscale = Boolean(target.upscale === true || (reqRoi && target.upscale !== false));
  if (wantsUpscale && frame.upscaleApplied !== true && reqMaxW > 0 && imgW < reqMaxW && (!reqMaxH || imgH < reqMaxH)) {
    return false;
  }

  if (!reqRoi && reqGeom && Number(reqGeom.width) > 0 && Number(reqGeom.height) > 0) {
    const origW = Number(frame.origWidth) > 0 ? Math.round(Number(frame.origWidth)) : Math.round(imgW);
    const origH = Number(frame.origHeight) > 0 ? Math.round(Number(frame.origHeight)) : Math.round(imgH);
    if (origW !== Math.round(Number(reqGeom.width)) || origH !== Math.round(Number(reqGeom.height))) {
      return false;
    }
  }

  return true;
}

export const FAST_TARGET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  description: 'Try one Windows pointer action before the Vision loop. A hit completes the goal without a VLM call.',
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 200, description: 'Visible target label for UIA and WinRT OCR.' },
    controlType: { type: 'string', minLength: 1, maxLength: 80, description: 'Optional UIA control type, e.g. Button.' },
    windowKind: { type: 'string', minLength: 1, maxLength: 80, description: 'Use unity, game or canvas to skip UIA.' },
    action: { type: 'string', enum: ['click', 'double_click', 'right_click', 'move'], default: 'click' },
    fullScreen: { type: 'boolean', description: 'Search the full desktop and skip UIA, overriding windowTitle.' },
    maxTier: {
      type: 'integer',
      minimum: 1,
      maximum: 3,
      default: 3,
      description: 'Stop after UIA (1), OCR (2), or allow Vision fallback (3).',
    },
  },
};

// Direct loop and world callers can bypass the tool schema.
export function parseFastTarget(value) {
  const { properties } = FAST_TARGET_SCHEMA;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !Object.hasOwn(properties, key))) {
    throw new Error('fastTarget must be an object with supported fields');
  }
  const {
    text,
    controlType,
    windowKind,
    action = properties.action.default,
    fullScreen = false,
    maxTier = properties.maxTier.default,
  } = value;
  for (const key of ['text', 'controlType', 'windowKind']) {
    const field = value[key];
    if (field === undefined && key !== 'text') continue;
    if (typeof field !== 'string' || !field.trim() || field.length > properties[key].maxLength) {
      throw new Error(`fastTarget.${key} must be a non-empty string of at most ${properties[key].maxLength} characters`);
    }
  }
  if (!properties.action.enum.includes(action)) throw new Error('Unsupported fastTarget.action');
  if (typeof fullScreen !== 'boolean') throw new Error('fastTarget.fullScreen must be a boolean');
  if (![1, 2, 3].includes(maxTier)) throw new Error('fastTarget.maxTier must be 1, 2 or 3');
  return {
    text: text.trim(),
    controlType: controlType?.trim(),
    windowKind: windowKind?.trim(),
    action,
    fullScreen,
    maxTier,
  };
}

function validCenter(center, roi) {
  if (!Array.isArray(center) || center.length !== 2) return false;
  const [x, y] = center;
  if (![x, y].every(n => Number.isSafeInteger(n) && n >= 0 && n <= HARD_MAX_COORD)) return false;
  return !roi || roi.x1 === undefined || (x >= roi.x1 && y >= roi.y1 && x < roi.x2 && y < roi.y2);
}

// The router already returns screen pixels. Only expose the coordinates and
// diagnostics, never the raw UIA tree, OCR text or a screenshot.
export async function locateFastTarget(driver, target, { windowTitle, roi, signal, frameReuseTtlMs, onReusableFrame }) {
  const skipUia = isNonUiaWindowKind(target.windowKind);
  const title = String(windowTitle ?? '').trim();
  const fullScreen = target.fullScreen || !title || title === '*' || title.toLowerCase() === 'desktop';
  const reasons = skipUia ? ['uia_skipped_window_kind'] : [];
  const route = {
    tier: 'vision',
    center: null,
    bbox: null,
    timings_ms: { uia_ms: null, ocr_ms: null, vision_ms: null, total_ms: 0 },
    fallback_reasons: reasons,
    vlmCalls: 0,
  };
  if (typeof driver.locateTarget !== 'function') {
    reasons.push('locate_target_unavailable');
    return route;
  }

  let result;
  const acceptCenter = center => validCenter(center, roi);
  const start = performance.now();
  try {
    result = await driver.locateTarget({
      ...target,
      windowTitle: fullScreen ? '' : title,
      fullScreen,
      skipUia,
      skipOcr: target.maxTier === 1,
      fallbackToVision: false, // The loop owns capture, overlays and ROI scaling.
      ...(frameReuseTtlMs !== undefined ? { frameReuseTtlMs } : {}),
      acceptCenter,
      roi,
      signal,
    });
  } catch {
    reasons.push(signal?.aborted ? 'aborted' : 'locate_target_error');
  }
  route.timings_ms.total_ms = Math.round((performance.now() - start) * 100) / 100;
  Object.assign(route.timings_ms, result?.timings_ms);
  const diagnostics = Array.isArray(result?.fallback_reasons) ? result.fallback_reasons : [];
  for (const reason of diagnostics) {
    // Keep standalone W-1136 diagnostics unchanged while naming the skip here.
    if (skipUia && ['uia_skipped_by_option', 'uia_skipped_non_standard_window', 'uia_skipped_window_kind'].includes(reason)) continue;
    reasons.push(reason);
  }
  if (result?.ok && (result.tier === 'uia' || result.tier === 'ocr')) {
    const { tier, center, rect, bbox } = result;
    if ((tier === 'uia' && skipUia) || (tier === 'ocr' && target.maxTier === 1)) {
      reasons.push('unexpected_tier');
    } else if (!acceptCenter(center)) {
      reasons.push('invalid_target_center');
    } else {
      route.tier = tier;
      route.center = center;
      route.bbox = bbox ?? (rect ? [rect.x, rect.y, rect.w, rect.h] : null);
    }
  }
  if (route.tier === 'vision' && typeof onReusableFrame === 'function' && result?.reusableFrame) {
    onReusableFrame(result.reusableFrame);
  }
  return route;
}
