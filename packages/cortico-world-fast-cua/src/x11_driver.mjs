import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  DEFAULT_DISPLAY,
  DEFAULT_GRID_STEP_PX,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_MAX_FRAME_WIDTH,
  DEFAULT_MIN_WINDOW_HEIGHT,
  DEFAULT_MIN_WINDOW_WIDTH,
  DEFAULT_ROI_MAX_HEIGHT,
  validateDebugDir,
  validateDisplay,
} from './config.mjs';
import { COORD_VERBS, DRAG_VERBS, PATH_VERBS } from './ril.mjs';

export const REQUIRED_TOOLS = Object.freeze(['scrot', 'xdotool', 'xwininfo', 'ffmpeg']);
export const OPTIONAL_TOOLS = Object.freeze(['xclip']);
export const DEFAULT_CLIPBOARD_TIMEOUT_MS = 2000;

const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]/;

export function needsClipboardType(text) {
  return NON_PRINTABLE_ASCII_RE.test(String(text ?? ''));
}

export function writeClipboardXclip(text, {
  display = DEFAULT_DISPLAY,
  timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
  signal,
  spawnImpl = spawn,
} = {}) {
  const validDisplay = validateDisplay(display);
  const clampedTimeoutMs = Math.min(10000, Math.max(100, Math.round(Number(timeoutMs) || DEFAULT_CLIPBOARD_TIMEOUT_MS)));
  const payload = String(text ?? '');

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('ABORTED'));
      return;
    }

    let settled = false;
    let child = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const killChild = () => {
      try {
        if (child && !child.killed) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore kill errors
      }
    };

    const onAbort = () => {
      killChild();
      finishErr(signal.reason || new Error('ABORTED'));
    };

    try {
      child = spawnImpl('xclip', ['-selection', 'clipboard', '-in'], {
        env: { ...process.env, DISPLAY: validDisplay },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch (err) {
      finishErr(err);
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      killChild();
      finishErr(new Error(`XCLIP_TIMEOUT: xclip timed out after ${clampedTimeoutMs}ms`));
    }, clampedTimeoutMs);

    child.on('error', (err) => {
      finishErr(err);
    });

    // Settle on 'exit' (not 'close') and ignore stdout/stderr pipes so xclip's
    // forked background clipboard-owner child cannot hang the parent process.
    child.on('exit', (code, exitSignal) => {
      if (code === 0) {
        finishOk();
        return;
      }
      finishErr(new Error(`XCLIP_EXIT_${code ?? exitSignal ?? 'UNKNOWN'}: xclip exited unsuccessfully`));
    });

    if (child.stdin) {
      child.stdin.on('error', (err) => {
        if (err?.code === 'EPIPE') return;
        finishErr(err);
      });
      try {
        child.stdin.end(payload, 'utf8');
      } catch (err) {
        finishErr(err);
      }
    } else {
      finishErr(new Error('XCLIP_NO_STDIN: xclip stdin pipe unavailable'));
    }
  });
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

export function qualityToFfmpegQscale(jpegQuality = DEFAULT_JPEG_QUALITY) {
  const q = Math.min(100, Math.max(20, Number(jpegQuality) || DEFAULT_JPEG_QUALITY));
  return Math.min(18, Math.max(2, Math.round(2 + ((100 - q) / 80) * 14)));
}

export function computeUpscaleTarget(
  srcW,
  srcH,
  maxWidth = DEFAULT_MAX_FRAME_WIDTH,
  maxHeight = DEFAULT_ROI_MAX_HEIGHT,
) {
  const clampedMaxW = Math.min(1920, Math.max(256, Math.round(Number(maxWidth) || DEFAULT_MAX_FRAME_WIDTH)));
  const clampedMaxH = Math.min(1920, Math.max(256, Math.round(Number(maxHeight) || DEFAULT_ROI_MAX_HEIGHT)));
  const safeSrcW = Math.max(1, Number(srcW) || clampedMaxW);
  const safeSrcH = Math.max(1, Number(srcH) || clampedMaxH);
  const scaleW = clampedMaxW / safeSrcW;
  const scaleH = clampedMaxH / safeSrcH;
  const scale = Math.min(scaleW, scaleH);
  const widthLimited = scaleW <= scaleH;
  const targetW = widthLimited
    ? clampedMaxW
    : Math.max(2, Math.round((safeSrcW * scale) / 2) * 2);
  const targetH = widthLimited
    ? Math.max(2, Math.round((safeSrcH * scale) / 2) * 2)
    : clampedMaxH;
  const filter = widthLimited
    ? `scale=${clampedMaxW}:-2:flags=lanczos`
    : `scale=-2:${clampedMaxH}:flags=lanczos`;
  return {
    clampedMaxW,
    clampedMaxH,
    scale,
    widthLimited,
    targetW,
    targetH,
    filter,
  };
}

export function sanitizeRunId(runId) {
  const raw = typeof runId === 'string' ? runId : String(runId ?? '');
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return cleaned || 'run';
}

export function buildCrosshairFilter(x, y, imageWidth, imageHeight) {
  const wNum = Number(imageWidth);
  const hNum = Number(imageHeight);
  if (
    imageWidth === null || imageWidth === undefined || typeof imageWidth === 'boolean' ||
    imageHeight === null || imageHeight === undefined || typeof imageHeight === 'boolean' ||
    !Number.isFinite(wNum) || !Number.isFinite(hNum) || wNum < 1 || hNum < 1
  ) {
    throw new Error(`INVALID_IMAGE_SIZE: positive finite imageWidth/imageHeight required; got ${imageWidth}x${imageHeight}`);
  }
  const xNum = Number(x);
  const yNum = Number(y);
  if (
    x === null || x === undefined || typeof x === 'boolean' || x === '' ||
    y === null || y === undefined || typeof y === 'boolean' || y === '' ||
    !Number.isFinite(xNum) || !Number.isFinite(yNum)
  ) {
    throw new Error(`INVALID_COORD: x and y must be finite numbers; got (${x}, ${y})`);
  }

  const w = Math.max(1, Math.round(wNum));
  const h = Math.max(1, Math.round(hNum));
  const cx = Math.min(w - 1, Math.max(0, Math.round(xNum)));
  const cy = Math.min(h - 1, Math.max(0, Math.round(yNum)));

  const hThick = Math.min(2, h);
  const hY = Math.min(h - hThick, Math.max(0, cy - Math.floor(hThick / 2)));

  const vThick = Math.min(2, w);
  const vX = Math.min(w - vThick, Math.max(0, cx - Math.floor(vThick / 2)));

  const boxHalf = 12;
  const boxLeft = Math.max(0, cx - boxHalf);
  const boxTop = Math.max(0, cy - boxHalf);
  const boxRight = Math.min(w, cx + boxHalf);
  const boxBottom = Math.min(h, cy + boxHalf);
  const boxW = Math.max(1, boxRight - boxLeft);
  const boxH = Math.max(1, boxBottom - boxTop);
  const boxT = Math.min(2, boxW, boxH);

  return [
    `drawbox=x=0:y=${hY}:w=${w}:h=${hThick}:color=red@0.85:t=fill`,
    `drawbox=x=${vX}:y=0:w=${vThick}:h=${h}:color=red@0.85:t=fill`,
    `drawbox=x=${boxLeft}:y=${boxTop}:w=${boxW}:h=${boxH}:color=yellow@0.95:t=${boxT}`,
  ].join(',');
}

const DEFAULT_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
];

function resolveOverlayFontFile() {
  for (const p of DEFAULT_FONT_CANDIDATES) {
    try {
      if (existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return '';
}

export function resolveRoiCrop(roi, baseCrop = null, screenGeom = null) {
  if (!roi || typeof roi !== 'object') return null;
  const rx = Number(roi.x);
  const ry = Number(roi.y);
  const rw = Number(roi.width ?? roi.w);
  const rh = Number(roi.height ?? roi.h);
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh) || rw < 8 || rh < 8) {
    return null;
  }
  const originX = baseCrop ? baseCrop.x : 0;
  const originY = baseCrop ? baseCrop.y : 0;
  const boundX = originX;
  const boundY = originY;
  const boundW = baseCrop ? baseCrop.width : (Number(screenGeom?.width) || 0);
  const boundH = baseCrop ? baseCrop.height : (Number(screenGeom?.height) || 0);
  let x = Math.round(originX + rx);
  let y = Math.round(originY + ry);
  let w = Math.round(rw);
  let h = Math.round(rh);
  if (boundW > 0 && boundH > 0) {
    const minX = boundX;
    const minY = boundY;
    const maxX = boundX + boundW;
    const maxY = boundY + boundH;
    const x1 = Math.max(minX, Math.min(maxX - 1, x));
    const y1 = Math.max(minY, Math.min(maxY - 1, y));
    const x2 = Math.max(x1 + 1, Math.min(maxX, x + w));
    const y2 = Math.max(y1 + 1, Math.min(maxY, y + h));
    x = x1;
    y = y1;
    w = x2 - x1;
    h = y2 - y1;
  }
  if (w < 8 || h < 8) return null;
  return { x, y, width: w, height: h };
}

function evalCatmullRom(p0, p1, p2, p3, t) {
  const d01 = Math.pow(Math.max(1e-3, Math.hypot(p1.x - p0.x, p1.y - p0.y)), 0.5);
  const d12 = Math.pow(Math.max(1e-3, Math.hypot(p2.x - p1.x, p2.y - p1.y)), 0.5);
  const d23 = Math.pow(Math.max(1e-3, Math.hypot(p3.x - p2.x, p3.y - p2.y)), 0.5);
  const t0 = 0;
  const t1 = t0 + d01;
  const t2 = t1 + d12;
  const t3 = t2 + d23;
  const u = t1 + t * (t2 - t1);
  const lerpPt = (a, b, ta, tb) => {
    const denom = tb - ta;
    if (Math.abs(denom) < 1e-6) return { x: a.x, y: a.y };
    const w1 = (tb - u) / denom;
    const w2 = (u - ta) / denom;
    return { x: w1 * a.x + w2 * b.x, y: w1 * a.y + w2 * b.y };
  };
  const A1 = lerpPt(p0, p1, t0, t1);
  const A2 = lerpPt(p1, p2, t1, t2);
  const A3 = lerpPt(p2, p3, t2, t3);
  const B1 = lerpPt(A1, A2, t0, t2);
  const B2 = lerpPt(A2, A3, t1, t3);
  return lerpPt(B1, B2, t1, t2);
}

export function sampleSmoothPath(pts) {
  if (!Array.isArray(pts) || pts.length < 2) return pts || [];
  const out = [{ x: Math.round(pts[0].x), y: Math.round(pts[0].y) }];
  const pushUnique = (x, y) => {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const prev = out[out.length - 1];
    if (prev.x !== rx || prev.y !== ry) out.push({ x: rx, y: ry });
  };
  for (let seg = 0; seg < pts.length - 1; seg++) {
    const p0 = pts[Math.max(0, seg - 1)];
    const p1 = pts[seg];
    const p2 = pts[seg + 1];
    const p3 = pts[Math.min(pts.length - 1, seg + 2)];
    const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const steps = Math.min(20, Math.max(2, Math.round(dist / 7)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      if (pts.length === 2 || i === steps) {
        pushUnique(p1.x + (p2.x - p1.x) * t, p1.y + (p2.y - p1.y) * t);
      } else {
        const q = evalCatmullRom(p0, p1, p2, p3, t);
        pushUnique(q.x, q.y);
      }
    }
  }
  const last = pts[pts.length - 1];
  pushUnique(last.x, last.y);
  return out;
}
export function buildGridOverlayFilter(imageWidth, imageHeight, {
  gridStepPx = DEFAULT_GRID_STEP_PX,
  gridOverlay = true,
  lastAction = null,
} = {}) {
  const w = Math.max(1, Math.round(Number(imageWidth) || 0));
  const h = Math.max(1, Math.round(Number(imageHeight) || 0));
  const step = Math.min(400, Math.max(40, Math.round(Number(gridStepPx) || DEFAULT_GRID_STEP_PX)));
  const parts = [];

  if (gridOverlay) {
    parts.push(`drawgrid=w=${step}:h=${step}:t=1:c=cyan@0.32`);
    const fontFile = resolveOverlayFontFile();
    const fontArg = fontFile ? `fontfile=${fontFile}:` : '';
    if (w > 1 && h > 1) {
      parts.push(`drawtext=${fontArg}text='0':x=2:y=2:fontsize=11:fontcolor=cyan@0.95:box=1:boxcolor=black@0.6:boxborderw=1`);
      for (let x = step; x <= w - 44; x += step) {
        parts.push(`drawtext=${fontArg}text='${x}':x=${x + 2}:y=2:fontsize=11:fontcolor=cyan@0.95:box=1:boxcolor=black@0.6:boxborderw=1`);
      }
      for (let y = step; y <= h - 16; y += step) {
        parts.push(`drawtext=${fontArg}text='${y}':x=2:y=${y + 2}:fontsize=11:fontcolor=cyan@0.95:box=1:boxcolor=black@0.6:boxborderw=1`);
      }
    }
  }

  if (lastAction && typeof lastAction === 'object' && w > 1 && h > 1) {
    const clampBox = (cx, cy, half, color) => {
      const x0 = Math.min(w - 1, Math.max(0, Math.round(cx) - half));
      const y0 = Math.min(h - 1, Math.max(0, Math.round(cy) - half));
      const bw = Math.max(1, Math.min(w - x0, half * 2 + 1));
      const bh = Math.max(1, Math.min(h - y0, half * 2 + 1));
      return `drawbox=x=${x0}:y=${y0}:w=${bw}:h=${bh}:color=${color}:t=2`;
    };
    if (COORD_VERBS.has(lastAction.type) && Number.isFinite(Number(lastAction.x)) && Number.isFinite(Number(lastAction.y))) {
      parts.push(clampBox(Number(lastAction.x), Number(lastAction.y), 8, 'magenta@0.95'));
    } else if (
      (DRAG_VERBS.has(lastAction.type) || PATH_VERBS.has(lastAction.type)) &&
      Number.isFinite(Number(lastAction.x)) && Number.isFinite(Number(lastAction.y)) &&
      Number.isFinite(Number(lastAction.toX)) && Number.isFinite(Number(lastAction.toY))
    ) {
      parts.push(clampBox(Number(lastAction.x), Number(lastAction.y), 6, 'lime@0.95'));
      parts.push(clampBox(Number(lastAction.toX), Number(lastAction.toY), 6, 'red@0.95'));
    }
  }

  return parts.join(',');
}

export function readJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 1;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > buf.length) break;
    // Baseline/Extended/Progressive SOF markers
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = buf.readUInt16BE(offset + 5);
      const width = buf.readUInt16BE(offset + 7);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += 2 + segLen;
  }
  return null;
}

export function parseRootScreenSize(output) {
  if (typeof output !== 'string' || !output) return null;
  const wMatch = output.match(/^\s*Width:\s*(\d+)/m);
  const hMatch = output.match(/^\s*Height:\s*(\d+)/m);
  if (wMatch && hMatch) {
    const width = Number(wMatch[1]);
    const height = Number(hMatch[1]);
    if (width > 0 && height > 0) return { width, height };
  }
  const treeRootMatch = output.match(/\(the root window\)[^\n]*\n\s*(\d+)x(\d+)\+0\+0/m);
  if (treeRootMatch) {
    return { width: Number(treeRootMatch[1]), height: Number(treeRootMatch[2]) };
  }
  return null;
}

const TREE_LINE_ABS_RE = /^\s*(0x[0-9a-fA-F]+)\s+"([^"]*)"\s*:\s*\(([^)]*)\)\s+(\d+)x(\d+)([+-]\d+)([+-]\d+)\s+([+-]\d+)([+-]\d+)/;
const TREE_LINE_REL_RE = /^\s*(0x[0-9a-fA-F]+)\s+"([^"]*)"\s*:\s*\(([^)]*)\)\s+(\d+)x(\d+)([+-]\d+)([+-]\d+)/;
const WINDOW_ID_RE = /^0x[0-9a-fA-F]+$/;

function resolveMinDim(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

export function validateWindowId(windowId) {
  if (typeof windowId !== 'string' || !WINDOW_ID_RE.test(windowId)) {
    throw new Error(`INVALID_WINDOW_ID: expected hex X11 window id like 0x4000016; got ${String(windowId ?? '')}`);
  }
  return windowId;
}

export function parseWindowTree(output, titlePattern = 'QQ', options = {}) {
  if (typeof output !== 'string' || !output) return [];
  const minWidth = resolveMinDim(options?.minWidth, DEFAULT_MIN_WINDOW_WIDTH);
  const minHeight = resolveMinDim(options?.minHeight, DEFAULT_MIN_WINDOW_HEIGHT);
  const matcher = titlePattern instanceof RegExp
    ? titlePattern
    : new RegExp(String(titlePattern || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

  const results = [];
  for (const line of output.split(/\r?\n/)) {
    let m = line.match(TREE_LINE_ABS_RE);
    let id;
    let title;
    let wmClass;
    let width;
    let height;
    let x;
    let y;
    if (m) {
      id = m[1];
      title = m[2];
      wmClass = m[3];
      width = Number(m[4]);
      height = Number(m[5]);
      x = Number(m[8]);
      y = Number(m[9]);
    } else {
      m = line.match(TREE_LINE_REL_RE);
      if (!m) continue;
      id = m[1];
      title = m[2];
      wmClass = m[3];
      width = Number(m[4]);
      height = Number(m[5]);
      x = Number(m[6]);
      y = Number(m[7]);
    }
    if (width < minWidth || height < minHeight) continue;
    if (titlePattern && !matcher.test(title) && !matcher.test(wmClass)) continue;
    results.push({ id, title, wmClass, x, y, width, height, area: width * height });
  }
  results.sort((a, b) => b.area - a.area);
  return results;
}

export function buildXdotoolArgs(action) {
  if (!action || typeof action !== 'object') {
    throw new Error('INVALID_ACTION: action object required');
  }
  const checkCoord = (v, name) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < 0 || n > 16384) {
      throw new Error(`INVALID_COORD: ${name} must be a non-negative integer <= 16384; got ${v}`);
    }
    return String(n);
  };

  switch (action.type) {
    case 'click':
      return ['mousemove', checkCoord(action.x, 'x'), checkCoord(action.y, 'y'), 'sleep', '0.03', 'click', '1'];
    case 'dblclick':
      return ['mousemove', checkCoord(action.x, 'x'), checkCoord(action.y, 'y'), 'sleep', '0.03', 'click', '--repeat', '2', '--delay', '60', '1'];
    case 'rightclick':
      return ['mousemove', checkCoord(action.x, 'x'), checkCoord(action.y, 'y'), 'sleep', '0.03', 'click', '3'];
    case 'move':
      return ['mousemove', checkCoord(action.x, 'x'), checkCoord(action.y, 'y')];
    case 'drag': {
      const x1 = Number(checkCoord(action.x, 'x'));
      const y1 = Number(checkCoord(action.y, 'y'));
      const x2 = Number(checkCoord(action.toX ?? action.to_x, 'toX'));
      const y2 = Number(checkCoord(action.toY ?? action.to_y, 'toY'));
      const dist = Math.hypot(x2 - x1, y2 - y1);
      const steps = Math.min(20, Math.max(2, Math.round(dist / 18)));
      const args = ['mousemove', String(x1), String(y1), 'sleep', '0.02', 'mousedown', '1', 'sleep', '0.02'];
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const ix = Math.round(x1 + (x2 - x1) * t);
        const iy = Math.round(y1 + (y2 - y1) * t);
        args.push('mousemove', String(ix), String(iy), 'sleep', '0.012');
      }
      args.push('mouseup', '1');
      return args;
    }
    case 'path': {
      const rawPts = Array.isArray(action.points) ? action.points : [];
      if (rawPts.length < 2) {
        throw new Error('INVALID_PATH: at least 2 points required');
      }
      const pts = rawPts.map((p, idx) => ({
        x: Number(checkCoord(p?.x, `points[${idx}].x`)),
        y: Number(checkCoord(p?.y, `points[${idx}].y`)),
      }));
      const sampled = sampleSmoothPath(pts);
      const args = ['mousemove', String(sampled[0].x), String(sampled[0].y), 'sleep', '0.02', 'mousedown', '1', 'sleep', '0.015'];
      for (let i = 1; i < sampled.length; i++) {
        args.push('mousemove', String(sampled[i].x), String(sampled[i].y), 'sleep', '0.012');
      }
      args.push('mouseup', '1');
      return args;
    }
    case 'type':
      return ['type', '--delay', '12', '--clearmodifiers', '--', String(action.text ?? '')];
    case 'key': {
      const k = String(action.key ?? '');
      if (!/^[A-Za-z0-9_+\-]+$/.test(k) || k.startsWith('-')) {
        throw new Error(`INVALID_KEY: invalid key token ${k}`);
      }
      return ['key', '--clearmodifiers', k];
    }
    case 'scroll': {
      const dy = Math.round(Number(action.dy));
      if (!Number.isFinite(dy) || dy === 0) return null;
      const count = Math.min(100, Math.abs(dy));
      // Positive dy scrolls down (button 5); negative dy scrolls up (button 4).
      const button = dy > 0 ? '5' : '4';
      return ['click', '--repeat', String(count), '--delay', '20', button];
    }
    case 'wait':
    case 'done':
    case 'fail':
      return null;
    default:
      throw new Error(`UNKNOWN_ACTION_TYPE: ${action.type}`);
  }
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

function clampCropBox(windowGeom, screenGeom) {
  if (!windowGeom || windowGeom.width <= 0 || windowGeom.height <= 0) {
    return null;
  }
  let x = Math.round(windowGeom.x);
  let y = Math.round(windowGeom.y);
  let w = Math.round(windowGeom.width);
  let h = Math.round(windowGeom.height);
  if (x < 0) {
    w += x;
    x = 0;
  }
  if (y < 0) {
    h += y;
    y = 0;
  }
  if (screenGeom?.width > 0 && screenGeom?.height > 0) {
    if (x >= screenGeom.width || y >= screenGeom.height) return null;
    w = Math.min(w, screenGeom.width - x);
    h = Math.min(h, screenGeom.height - y);
  }
  if (w < 2 || h < 2) return null;
  return { x, y, width: w, height: h };
}

export async function annotateFrameWithFfmpeg({
  frameBase64,
  action = null,
  imageWidth,
  imageHeight,
  step = 0,
  runId = 'run',
  debugDir = '',
  jpegQuality = DEFAULT_JPEG_QUALITY,
  execFileImpl = defaultExecFileImpl,
  tempDir = tmpdir(),
  commandTimeoutMs = 8000,
  display = undefined,
} = {}) {
  const validatedDir = validateDebugDir(debugDir);
  const baseDebugDir = resolve(validatedDir || join(tmpdir(), 'fast-cua-debug'));
  const safeRunId = sanitizeRunId(runId);
  const stepNum = Number.isFinite(Number(step)) && Number(step) >= 0 ? Math.min(999, Math.round(Number(step))) : 0;
  const safeStep = String(stepNum).padStart(2, '0');
  const safeType = String(action?.type || 'frame').replace(/[^A-Za-z0-9_-]/g, '').toLowerCase().slice(0, 24) || 'frame';

  const runDir = resolve(baseDebugDir, safeRunId);
  const outPath = resolve(runDir, `step-${safeStep}-${safeType}.jpg`);
  const rel = relative(baseDebugDir, outPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('INVALID_DEBUG_PATH: output path escapes debugDir');
  }

  const rawBuf = Buffer.from(typeof frameBase64 === 'string' ? frameBase64 : '', 'base64');
  if (rawBuf.length === 0) {
    return { ok: false, path: null, annotated: false, bytes: 0, fallbackReason: 'empty_frame' };
  }

  const writeRawFallback = (fallbackReason) => {
    try {
      mkdirSync(runDir, { recursive: true });
      writeFileSync(outPath, rawBuf);
      return {
        ok: true,
        path: outPath,
        annotated: false,
        bytes: rawBuf.length,
        ...(fallbackReason ? { fallbackReason: String(fallbackReason).slice(0, 200) } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        path: null,
        annotated: false,
        bytes: 0,
        fallbackReason: String(err?.message || fallbackReason || 'write_failed').slice(0, 200),
      };
    }
  };

  const hasCoords = Boolean(
    action &&
    (COORD_VERBS.has(action.type) || DRAG_VERBS.has(action.type) || PATH_VERBS.has(action.type)) &&
    action.x !== null && action.x !== undefined && typeof action.x !== 'boolean' && action.x !== '' &&
    action.y !== null && action.y !== undefined && typeof action.y !== 'boolean' && action.y !== '' &&
    Number.isFinite(Number(action.x)) &&
    Number.isFinite(Number(action.y)),
  );

  if (!hasCoords) {
    return writeRawFallback(null);
  }

  let effectiveW = Number(imageWidth);
  let effectiveH = Number(imageHeight);
  if (!Number.isFinite(effectiveW) || effectiveW < 1 || !Number.isFinite(effectiveH) || effectiveH < 1) {
    const dims = readJpegDimensions(rawBuf);
    if (dims) {
      effectiveW = dims.width;
      effectiveH = dims.height;
    }
  }
  if (!Number.isFinite(effectiveW) || effectiveW < 1 || !Number.isFinite(effectiveH) || effectiveH < 1) {
    return writeRawFallback('missing_dimensions');
  }

  let crosshairFilter;
  try {
    crosshairFilter = buildCrosshairFilter(action.x, action.y, effectiveW, effectiveH);
    if ((DRAG_VERBS.has(action.type) || PATH_VERBS.has(action.type)) && Number.isFinite(Number(action.toX)) && Number.isFinite(Number(action.toY))) {
      const endFilter = buildGridOverlayFilter(effectiveW, effectiveH, { gridOverlay: false, lastAction: action });
      if (endFilter) crosshairFilter = `${crosshairFilter},${endFilter}`;
    }
  } catch (err) {
    return writeRawFallback(err?.message || 'invalid_coord');
  }

  const token = randomBytes(6).toString('hex');
  const tmpInputPath = join(tempDir, `fast-cua-debug-in-${token}.jpg`);
  const qv = qualityToFfmpegQscale(jpegQuality);

  try {
    mkdirSync(runDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(tmpInputPath, rawBuf);
    const execOpts = { timeout: commandTimeoutMs };
    if (display) {
      execOpts.env = { ...process.env, DISPLAY: validateDisplay(display) };
    }
    await execFileImpl(
      'ffmpeg',
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpInputPath, '-vf', crosshairFilter, '-frames:v', '1', '-q:v', String(qv), outPath],
      execOpts,
    );
    if (!existsSync(outPath)) {
      return writeRawFallback('ffmpeg_no_output');
    }
    const bytes = statSync(outPath).size;
    if (bytes <= 0) {
      return writeRawFallback('ffmpeg_empty_output');
    }
    return { ok: true, path: outPath, annotated: true, bytes };
  } catch (err) {
    return writeRawFallback(err?.message || 'ffmpeg_failed');
  } finally {
    try { rmSync(tmpInputPath, { force: true }); } catch { /* ignore */ }
  }
}

export function createX11Driver(options = {}) {
  const defaultDisplay = validateDisplay(options.display || DEFAULT_DISPLAY);
  const execFileImpl = options.execFileImpl || defaultExecFileImpl;
  const commandTimeoutMs = Math.min(30000, Math.max(500, Math.round(Number(options.commandTimeoutMs) || 8000)));
  const clipboardTimeoutMs = Math.min(10000, Math.max(100, Math.round(Number(options.clipboardTimeoutMs) || DEFAULT_CLIPBOARD_TIMEOUT_MS)));
  const clipboardWriter = options.clipboardWriter || (
    (text, opts = {}) => writeClipboardXclip(text, {
      display: opts.display ?? defaultDisplay,
      timeoutMs: opts.timeoutMs ?? clipboardTimeoutMs,
      signal: opts.signal,
    })
  );
  const tempBaseDir = options.tempDir || tmpdir();

  async function runCmd(cmd, args, { display = defaultDisplay, timeout = commandTimeoutMs } = {}) {
    const validDisplay = validateDisplay(display);
    return execFileImpl(cmd, args, {
      timeout,
      env: { ...process.env, DISPLAY: validDisplay },
    });
  }

  async function probeCapabilities() {
    const tools = {};
    const paths = {};
    const missing = [];
    for (const bin of REQUIRED_TOOLS) {
      try {
        const res = await execFileImpl('which', [bin], { timeout: Math.min(commandTimeoutMs, 3000) });
        const resolved = String(res?.stdout ?? '').trim().split(/\r?\n/)[0] || '';
        const ok = Boolean(resolved);
        tools[bin] = ok;
        paths[bin] = ok ? resolved : null;
        if (!ok) missing.push(bin);
      } catch {
        tools[bin] = false;
        paths[bin] = null;
        missing.push(bin);
      }
    }
    for (const bin of OPTIONAL_TOOLS) {
      try {
        const res = await execFileImpl('which', [bin], { timeout: Math.min(commandTimeoutMs, 3000) });
        const resolved = String(res?.stdout ?? '').trim().split(/\r?\n/)[0] || '';
        const ok = Boolean(resolved);
        tools[bin] = ok;
        paths[bin] = ok ? resolved : null;
      } catch {
        tools[bin] = false;
        paths[bin] = null;
      }
    }
    return { ok: missing.length === 0, tools, paths, missing };
  }

  async function getScreenGeometry({ display = defaultDisplay } = {}) {
    try {
      const res = await runCmd('xwininfo', ['-root'], { display });
      return parseRootScreenSize(String(res?.stdout ?? ''));
    } catch {
      return null;
    }
  }

  async function probeWindowState(
    titlePattern = 'QQ',
    {
      display = defaultDisplay,
      minWidth = DEFAULT_MIN_WINDOW_WIDTH,
      minHeight = DEFAULT_MIN_WINDOW_HEIGHT,
    } = {},
  ) {
    const res = await runCmd('xwininfo', ['-root', '-tree'], { display });
    const treeOut = String(res?.stdout ?? '');
    const candidates = parseWindowTree(treeOut, titlePattern, { minWidth, minHeight });
    if (candidates.length === 0) {
      return { viewable: null, hidden: null, candidatesCount: 0 };
    }

    let viewable = null;
    let hidden = null;
    let firstProbeErrorCand = null;
    let sawExplicitNonViewable = false;

    for (const cand of candidates) {
      try {
        const info = await runCmd('xwininfo', ['-id', cand.id], { display });
        const text = String(info?.stdout ?? '');
        const mapMatch = text.match(/Map State:\s*(\S+)/i);
        if (!mapMatch || mapMatch[1] === 'IsViewable') {
          viewable = { ...cand, mapState: mapMatch ? mapMatch[1] : 'unknown' };
          break;
        }
        sawExplicitNonViewable = true;
        if (!hidden) {
          hidden = { ...cand, mapState: mapMatch[1] };
        }
      } catch {
        if (!firstProbeErrorCand) {
          firstProbeErrorCand = { ...cand, mapState: 'unknown' };
        }
      }
    }

    if (!viewable && !sawExplicitNonViewable && firstProbeErrorCand) {
      viewable = firstProbeErrorCand;
    }

    return {
      viewable,
      hidden,
      candidatesCount: candidates.length,
    };
  }

  async function findWindowGeometry(
    titlePattern = 'QQ',
    {
      display = defaultDisplay,
      checkViewable = true,
      minWidth = DEFAULT_MIN_WINDOW_WIDTH,
      minHeight = DEFAULT_MIN_WINDOW_HEIGHT,
    } = {},
  ) {
    if (!checkViewable) {
      const res = await runCmd('xwininfo', ['-root', '-tree'], { display });
      const candidates = parseWindowTree(String(res?.stdout ?? ''), titlePattern, { minWidth, minHeight });
      return candidates.length > 0 ? candidates[0] : null;
    }
    const state = await probeWindowState(titlePattern, { display, minWidth, minHeight });
    return state.viewable;
  }

  async function activateWindow(windowId, { display = defaultDisplay, dryRun = false, settleMs = 180, signal } = {}) {
    const t0 = Date.now();
    const validDisplay = validateDisplay(display);
    const validWindowId = validateWindowId(windowId);
    const args = ['windowactivate', validWindowId];
    const fallbackArgs = ['windowmap', validWindowId, 'windowraise', validWindowId];

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        executed: false,
        command: 'xdotool',
        args,
      };
    }

    if (signal?.aborted) {
      throw (signal.reason || new Error('ABORTED'));
    }

    let usedArgs = args;
    let method = 'windowactivate';
    let fallbackReason = null;
    try {
      await runCmd('xdotool', args, { display: validDisplay });
    } catch (primaryErr) {
      if (signal?.aborted) {
        throw (signal.reason || primaryErr);
      }
      fallbackReason = String(primaryErr?.message || primaryErr).slice(0, 200);
      usedArgs = fallbackArgs;
      method = 'windowmap_raise_fallback';
      try {
        await runCmd('xdotool', fallbackArgs, { display: validDisplay });
      } catch (fallbackErr) {
        const fallbackMsg = String(fallbackErr?.message || fallbackErr).slice(0, 200);
        const err = new Error(`WINDOW_ACTIVATE_FAILED: primary=${fallbackReason}; fallback=${fallbackMsg}`);
        err.cause = fallbackErr;
        throw err;
      }
    }

    const clampedSettleMs = Math.min(10000, Math.max(0, Math.round(Number(settleMs) || 0)));
    await abortableSleep(clampedSettleMs, signal);

    return {
      ok: true,
      dryRun: false,
      executed: true,
      command: 'xdotool',
      args: usedArgs,
      method,
      ...(fallbackReason ? { fallbackReason } : {}),
      windowId: validWindowId,
      settleMs: clampedSettleMs,
      actMs: Date.now() - t0,
    };
  }

  async function captureFrame({
    display = defaultDisplay,
    windowGeom = null,
    screenGeom = null,
    roi = null,
    upscale = undefined,
    maxWidth = DEFAULT_MAX_FRAME_WIDTH,
    maxHeight = undefined,
    jpegQuality = DEFAULT_JPEG_QUALITY,
    outPath = '',
    keepFile = false,
    gridOverlay = false,
    gridStepPx = DEFAULT_GRID_STEP_PX,
    markLastAction = false,
    lastAction = null,
  } = {}) {
    const t0 = Date.now();
    const validDisplay = validateDisplay(display);
    const effectiveScreen = screenGeom || await getScreenGeometry({ display: validDisplay });
    const baseCrop = clampCropBox(windowGeom, effectiveScreen);
    const roiCrop = roi ? resolveRoiCrop(roi, baseCrop, effectiveScreen) : null;
    const crop = roiCrop || baseCrop;
    const shouldUpscale = Boolean(upscale === true || (roiCrop && upscale !== false));

    const token = randomBytes(6).toString('hex');
    const rawPngPath = join(tempBaseDir, `fast-cua-raw-${token}.png`);
    const targetJpegPath = outPath || join(tempBaseDir, `fast-cua-frame-${token}.jpg`);
    const cleanupJpeg = !outPath && !keepFile;

    try {
      mkdirSync(dirname(targetJpegPath), { recursive: true });
      await runCmd('scrot', ['-z', '-o', '-D', validDisplay, '-F', rawPngPath], { display: validDisplay });

      const clampedMaxW = Math.min(1920, Math.max(256, Math.round(Number(maxWidth) || DEFAULT_MAX_FRAME_WIDTH)));
      const effectiveRoiMaxH = roiCrop
        ? Math.min(1920, Math.max(256, Math.round(Number(maxHeight) || DEFAULT_ROI_MAX_HEIGHT)))
        : Math.min(1920, Math.max(256, Math.round(Number(maxHeight) || clampedMaxW)));
      const srcWForScale = crop ? crop.width : (effectiveScreen?.width || clampedMaxW);
      const srcHForScale = crop ? crop.height : (effectiveScreen?.height || Math.round(clampedMaxW * 0.75));
      const upscalePlan = shouldUpscale
        ? computeUpscaleTarget(srcWForScale, srcHForScale, clampedMaxW, effectiveRoiMaxH)
        : null;
      const baseFilters = [];
      if (crop) {
        baseFilters.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`);
      }
      baseFilters.push(upscalePlan ? upscalePlan.filter : `scale='min(${clampedMaxW},iw)':-2`);
      const qv = qualityToFfmpegQscale(jpegQuality);

      const wantsOverlay = Boolean(gridOverlay || (markLastAction && lastAction));
      let overlayApplied = false;
      if (wantsOverlay) {
        const estScale = srcWForScale > clampedMaxW ? clampedMaxW / srcWForScale : 1;
        const estW = upscalePlan ? upscalePlan.targetW : Math.max(2, Math.round(srcWForScale * estScale));
        const estH = upscalePlan ? upscalePlan.targetH : Math.max(2, Math.round((srcHForScale * estScale) / 2) * 2);
        const overlayFilter = buildGridOverlayFilter(estW, estH, {
          gridOverlay: Boolean(gridOverlay),
          gridStepPx,
          lastAction: markLastAction ? lastAction : null,
        });
        if (overlayFilter) {
          try {
            await runCmd(
              'ffmpeg',
              ['-y', '-hide_banner', '-loglevel', 'error', '-i', rawPngPath, '-vf', [...baseFilters, overlayFilter].join(','), '-frames:v', '1', '-q:v', String(qv), targetJpegPath],
              { display: validDisplay },
            );
            overlayApplied = true;
          } catch {
            overlayApplied = false;
          }
        }
      }

      if (!overlayApplied) {
        await runCmd(
          'ffmpeg',
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', rawPngPath, '-vf', baseFilters.join(','), '-frames:v', '1', '-q:v', String(qv), targetJpegPath],
          { display: validDisplay },
        );
      }
      const buffer = readFileSync(targetJpegPath);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      const dims = readJpegDimensions(buffer);

      const cropX = crop ? crop.x : 0;
      const cropY = crop ? crop.y : 0;
      const cropWidth = crop ? crop.width : (effectiveScreen?.width || dims?.width || clampedMaxW);
      const cropHeight = crop ? crop.height : (effectiveScreen?.height || dims?.height || Math.round(clampedMaxW * 0.75));
      const fallbackPlan = shouldUpscale
        ? computeUpscaleTarget(cropWidth, cropHeight, clampedMaxW, effectiveRoiMaxH)
        : null;
      const fallbackScale = cropWidth > clampedMaxW ? clampedMaxW / cropWidth : 1;
      const imageWidth = dims?.width || (fallbackPlan ? fallbackPlan.targetW : Math.max(2, Math.round(cropWidth * fallbackScale)));
      const imageHeight = dims?.height || (fallbackPlan ? fallbackPlan.targetH : Math.max(2, Math.round(cropHeight * fallbackScale)));

      return {
        ok: true,
        path: cleanupJpeg ? null : targetJpegPath,
        mimeType: 'image/jpeg',
        bytes: buffer.length,
        sha256,
        base64: buffer.toString('base64'),
        imageWidth,
        imageHeight,
        cropX,
        cropY,
        cropWidth,
        cropHeight,
        screenWidth: effectiveScreen?.width ?? null,
        screenHeight: effectiveScreen?.height ?? null,
        windowGeom: windowGeom || null,
        captureMs: Date.now() - t0,
      };
    } finally {
      try { rmSync(rawPngPath, { force: true }); } catch { /* ignore */ }
      if (cleanupJpeg) {
        try { rmSync(targetJpegPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  async function executeAction(action, { display = defaultDisplay, dryRun = false, signal } = {}) {
    signal?.throwIfAborted();
    const t0 = Date.now();
    const validDisplay = validateDisplay(display);
    if (!action || typeof action !== 'object') {
      return { ok: false, errorCode: 'INVALID_ACTION', error: 'Action object required', dryRun: Boolean(dryRun), executed: false, actMs: Date.now() - t0 };
    }

    if (action.type === 'wait') {
      if (!dryRun) {
        await abortableSleep(action.ms, signal);
      }
      return {
        ok: true,
        dryRun: Boolean(dryRun),
        executed: !dryRun,
        command: null,
        args: [],
        action,
        actMs: Date.now() - t0,
      };
    }

    if (action.type === 'type') {
      const text = String(action.text ?? '');
      if (needsClipboardType(text)) {
        const pasteArgs = ['key', '--clearmodifiers', 'ctrl+v'];
        if (dryRun) {
          return {
            ok: true,
            dryRun: true,
            executed: false,
            command: 'xdotool',
            args: pasteArgs,
            plannedArgs: pasteArgs,
            method: 'clipboard_paste',
            clipboardTextLength: text.length,
            action,
            actMs: Date.now() - t0,
          };
        }

        if (signal?.aborted) {
          throw (signal.reason || new Error('ABORTED'));
        }

        let clipboardErr = null;
        try {
          await clipboardWriter(text, {
            display: validDisplay,
            timeoutMs: clipboardTimeoutMs,
            signal,
          });
        } catch (err) {
          if (signal?.aborted) {
            throw (signal.reason || err);
          }
          clipboardErr = err;
        }

        signal?.throwIfAborted();
        if (clipboardErr) {
          const fallbackArgs = buildXdotoolArgs(action);
          await runCmd('xdotool', fallbackArgs, { display: validDisplay });
          return {
            ok: true,
            dryRun: false,
            executed: true,
            command: 'xdotool',
            args: fallbackArgs,
            method: 'xdotool_type_fallback',
            fallbackReason: String(clipboardErr?.message || clipboardErr).slice(0, 200),
            action,
            actMs: Date.now() - t0,
          };
        }

        await runCmd('xdotool', pasteArgs, { display: validDisplay });
        return {
          ok: true,
          dryRun: false,
          executed: true,
          command: 'xdotool',
          args: pasteArgs,
          method: 'clipboard_paste',
          clipboardTextLength: text.length,
          action,
          actMs: Date.now() - t0,
        };
      }
    }

    const args = buildXdotoolArgs(action);
    if (!args) {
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

    const method = action.type === 'type' ? 'xdotool_type' : undefined;

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        executed: false,
        command: 'xdotool',
        args,
        ...(method ? { method } : {}),
        action,
        actMs: Date.now() - t0,
      };
    }

    await runCmd('xdotool', args, { display: validDisplay });
    return {
      ok: true,
      dryRun: false,
      executed: true,
      command: 'xdotool',
      args,
      ...(method ? { method } : {}),
      action,
      actMs: Date.now() - t0,
    };
  }

  async function saveAnnotatedFrame(params = {}) {
    return annotateFrameWithFfmpeg({
      ...params,
      execFileImpl,
      tempDir: tempBaseDir,
      commandTimeoutMs,
      display: defaultDisplay,
    });
  }

  return {
    display: defaultDisplay,
    probeCapabilities,
    getScreenGeometry,
    probeWindowState,
    findWindowGeometry,
    activateWindow,
    captureFrame,
    executeAction,
    saveAnnotatedFrame,
  };
}
