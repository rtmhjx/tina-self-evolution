export const HARD_MAX_COORD = 16384;
export const MAX_SCROLL_DELTA = 100;
export const MAX_SCROLL_RAW_DELTA = 2400;
export const MAX_SCROLL_NOTCHES = 10;
export const SCROLL_WHEEL_DELTA_UNIT = 120;
export const MAX_WAIT_MS = 10000;
export const MAX_TEXT_LENGTH = 500;

export function normalizeScrollDelta(dy) {
  return Math.sign(dy) * Math.min(MAX_SCROLL_NOTCHES, Math.max(1, Math.round(Math.abs(dy) / SCROLL_WHEEL_DELTA_UNIT)));
}

export const COORD_VERBS = new Set(['click', 'dblclick', 'rightclick', 'move']);
export const DRAG_VERBS = new Set(['drag']);
export const PATH_VERBS = new Set(['path']);
export const STRING_VERBS = new Set(['type', 'done', 'fail']);
export const ALL_VERBS = new Set([
  'click',
  'dblclick',
  'rightclick',
  'move',
  'drag',
  'path',
  'type',
  'key',
  'scroll',
  'wait',
  'done',
  'fail',
]);

const KEYSYM_RE = /^[A-Za-z0-9_+\-]+$/;
const NUM_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

function parseError(errorCode, error, raw) {
  return {
    ok: false,
    errorCode,
    error,
    raw: typeof raw === 'string' ? raw : String(raw ?? ''),
  };
}

function unescapeQuoted(inner) {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= inner.length) {
      return { ok: false, error: 'Trailing backslash escape in quoted string' };
    }
    const next = inner[++i];
    if (next === '"') out += '"';
    else if (next === '\\') out += '\\';
    else if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else out += next;
  }
  return { ok: true, value: out };
}

function parseQuotedArg(argText) {
  const s = argText.trim();
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) {
    return { ok: false, errorCode: 'INVALID_STRING_ARG', error: `Expected double-quoted string argument; got ${s || '<empty>'}` };
  }
  // Ensure inner quotes are escaped and there are no stray unescaped closing quotes before the end.
  let escaped = false;
  for (let i = 1; i < s.length - 1; i++) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      return { ok: false, errorCode: 'INVALID_STRING_ARG', error: 'Unexpected unescaped quote inside string argument' };
    }
  }
  if (escaped) {
    return { ok: false, errorCode: 'INVALID_STRING_ARG', error: 'Unterminated string escape sequence' };
  }
  const inner = s.slice(1, -1);
  const decoded = unescapeQuoted(inner);
  if (!decoded.ok) {
    return { ok: false, errorCode: 'INVALID_STRING_ARG', error: decoded.error };
  }
  if (decoded.value.length > MAX_TEXT_LENGTH) {
    return { ok: false, errorCode: 'STRING_TOO_LONG', error: `String length exceeds ${MAX_TEXT_LENGTH}` };
  }
  return { ok: true, value: decoded.value };
}

function extractCommandBody(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, errorCode: 'EMPTY_OUTPUT', error: 'Model output is empty' };
  }

  // Strip a single wrapping markdown code fence if present.
  const unfenced = trimmed.replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?([\s\S]*?)\n?\s*```$/, '$1').trim();

  const openIdx = unfenced.indexOf('«');
  const closeIdx = unfenced.indexOf('»');
  if (openIdx !== -1 || closeIdx !== -1) {
    if (openIdx === -1 || closeIdx === -1 || closeIdx < openIdx) {
      return { ok: false, errorCode: 'UNTERMINATED_COMMAND', error: 'Mismatched «» delimiters in RIL command' };
    }
    // Reject multiple bracketed commands to enforce one action per step.
    const nextOpen = unfenced.indexOf('«', closeIdx + 1);
    if (nextOpen !== -1) {
      return { ok: false, errorCode: 'MULTIPLE_COMMANDS', error: 'Expected exactly one RIL command per response' };
    }
    return { ok: true, body: unfenced.slice(openIdx + 1, closeIdx).trim(), usedBrackets: true };
  }

  // Tolerant mode: allow omitting guillemets on a single clean line (e.g. click!790,503).
  const lines = unfenced
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length !== 1) {
    return { ok: false, errorCode: 'EXPECTED_SINGLE_LINE', error: `Expected single-line RIL command; got ${lines.length} non-empty lines` };
  }
  const bare = lines[0].replace(/^`([^`]+)`$/, '$1').trim();
  if (!bare.includes('!')) {
    return { ok: false, errorCode: 'MISSING_BANG', error: 'RIL command must contain "!" delimiter' };
  }
  return { ok: true, body: bare, usedBrackets: false };
}

function parseCoordinatePair(argText, options = {}) {
  const parts = argText.split(',').map(p => p.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Expected "x,y" coordinates; got "${argText}"` };
  }
  if (!NUM_RE.test(parts[0]) || !NUM_RE.test(parts[1])) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Coordinates must be numeric; got "${argText}"` };
  }
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Coordinates must be finite numbers; got "${argText}"` };
  }
  const maxX = Number.isFinite(options.width) && options.width > 0
    ? options.width
    : (Number.isFinite(options.maxX) && options.maxX > 0 ? options.maxX : HARD_MAX_COORD);
  const maxY = Number.isFinite(options.height) && options.height > 0
    ? options.height
    : (Number.isFinite(options.maxY) && options.maxY > 0 ? options.maxY : HARD_MAX_COORD);

  if (x < 0 || y < 0 || x > maxX || y > maxY) {
    return {
      ok: false,
      errorCode: 'COORD_OUT_OF_BOUNDS',
      error: `Coordinates (${x},${y}) out of bounds [0..${maxX}]x[0..${maxY}]`,
    };
  }
  return { ok: true, x: Math.round(x), y: Math.round(y), rawX: x, rawY: y };
}


function parseCoordinateQuad(argText, options = {}) {
  const parts = argText.split(',').map(p => p.trim());
  if (parts.length !== 4 || parts.some(p => !p)) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Expected "x1,y1,x2,y2" coordinates; got "${argText}"` };
  }
  if (parts.some(p => !NUM_RE.test(p))) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Coordinates must be numeric; got "${argText}"` };
  }
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isFinite(n))) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Coordinates must be finite numbers; got "${argText}"` };
  }
  const [x1, y1, x2, y2] = nums;
  const maxX = Number.isFinite(options.width) && options.width > 0
    ? options.width
    : (Number.isFinite(options.maxX) && options.maxX > 0 ? options.maxX : HARD_MAX_COORD);
  const maxY = Number.isFinite(options.height) && options.height > 0
    ? options.height
    : (Number.isFinite(options.maxY) && options.maxY > 0 ? options.maxY : HARD_MAX_COORD);

  if (x1 < 0 || y1 < 0 || x1 > maxX || y1 > maxY || x2 < 0 || y2 < 0 || x2 > maxX || y2 > maxY) {
    return {
      ok: false,
      errorCode: 'COORD_OUT_OF_BOUNDS',
      error: `Drag coordinates (${x1},${y1})->(${x2},${y2}) out of bounds [0..${maxX}]x[0..${maxY}]`,
    };
  }
  return {
    ok: true,
    x: Math.round(x1),
    y: Math.round(y1),
    toX: Math.round(x2),
    toY: Math.round(y2),
  };
}

function parseCoordinatePath(argText, options = {}) {
  const parts = argText.split(',').map(p => p.trim());
  if (parts.length < 4 || parts.length % 2 !== 0 || parts.length > 80 || parts.some(p => !p)) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Expected 2..40 "x,y" pairs for path; got "${argText}"` };
  }
  if (parts.some(p => !NUM_RE.test(p))) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Path coordinates must be numeric; got "${argText}"` };
  }
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isFinite(n))) {
    return { ok: false, errorCode: 'INVALID_COORDS', error: `Path coordinates must be finite numbers; got "${argText}"` };
  }
  const maxX = Number.isFinite(options.width) && options.width > 0
    ? options.width
    : (Number.isFinite(options.maxX) && options.maxX > 0 ? options.maxX : HARD_MAX_COORD);
  const maxY = Number.isFinite(options.height) && options.height > 0
    ? options.height
    : (Number.isFinite(options.maxY) && options.maxY > 0 ? options.maxY : HARD_MAX_COORD);

  const points = [];
  for (let i = 0; i < nums.length; i += 2) {
    const x = nums[i];
    const y = nums[i + 1];
    if (x < 0 || y < 0 || x > maxX || y > maxY) {
      return {
        ok: false,
        errorCode: 'COORD_OUT_OF_BOUNDS',
        error: `Path point (${x},${y}) out of bounds [0..${maxX}]x[0..${maxY}]`,
      };
    }
    points.push({ x: Math.round(x), y: Math.round(y) });
  }
  const first = points[0];
  const last = points[points.length - 1];
  return { ok: true, points, x: first.x, y: first.y, toX: last.x, toY: last.y };
}

export function parseRil(raw, options = {}) {
  if (typeof raw !== 'string') {
    return parseError('INVALID_INPUT', 'RIL input must be a string', raw);
  }
  const extracted = extractCommandBody(raw);
  if (!extracted.ok) {
    return parseError(extracted.errorCode, extracted.error, raw);
  }
  const { body, usedBrackets } = extracted;
  const bangIdx = body.indexOf('!');
  if (bangIdx <= 0) {
    return parseError('INVALID_SYNTAX', 'RIL command must have format verb!arg', raw);
  }
  const verb = body.slice(0, bangIdx).trim().toLowerCase();
  const argText = body.slice(bangIdx + 1).trim();

  if (!ALL_VERBS.has(verb)) {
    return parseError('UNKNOWN_VERB', `Unsupported RIL verb "${verb}"`, raw);
  }
  if (!argText) {
    return parseError('MISSING_ARG', `Missing argument for RIL verb "${verb}"`, raw);
  }

  if (COORD_VERBS.has(verb)) {
    const coords = parseCoordinatePair(argText, options);
    if (!coords.ok) {
      return parseError(coords.errorCode, coords.error, raw);
    }
    return {
      ok: true,
      usedBrackets,
      raw,
      action: { type: verb, x: coords.x, y: coords.y },
    };
  }


  if (DRAG_VERBS.has(verb)) {
    const quad = parseCoordinateQuad(argText, options);
    if (!quad.ok) {
      return parseError(quad.errorCode, quad.error, raw);
    }
    return {
      ok: true,
      usedBrackets,
      raw,
      action: { type: verb, x: quad.x, y: quad.y, toX: quad.toX, toY: quad.toY },
    };
  }

  if (PATH_VERBS.has(verb)) {
    const path = parseCoordinatePath(argText, options);
    if (!path.ok) {
      return parseError(path.errorCode, path.error, raw);
    }
    return {
      ok: true,
      usedBrackets,
      raw,
      action: { type: verb, points: path.points, x: path.x, y: path.y, toX: path.toX, toY: path.toY },
    };
  }

  if (STRING_VERBS.has(verb)) {
    const str = parseQuotedArg(argText);
    if (!str.ok) {
      return parseError(str.errorCode, str.error, raw);
    }
    if (verb === 'type') {
      return { ok: true, usedBrackets, raw, action: { type: 'type', text: str.value } };
    }
    return { ok: true, usedBrackets, raw, action: { type: verb, reason: str.value } };
  }

  if (verb === 'key') {
    if (!KEYSYM_RE.test(argText) || argText.startsWith('-')) {
      return parseError('INVALID_KEY', `Invalid X11 key specification "${argText}"`, raw);
    }
    return { ok: true, usedBrackets, raw, action: { type: 'key', key: argText } };
  }

  if (verb === 'scroll') {
    if (!NUM_RE.test(argText)) {
      return parseError('INVALID_SCROLL', `Scroll delta must be numeric; got "${argText}"`, raw);
    }
    const dy = Number(argText);
    if (!Number.isFinite(dy)) {
      return parseError('SCROLL_OUT_OF_BOUNDS', `Scroll delta ${argText} out of bounds [-${MAX_SCROLL_DELTA}..${MAX_SCROLL_DELTA}]`, raw);
    }
    if (Math.abs(dy) > MAX_SCROLL_DELTA) {
      if (options.clampScroll === true && Math.abs(dy) <= MAX_SCROLL_RAW_DELTA) {
        return {
          ok: true,
          usedBrackets,
          raw,
          normalizedScrollFrom: dy,
          action: { type: 'scroll', dy: normalizeScrollDelta(dy) },
        };
      }
      const bound = options.clampScroll === true ? MAX_SCROLL_RAW_DELTA : MAX_SCROLL_DELTA;
      return parseError('SCROLL_OUT_OF_BOUNDS', `Scroll delta ${argText} out of bounds [-${bound}..${bound}]`, raw);
    }
    return { ok: true, usedBrackets, raw, action: { type: 'scroll', dy: Math.round(dy) } };
  }

  if (verb === 'wait') {
    if (!NUM_RE.test(argText)) {
      return parseError('INVALID_WAIT', `Wait duration must be numeric ms; got "${argText}"`, raw);
    }
    const ms = Number(argText);
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_MS) {
      return parseError('WAIT_OUT_OF_BOUNDS', `Wait ms ${argText} out of bounds [0..${MAX_WAIT_MS}]`, raw);
    }
    return { ok: true, usedBrackets, raw, action: { type: 'wait', ms: Math.round(ms) } };
  }

  return parseError('UNKNOWN_VERB', `Unsupported RIL verb "${verb}"`, raw);
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function mapImageToScreen(ix, iy, mapping = {}) {
  if (!Number.isFinite(ix) || !Number.isFinite(iy)) {
    throw new Error(`INVALID_COORDS: image coordinates must be finite; got (${ix}, ${iy})`);
  }
  const win = mapping.windowGeom || null;
  const screen = mapping.screenGeom || null;

  const cropX = Number.isFinite(mapping.cropX) ? mapping.cropX : (win ? win.x : 0);
  const cropY = Number.isFinite(mapping.cropY) ? mapping.cropY : (win ? win.y : 0);
  const cropWidth = Number.isFinite(mapping.cropWidth) && mapping.cropWidth > 0
    ? mapping.cropWidth
    : (win?.width > 0 ? win.width : mapping.imageWidth);
  const cropHeight = Number.isFinite(mapping.cropHeight) && mapping.cropHeight > 0
    ? mapping.cropHeight
    : (win?.height > 0 ? win.height : mapping.imageHeight);

  const imageWidth = Number.isFinite(mapping.imageWidth) && mapping.imageWidth > 0 ? mapping.imageWidth : cropWidth;
  const imageHeight = Number.isFinite(mapping.imageHeight) && mapping.imageHeight > 0 ? mapping.imageHeight : cropHeight;

  if (!Number.isFinite(imageWidth) || imageWidth <= 0 || !Number.isFinite(imageHeight) || imageHeight <= 0) {
    throw new Error('INVALID_MAPPING: positive imageWidth/imageHeight or cropWidth/cropHeight required');
  }

  const scaleX = Number.isFinite(mapping.scaleX) && mapping.scaleX > 0 ? mapping.scaleX : cropWidth / imageWidth;
  const scaleY = Number.isFinite(mapping.scaleY) && mapping.scaleY > 0 ? mapping.scaleY : cropHeight / imageHeight;

  const rawX = cropX + ix * scaleX;
  const rawY = cropY + iy * scaleY;

  let x = Math.round(rawX);
  let y = Math.round(rawY);
  let clamped = false;

  if (mapping.clampToWindow !== false && win && win.width > 0 && win.height > 0) {
    const cx = clamp(x, win.x, win.x + win.width - 1);
    const cy = clamp(y, win.y, win.y + win.height - 1);
    if (cx !== x || cy !== y) clamped = true;
    x = cx;
    y = cy;
  }

  const screenW = Number.isFinite(mapping.screenWidth) && mapping.screenWidth > 0 ? mapping.screenWidth : screen?.width;
  const screenH = Number.isFinite(mapping.screenHeight) && mapping.screenHeight > 0 ? mapping.screenHeight : screen?.height;
  if (Number.isFinite(screenW) && screenW > 0 && Number.isFinite(screenH) && screenH > 0) {
    const cx = clamp(x, 0, screenW - 1);
    const cy = clamp(y, 0, screenH - 1);
    if (cx !== x || cy !== y) clamped = true;
    x = cx;
    y = cy;
  } else if (x < 0 || y < 0) {
    x = Math.max(0, x);
    y = Math.max(0, y);
    clamped = true;
  }

  return { x, y, rawX, rawY, clamped, scaleX, scaleY };
}

export function formatRilSummary(action) {
  if (!action || typeof action !== 'object') return 'none';
  if (COORD_VERBS.has(action.type)) return `${action.type}!${action.x},${action.y}`;
  if (DRAG_VERBS.has(action.type)) return `${action.type}!${action.x},${action.y},${action.toX},${action.toY}`;
  if (PATH_VERBS.has(action.type)) {
    const pts = Array.isArray(action.points) ? action.points : [];
    const flat = pts.slice(0, 6).map(p => `${p.x},${p.y}`).join(',');
    return pts.length > 6 ? `path!${flat},...(${pts.length}pts)` : `path!${flat}`;
  }
  if (action.type === 'type') return `type!${JSON.stringify(String(action.text ?? '').slice(0, 40))}`;
  if (action.type === 'key') return `key!${action.key}`;
  if (action.type === 'scroll') return `scroll!${action.dy}`;
  if (action.type === 'wait') return `wait!${action.ms}`;
  if (action.type === 'done' || action.type === 'fail') return `${action.type}!${JSON.stringify(String(action.reason ?? '').slice(0, 60))}`;
  return String(action.type || 'unknown');
}
