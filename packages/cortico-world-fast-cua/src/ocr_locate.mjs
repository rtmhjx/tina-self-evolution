import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clampCropRect,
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
  parseCropRect,
} from './config.mjs';
import { readJpegDimensions } from './x11_driver.mjs';

export {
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
};

export const DEFAULT_OCR_SCALE = 2;
export const MIN_OCR_SCALE = 1;
export const MAX_OCR_SCALE = 3;
export const DEFAULT_OCR_LANG = 'chi_sim+eng';
export const DEFAULT_OCR_PSM = 11;
export const DEFAULT_MAX_OCR_MATCHES = 10;
export const MAX_OCR_MATCHES = 50;
export const DEFAULT_PPOCR_WORKER_PATH = fileURLToPath(new URL('./ppocr_worker.py', import.meta.url));
export const PPOCR_BACKEND_NAME = 'ppocrv6_cpu';

const MAX_STDERR_CHARS = 1024;
const activePpocrChildren = new Set();
let exitHookRegistered = false;

function ensureExitCleanupHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const child of activePpocrChildren) {
      try {
        if (child && !child.killed) child.kill('SIGKILL');
      } catch {
        // ignore exit cleanup errors
      }
    }
    activePpocrChildren.clear();
  });
}

function clampNum(val, fallback, lo, hi) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function clampInt(val, fallback, lo, hi) {
  return Math.round(clampNum(val, fallback, lo, hi));
}

function appendStderrTail(prev, chunk) {
  const next = prev + String(chunk ?? '');
  return next.length > MAX_STDERR_CHARS ? next.slice(-MAX_STDERR_CHARS) : next;
}

export function createPpocrWorkerClient(options = {}) {
  const pythonPath = typeof options.pythonPath === 'string' && options.pythonPath.trim()
    ? options.pythonPath.trim()
    : DEFAULT_PPOCR_PYTHON;
  const workerScriptPath = typeof options.workerScriptPath === 'string' && options.workerScriptPath.trim()
    ? options.workerScriptPath.trim()
    : DEFAULT_PPOCR_WORKER_PATH;
  const modelDir = typeof options.modelDir === 'string' && options.modelDir.trim()
    ? options.modelDir.trim()
    : DEFAULT_PPOCR_MODEL_DIR;
  const detWidth = clampInt(options.detWidth, DEFAULT_PPOCR_DET_WIDTH, 64, 2048);
  const detHeight = clampInt(options.detHeight, DEFAULT_PPOCR_DET_HEIGHT, 64, 2048);
  const threads = clampInt(options.threads, DEFAULT_PPOCR_THREADS, 1, 16);
  const maxBoxes = clampInt(options.maxBoxes, DEFAULT_PPOCR_MAX_BOXES, 1, 500);
  const detThr = clampNum(options.detThr, DEFAULT_PPOCR_DET_THR, 0.01, 0.99);
  const minArea = clampInt(options.minArea, 36, 1, 100000);
  const expandRatio = clampNum(options.expandRatio, DEFAULT_PPOCR_EXPAND_RATIO, 0, 2);
  const defaultTimeoutMs = clampInt(options.timeoutMs, DEFAULT_PPOCR_TIMEOUT_MS, 100, 60000);
  const rawIdle = options.idleTimeoutMs;
  const idleTimeoutMs = rawIdle === 0
    ? 0
    : clampInt(rawIdle, DEFAULT_PPOCR_IDLE_TIMEOUT_MS, 1000, 600000);
  const spawnImpl = options.spawnImpl || spawn;
  const eagerLoad = options.eagerLoad === true;

  let child = null;
  let stdoutBuf = '';
  let stderrTail = '';
  let nextId = 1;
  let idleTimer = null;
  let queue = Promise.resolve();
  let spawnCount = 0;
  let requestCount = 0;
  let restartCount = 0;
  let disposed = false;
  const pending = new Map();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleReap() {
    clearIdleTimer();
    if (pending.size === 0 && child) {
      child.unref?.();
    }
    if (idleTimeoutMs <= 0 || !child || pending.size > 0 || disposed) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending.size === 0 && child) {
        void stopChild({ graceful: true });
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function failAllPending(errorCode, detail) {
    for (const [, entry] of pending) {
      entry.reject({ error_code: errorCode, error: detail });
    }
    pending.clear();
  }

  function detachChild(proc) {
    activePpocrChildren.delete(proc);
    if (child === proc) {
      child = null;
      stdoutBuf = '';
    }
  }

  function forceKill(proc) {
    if (!proc) return;
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore kill errors
    }
    detachChild(proc);
  }

  async function stopChild({ graceful = true } = {}) {
    clearIdleTimer();
    const proc = child;
    if (!proc) return;
    failAllPending('ppocr_worker_stopped', 'PP-OCRv6 worker stopped');
    if (graceful && proc.stdin && !proc.stdin.destroyed) {
      try {
        proc.stdin.write(`${JSON.stringify({ id: nextId++, op: 'shutdown' })}\n`);
        proc.stdin.end();
      } catch {
        // ignore write failure during shutdown
      }
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          resolve();
        };
        // Keep the event loop alive briefly during explicit shutdown so `await dispose()` always settles.
        const killTimer = setTimeout(() => {
          forceKill(proc);
          finish();
        }, 400);
        proc.once('exit', () => {
          detachChild(proc);
          finish();
        });
      });
      return;
    }
    forceKill(proc);
  }

  function handleStdoutChunk(proc, chunk) {
    if (child !== proc) return;
    stdoutBuf += String(chunk ?? '');
    let nlIdx = stdoutBuf.indexOf('\n');
    while (nlIdx !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (line) {
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {
          msg = null;
        }
        if (msg && typeof msg === 'object' && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          entry.resolve(msg);
        }
      }
      nlIdx = stdoutBuf.indexOf('\n');
    }
  }

  function ensureStarted() {
    if (disposed) {
      return { ok: false, error_code: 'ppocr_disposed', error: 'PP-OCRv6 client disposed' };
    }
    if (child && !child.killed) {
      return { ok: true, proc: child };
    }
    const args = [
      workerScriptPath,
      '--model-dir', modelDir,
      '--det-width', String(detWidth),
      '--det-height', String(detHeight),
      '--threads', String(threads),
      '--det-thr', String(detThr),
      '--min-area', String(minArea),
      '--max-boxes', String(maxBoxes),
      '--expand-ratio', String(expandRatio),
    ];
    if (eagerLoad) args.push('--eager-load');

    const env = {
      ...process.env,
      CUDA_VISIBLE_DEVICES: '',
      OMP_NUM_THREADS: String(threads),
      OPENBLAS_NUM_THREADS: String(threads),
      MKL_NUM_THREADS: String(threads),
      PYTHONNOUSERSITE: '1',
      PYTHONUNBUFFERED: '1',
    };

    let proc;
    try {
      proc = spawnImpl(pythonPath, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const code = err?.code === 'ENOENT' ? 'ppocr_unavailable' : 'ppocr_spawn_failed';
      return { ok: false, error_code: code, error: String(err?.message || err).slice(0, 240) };
    }

    if (spawnCount > 0) restartCount += 1;
    spawnCount += 1;
    child = proc;
    stdoutBuf = '';
    stderrTail = '';
    ensureExitCleanupHook();
    activePpocrChildren.add(proc);
    proc.unref?.();

    proc.stdout?.setEncoding?.('utf8');
    proc.stdout?.on('data', chunk => handleStdoutChunk(proc, chunk));
    proc.stderr?.setEncoding?.('utf8');
    proc.stderr?.on('data', chunk => {
      if (child === proc) stderrTail = appendStderrTail(stderrTail, chunk);
    });
    proc.stdin?.on('error', () => {
      // handled by exit/error listeners
    });
    proc.on('error', err => {
      if (child !== proc) return;
      const errCode = err?.code === 'ENOENT' ? 'ppocr_unavailable' : 'ppocr_spawn_failed';
      const detail = String(err?.message || err).slice(0, 240);
      detachChild(proc);
      failAllPending(errCode, detail);
    });
    proc.on('exit', (code, exitSignal) => {
      if (child !== proc) return;
      const tail = stderrTail.trim();
      detachChild(proc);
      const detail = tail
        ? `worker exited (${code ?? exitSignal}): ${tail.slice(-200)}`
        : `worker exited (${code ?? exitSignal})`;
      failAllPending('ppocr_worker_exited', detail);
    });

    return { ok: true, proc };
  }

  function sendCommand(payload, { timeoutMs = defaultTimeoutMs, signal } = {}) {
    const effTimeout = clampInt(timeoutMs, defaultTimeoutMs, 100, 60000);
    const run = async () => {
      if (signal?.aborted) {
        return { ok: false, error_code: 'aborted', error: 'PP-OCRv6 request aborted', lines: [] };
      }
      clearIdleTimer();
      const started = ensureStarted();
      if (!started.ok) {
        return { ok: false, error_code: started.error_code, error: started.error, lines: [] };
      }
      const proc = started.proc;
      proc.ref?.();
      const id = nextId++;
      requestCount += 1;

      let resp;
      try {
        resp = await new Promise((resolve, reject) => {
          let settled = false;
          let timer = null;

          const cleanup = () => {
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            signal?.removeEventListener('abort', onAbort);
            pending.delete(id);
          };

          const settleResolve = val => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(val);
          };

          const settleReject = err => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          };

          const onAbort = () => {
            forceKill(proc);
            settleReject({ error_code: 'aborted', error: 'PP-OCRv6 request aborted' });
          };

          signal?.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => {
            forceKill(proc);
            settleReject({
              error_code: 'ppocr_timeout',
              error: `PP-OCRv6 worker timed out after ${effTimeout}ms`,
            });
          }, effTimeout);
          timer.unref?.();

          pending.set(id, { resolve: settleResolve, reject: settleReject });
          try {
            if (!proc.stdin || proc.stdin.destroyed) {
              settleReject({ error_code: 'ppocr_worker_exited', error: 'Worker stdin closed' });
              return;
            }
            proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, 'utf8');
          } catch (err) {
            forceKill(proc);
            settleReject({
              error_code: 'ppocr_write_failed',
              error: String(err?.message || err).slice(0, 200),
            });
          }
        });
      } catch (err) {
        scheduleIdleReap();
        return {
          ok: false,
          error_code: err?.error_code || 'ppocr_failed',
          error: String(err?.error || err?.message || err).slice(0, 240),
          lines: [],
        };
      }

      scheduleIdleReap();
      if (!resp || resp.ok !== true) {
        return {
          ok: false,
          error_code: String(resp?.error_code || 'ppocr_failed'),
          error: String(resp?.error || 'PP-OCRv6 request failed').slice(0, 240),
          lines: [],
        };
      }
      return resp;
    };

    const next = queue.then(run, run);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function ping(opts = {}) {
    return sendCommand({ op: 'ping' }, opts);
  }

  async function warmup(opts = {}) {
    return sendCommand({ op: 'warmup' }, { timeoutMs: opts.timeoutMs ?? Math.max(defaultTimeoutMs, 30000), signal: opts.signal });
  }

  async function recognize({
    imagePath = '',
    imageBuffer = null,
    imageBase64 = '',
    crop = null,
    detWidth: reqDetW,
    detHeight: reqDetH,
    detThr: reqDetThr,
    minArea: reqMinArea,
    maxBoxes: reqMaxBoxes,
    expandRatio: reqExpandRatio,
    timeoutMs,
    signal,
  } = {}) {
    const req = { op: 'ocr' };
    if (typeof imagePath === 'string' && imagePath.trim()) {
      req.image_path = imagePath.trim();
    } else if (Buffer.isBuffer(imageBuffer) && imageBuffer.length > 0) {
      req.image_base64 = imageBuffer.toString('base64');
    } else if (typeof imageBase64 === 'string' && imageBase64.trim()) {
      req.image_base64 = imageBase64.trim();
    } else {
      return { ok: false, error_code: 'missing_image', error: 'imagePath or imageBuffer is required', lines: [] };
    }
    if (Array.isArray(crop) && crop.length === 4) {
      req.crop = crop;
    }
    if (reqDetW !== undefined) req.det_width = reqDetW;
    if (reqDetH !== undefined) req.det_height = reqDetH;
    if (reqDetThr !== undefined) req.det_thr = reqDetThr;
    if (reqMinArea !== undefined) req.min_area = reqMinArea;
    if (reqMaxBoxes !== undefined) req.max_boxes = reqMaxBoxes;
    if (reqExpandRatio !== undefined) req.expand_ratio = reqExpandRatio;
    return sendCommand(req, { timeoutMs, signal });
  }

  async function dispose() {
    disposed = true;
    await stopChild({ graceful: true });
  }

  function stats() {
    return {
      pid: child?.pid ?? null,
      running: Boolean(child && !child.killed),
      spawnCount,
      requestCount,
      restartCount,
      disposed,
      config: {
        pythonPath,
        workerScriptPath,
        modelDir,
        detWidth,
        detHeight,
        threads,
        maxBoxes,
        detThr,
        expandRatio,
        timeoutMs: defaultTimeoutMs,
        idleTimeoutMs,
      },
    };
  }

  return {
    ping,
    warmup,
    recognize,
    dispose,
    stats,
  };
}

function normalizeMatchText(text) {
  if (text === null || text === undefined) return '';
  return String(text).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

export function matchPpocrLines(lines, query = '', mapping = {}, options = {}) {
  const maxMatches = Math.min(
    MAX_OCR_MATCHES,
    Math.max(1, Math.round(Number(options.maxMatches) || DEFAULT_MAX_OCR_MATCHES)),
  );
  const normQuery = normalizeMatchText(query);
  const results = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line || typeof line !== 'object' || !line.text) continue;
    const rawBbox = line.bbox;
    if (!Array.isArray(rawBbox) || rawBbox.length !== 4) continue;
    const [bx, by, bw, bh] = rawBbox.map(Number);
    if (![bx, by, bw, bh].every(Number.isFinite) || bw <= 0 || bh <= 0) continue;
    const normLine = normalizeMatchText(line.text);
    if (normQuery && !normLine.includes(normQuery)) continue;
    const mapped = mapBoxToScreen({ x1: bx, y1: by, x2: bx + bw, y2: by + bh }, mapping);
    results.push({
      text: String(line.text),
      x: mapped.x,
      y: mapped.y,
      bbox: mapped.bbox,
      confidence: Number.isFinite(Number(line.confidence)) ? Number(line.confidence) : 0,
      _exact: Boolean(normQuery && normLine === normQuery),
    });
  }
  results.sort((a, b) => {
    if (normQuery) {
      if (a._exact !== b._exact) return a._exact ? -1 : 1;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    }
    if (a.y !== b.y) return a.y - b.y;
    return a.x - b.x;
  });
  return results.slice(0, maxMatches).map(({ _exact, ...entry }) => entry);
}

const CJK_START_RE = /^[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const CJK_END_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

function isBinaryUnavailable(err, binName) {
  if (!err) return false;
  if (err.code === 'ENOENT') return true;
  const msg = String(err.message || '');
  return new RegExp(`spawn\\s+${binName}\\s+ENOENT|${binName}:\\s*not found|${binName}_unavailable`, 'i').test(msg);
}

function clamp(val, lo, hi) {
  return Math.min(hi, Math.max(lo, val));
}

export function clampOcrScale(scale, fallback = DEFAULT_OCR_SCALE) {
  if (scale === undefined || scale === null || scale === '') return fallback;
  const n = Number(scale);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_OCR_SCALE, Math.max(MIN_OCR_SCALE, n));
}

export function readImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const jpegDims = readJpegDimensions(buf);
  if (jpegDims) return jpegDims;
  if (
    buf.length >= 24 &&
    buf.subarray(0, 8).equals(PNG_SIGNATURE) &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

function joinLineTokens(tokens) {
  let text = '';
  const spans = [];
  for (const tok of tokens) {
    if (text.length > 0) {
      const noSpace = CJK_END_RE.test(text) || CJK_START_RE.test(tok.text);
      if (!noSpace) text += ' ';
    }
    const startIdx = text.length;
    text += tok.text;
    const endIdx = text.length;
    spans.push({ ...tok, startIdx, endIdx });
  }
  return { text, tokens: spans };
}

export function parseTesseractTsv(tsvText) {
  if (typeof tsvText !== 'string' || !tsvText.trim()) return [];
  const rawLines = tsvText.split(/\r?\n/);
  if (rawLines.length < 2) return [];

  const header = rawLines[0].split('\t').map(h => h.trim());
  const idxOf = name => header.indexOf(name);
  const levelIdx = idxOf('level');
  const pageIdx = idxOf('page_num');
  const blockIdx = idxOf('block_num');
  const parIdx = idxOf('par_num');
  const lineIdx = idxOf('line_num');
  const leftIdx = idxOf('left');
  const topIdx = idxOf('top');
  const widthIdx = idxOf('width');
  const heightIdx = idxOf('height');
  const confIdx = idxOf('conf');
  const textIdx = idxOf('text');

  if (
    levelIdx < 0 || blockIdx < 0 || parIdx < 0 || lineIdx < 0 ||
    leftIdx < 0 || topIdx < 0 || widthIdx < 0 || heightIdx < 0 ||
    confIdx < 0 || textIdx < 0
  ) {
    return [];
  }

  const groups = new Map();
  for (let i = 1; i < rawLines.length; i++) {
    const row = rawLines[i];
    if (!row) continue;
    const cols = row.split('\t');
    const level = Number(cols[levelIdx]);
    if (level !== 5) continue;

    const text = String(cols.slice(textIdx).join('\t') ?? '').trim();
    if (!text) continue;

    const left = Number(cols[leftIdx]);
    const top = Number(cols[topIdx]);
    const width = Number(cols[widthIdx]);
    const height = Number(cols[heightIdx]);
    const conf = Number(cols[confIdx]);
    if (
      !Number.isFinite(left) || !Number.isFinite(top) ||
      !Number.isFinite(width) || !Number.isFinite(height) ||
      width <= 0 || height <= 0
    ) {
      continue;
    }

    const pageNum = pageIdx >= 0 ? (Number(cols[pageIdx]) || 1) : 1;
    const blockNum = Number(cols[blockIdx]) || 0;
    const parNum = Number(cols[parIdx]) || 0;
    const lineNum = Number(cols[lineIdx]) || 0;
    const key = `${pageNum}:${blockNum}:${parNum}:${lineNum}`;

    if (!groups.has(key)) {
      groups.set(key, {
        page: pageNum,
        block: blockNum,
        par: parNum,
        line: lineNum,
        rawTokens: [],
      });
    }
    groups.get(key).rawTokens.push({
      text,
      x1: left,
      y1: top,
      x2: left + width,
      y2: top + height,
      conf: Number.isFinite(conf) && conf >= 0 ? conf : null,
    });
  }

  const aggregated = [];
  for (const group of groups.values()) {
    if (group.rawTokens.length === 0) continue;
    const joined = joinLineTokens(group.rawTokens);
    const x1 = Math.min(...joined.tokens.map(t => t.x1));
    const y1 = Math.min(...joined.tokens.map(t => t.y1));
    const x2 = Math.max(...joined.tokens.map(t => t.x2));
    const y2 = Math.max(...joined.tokens.map(t => t.y2));
    const confs = joined.tokens.map(t => t.conf).filter(c => c !== null);
    const confidence = confs.length > 0
      ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 100) / 100
      : 0;
    aggregated.push({
      page: group.page,
      block: group.block,
      par: group.par,
      line: group.line,
      text: joined.text,
      tokens: joined.tokens,
      bbox: { x1, y1, x2, y2 },
      confidence,
    });
  }
  return aggregated;
}

function mapBoxToScreen(box, mapping) {
  const {
    baseX = 0,
    baseY = 0,
    localOffsetX = 0,
    localOffsetY = 0,
    actualScaleX = 1,
    actualScaleY = 1,
    imgToOrigX = 1,
    imgToOrigY = 1,
    screenWidth = null,
    screenHeight = null,
  } = mapping;

  const rawX1 = baseX + (localOffsetX + box.x1 / actualScaleX) * imgToOrigX;
  const rawY1 = baseY + (localOffsetY + box.y1 / actualScaleY) * imgToOrigY;
  const rawX2 = baseX + (localOffsetX + box.x2 / actualScaleX) * imgToOrigX;
  const rawY2 = baseY + (localOffsetY + box.y2 / actualScaleY) * imgToOrigY;

  let x1 = Math.round(rawX1);
  let y1 = Math.round(rawY1);
  let x2 = Math.round(rawX2);
  let y2 = Math.round(rawY2);

  if (Number.isFinite(screenWidth) && screenWidth > 0) {
    x1 = clamp(x1, 0, screenWidth - 1);
    x2 = clamp(x2, x1, screenWidth);
  } else {
    x1 = Math.max(0, x1);
    x2 = Math.max(x1, x2);
  }
  if (Number.isFinite(screenHeight) && screenHeight > 0) {
    y1 = clamp(y1, 0, screenHeight - 1);
    y2 = clamp(y2, y1, screenHeight);
  } else {
    y1 = Math.max(0, y1);
    y2 = Math.max(y1, y2);
  }

  const maxCenterX = Number.isFinite(screenWidth) && screenWidth > 0 ? screenWidth - 1 : Math.max(x1, x2);
  const maxCenterY = Number.isFinite(screenHeight) && screenHeight > 0 ? screenHeight - 1 : Math.max(y1, y2);
  const x = clamp(Math.round((x1 + x2) / 2), 0, maxCenterX);
  const y = clamp(Math.round((y1 + y2) / 2), 0, maxCenterY);

  return { x, y, bbox: { x1, y1, x2, y2 } };
}

export function matchTsvLines(lines, query = '', mapping = {}, options = {}) {
  const maxMatches = Math.min(
    MAX_OCR_MATCHES,
    Math.max(1, Math.round(Number(options.maxMatches) || DEFAULT_MAX_OCR_MATCHES)),
  );
  const trimmedQuery = String(query ?? '').trim();
  const queryLower = trimmedQuery.toLowerCase();
  const results = [];

  for (const line of lines) {
    if (!line || !line.text) continue;

    if (!queryLower) {
      const mapped = mapBoxToScreen(line.bbox, mapping);
      results.push({
        text: line.text,
        x: mapped.x,
        y: mapped.y,
        bbox: mapped.bbox,
        confidence: line.confidence,
        _exact: false,
      });
      continue;
    }

    const lineLower = line.text.toLowerCase();
    let fromIndex = 0;
    while (fromIndex <= lineLower.length - queryLower.length) {
      const hitIdx = lineLower.indexOf(queryLower, fromIndex);
      if (hitIdx === -1) break;
      const hitEnd = hitIdx + queryLower.length;
      const overlapping = line.tokens.filter(t => t.endIdx > hitIdx && t.startIdx < hitEnd);
      const box = overlapping.length > 0
        ? {
            x1: Math.min(...overlapping.map(t => t.x1)),
            y1: Math.min(...overlapping.map(t => t.y1)),
            x2: Math.max(...overlapping.map(t => t.x2)),
            y2: Math.max(...overlapping.map(t => t.y2)),
          }
        : line.bbox;
      const confs = overlapping.map(t => t.conf).filter(c => c !== null);
      const confidence = confs.length > 0
        ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 100) / 100
        : line.confidence;
      const mapped = mapBoxToScreen(box, mapping);
      results.push({
        text: line.text,
        x: mapped.x,
        y: mapped.y,
        bbox: mapped.bbox,
        confidence,
        _exact: lineLower === queryLower,
      });
      fromIndex = hitEnd;
    }
  }

  results.sort((a, b) => {
    if (queryLower) {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      if (a._exact !== b._exact) return a._exact ? -1 : 1;
    }
    if (a.y !== b.y) return a.y - b.y;
    return a.x - b.x;
  });

  return results.slice(0, maxMatches).map(({ _exact, ...entry }) => entry);
}

export async function locateTextInImage({
  imagePath = '',
  imageBuffer = null,
  screenWidth = null,
  screenHeight = null,
  crop = null,
  cropX = 0,
  cropY = 0,
  origWidth = null,
  origHeight = null,
  imageWidth = null,
  imageHeight = null,
  query = '',
  scale = DEFAULT_OCR_SCALE,
  maxMatches = DEFAULT_MAX_OCR_MATCHES,
  lang = DEFAULT_OCR_LANG,
  psm = DEFAULT_OCR_PSM,
  backend = 'tesseract',
  ppocrClient = null,
  ppocrOptions = null,
  execFileImpl = defaultExecFileImpl,
  tempDir = tmpdir(),
  timeoutMs = 15000,
  signal,
} = {}) {
  const clampedScale = clampOcrScale(scale, DEFAULT_OCR_SCALE);
  const effBackend = String(backend ?? 'tesseract').trim().toLowerCase() || 'tesseract';
  if (!['tesseract', 'ppocr_cpu', 'auto'].includes(effBackend)) {
    return { ok: false, error: 'invalid_backend', detail: `Unsupported OCR backend: ${effBackend}`, matches: [] };
  }
  let parsedCrop;
  try {
    parsedCrop = parseCropRect(crop);
  } catch (err) {
    return {
      ok: false,
      error: 'invalid_crop',
      detail: err?.message || String(err),
      matches: [],
    };
  }

  const hasBuffer = Buffer.isBuffer(imageBuffer) && imageBuffer.length > 0;
  const hasPath = typeof imagePath === 'string' && imagePath.trim().length > 0;
  if (!hasBuffer && !hasPath) {
    return { ok: false, error: 'missing_image', matches: [] };
  }

  let inputBuf = hasBuffer ? imageBuffer : null;
  if (!inputBuf && hasPath) {
    try {
      inputBuf = readFileSync(imagePath);
    } catch (err) {
      return { ok: false, error: 'image_read_failed', detail: err?.message || String(err), matches: [] };
    }
  }

  const detectedDims = readImageDimensions(inputBuf);
  const imgW = Number(imageWidth) > 0
    ? Math.round(Number(imageWidth))
    : (detectedDims?.width || (Number(screenWidth) > 0 ? Math.round(Number(screenWidth)) : 0));
  const imgH = Number(imageHeight) > 0
    ? Math.round(Number(imageHeight))
    : (detectedDims?.height || (Number(screenHeight) > 0 ? Math.round(Number(screenHeight)) : 0));

  if (imgW <= 0 || imgH <= 0) {
    return { ok: false, error: 'missing_dimensions', matches: [] };
  }

  const baseX = Number.isFinite(Number(cropX)) ? Number(cropX) : 0;
  const baseY = Number.isFinite(Number(cropY)) ? Number(cropY) : 0;
  const effScreenW = Number(screenWidth) > 0 ? Number(screenWidth) : null;
  const effScreenH = Number(screenHeight) > 0 ? Number(screenHeight) : null;
  const effOrigW = Number(origWidth) > 0 ? Number(origWidth) : (effScreenW && baseX === 0 ? effScreenW : imgW);
  const effOrigH = Number(origHeight) > 0 ? Number(origHeight) : (effScreenH && baseY === 0 ? effScreenH : imgH);
  const imgToOrigX = effOrigW / imgW;
  const imgToOrigY = effOrigH / imgH;

  let localCrop = null;
  if (parsedCrop) {
    const imgSpaceRect = {
      x1: Math.floor((parsedCrop.x1 - baseX) / imgToOrigX),
      y1: Math.floor((parsedCrop.y1 - baseY) / imgToOrigY),
      x2: Math.ceil((parsedCrop.x2 - baseX) / imgToOrigX),
      y2: Math.ceil((parsedCrop.y2 - baseY) / imgToOrigY),
    };
    localCrop = clampCropRect(imgSpaceRect, imgW, imgH);
    if (!localCrop) {
      return { ok: false, error: 'empty_crop', matches: [] };
    }
  }

  const localOffsetX = localCrop ? localCrop.x1 : 0;
  const localOffsetY = localCrop ? localCrop.y1 : 0;

  async function runPpocrCpu(fallbackReasons = []) {
    const ownsClient = !ppocrClient;
    const client = ppocrClient || createPpocrWorkerClient({
      ...(ppocrOptions && typeof ppocrOptions === 'object' ? ppocrOptions : {}),
      timeoutMs: ppocrOptions?.timeoutMs ?? timeoutMs,
    });
    const t0 = performance.now();
    try {
      const workerRes = await client.recognize({
        ...(hasPath ? { imagePath } : { imageBuffer: inputBuf }),
        ...(localCrop ? { crop: [localCrop.x1, localCrop.y1, localCrop.x2, localCrop.y2] } : {}),
        timeoutMs: ppocrOptions?.timeoutMs ?? timeoutMs,
        signal,
      });
      const totalMs = Math.max(0, Math.round((performance.now() - t0) * 100) / 100);
      if (!workerRes || workerRes.ok !== true) {
        return {
          ok: false,
          backend: PPOCR_BACKEND_NAME,
          error: workerRes?.error_code || 'ppocr_failed',
          detail: workerRes?.error || '',
          matches: [],
          ...(fallbackReasons.length > 0 ? { fallback_reasons: fallbackReasons } : {}),
          timings_ms: { ocr_ms: totalMs, total_ms: totalMs },
        };
      }
      const cropOffX = Number(workerRes.crop_x) || 0;
      const cropOffY = Number(workerRes.crop_y) || 0;
      const matches = matchPpocrLines(
        workerRes.lines,
        query,
        {
          baseX,
          baseY,
          localOffsetX: localCrop ? cropOffX : localOffsetX + cropOffX,
          localOffsetY: localCrop ? cropOffY : localOffsetY + cropOffY,
          actualScaleX: 1,
          actualScaleY: 1,
          imgToOrigX,
          imgToOrigY,
          screenWidth: effScreenW,
          screenHeight: effScreenH,
        },
        { maxMatches },
      );
      return {
        ok: true,
        backend: PPOCR_BACKEND_NAME,
        query: String(query ?? '').trim(),
        scale: 1,
        crop: parsedCrop ? [parsedCrop.x1, parsedCrop.y1, parsedCrop.x2, parsedCrop.y2] : null,
        matches,
        matchCount: matches.length,
        lines: workerRes.lines,
        providers: workerRes.providers,
        det_input_wh: workerRes.det_input_wh,
        max_boxes: workerRes.max_boxes,
        timing_ms: workerRes.timing_ms,
        timings_ms: {
          ocr_ms: totalMs,
          total_ms: totalMs,
        },
        ...(fallbackReasons.length > 0 ? { fallback_reasons: fallbackReasons } : {}),
      };
    } finally {
      if (ownsClient) {
        await client.dispose();
      }
    }
  }

  if (effBackend === 'ppocr_cpu') {
    return runPpocrCpu();
  }

  const sourceW = localCrop ? localCrop.width : imgW;
  const sourceH = localCrop ? localCrop.height : imgH;
  const targetW = Math.max(1, Math.round(sourceW * clampedScale));
  const targetH = Math.max(1, Math.round(sourceH * clampedScale));
  const actualScaleX = targetW / sourceW;
  const actualScaleY = targetH / sourceH;

  const filters = [];
  if (localCrop) {
    filters.push(`crop=${localCrop.width}:${localCrop.height}:${localCrop.x1}:${localCrop.y1}`);
  }
  filters.push(`scale=${targetW}:${targetH}:flags=lanczos`);

  const token = randomBytes(6).toString('hex');
  const rawExt = hasPath ? (extname(imagePath) || '.jpg') : '.jpg';
  const tmpInputPath = hasPath ? imagePath : join(tempDir, `fast-cua-ocr-in-${token}${rawExt}`);
  const cleanupInput = !hasPath;
  const tmpUpscaledPath = join(tempDir, `fast-cua-ocr-up-${token}.png`);

  try {
    mkdirSync(tempDir, { recursive: true });
    if (cleanupInput) {
      writeFileSync(tmpInputPath, inputBuf);
    }

    try {
      await execFileImpl(
        'ffmpeg',
        ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpInputPath, '-vf', filters.join(','), '-frames:v', '1', tmpUpscaledPath],
        { timeout: timeoutMs },
      );
    } catch (err) {
      if (isBinaryUnavailable(err, 'ffmpeg')) {
        if (effBackend === 'auto') return runPpocrCpu(['ffmpeg_unavailable']);
        return { ok: false, error: 'ffmpeg_unavailable', matches: [] };
      }
      if (effBackend === 'auto') return runPpocrCpu(['ffmpeg_failed']);
      return {
        ok: false,
        error: 'ffmpeg_failed',
        detail: String(err?.message || err).slice(0, 240),
        matches: [],
      };
    }

    if (!existsSync(tmpUpscaledPath)) {
      if (effBackend === 'auto') return runPpocrCpu(['ffmpeg_no_output']);
      return { ok: false, error: 'ffmpeg_no_output', matches: [] };
    }

    let tsvOut = '';
    try {
      const res = await execFileImpl(
        'tesseract',
        [tmpUpscaledPath, 'stdout', '-l', String(lang), '--psm', String(psm), 'tsv'],
        { timeout: timeoutMs },
      );
      tsvOut = String(res?.stdout ?? '');
    } catch (err) {
      if (isBinaryUnavailable(err, 'tesseract')) {
        if (effBackend === 'auto') return runPpocrCpu(['tesseract_unavailable']);
        return { ok: false, error: 'tesseract_unavailable', matches: [] };
      }
      if (effBackend === 'auto') return runPpocrCpu(['tesseract_failed']);
      return {
        ok: false,
        error: 'tesseract_failed',
        detail: String(err?.message || err).slice(0, 240),
        matches: [],
      };
    }

    const lines = parseTesseractTsv(tsvOut);
    const matches = matchTsvLines(
      lines,
      query,
      {
        baseX,
        baseY,
        localOffsetX,
        localOffsetY,
        actualScaleX,
        actualScaleY,
        imgToOrigX,
        imgToOrigY,
        screenWidth: effScreenW,
        screenHeight: effScreenH,
      },
      { maxMatches },
    );

    return {
      ok: true,
      query: String(query ?? '').trim(),
      scale: clampedScale,
      crop: parsedCrop ? [parsedCrop.x1, parsedCrop.y1, parsedCrop.x2, parsedCrop.y2] : null,
      matches,
      matchCount: matches.length,
    };
  } finally {
    if (cleanupInput) {
      try { rmSync(tmpInputPath, { force: true }); } catch { /* ignore */ }
    }
    try { rmSync(tmpUpscaledPath, { force: true }); } catch { /* ignore */ }
  }
}
