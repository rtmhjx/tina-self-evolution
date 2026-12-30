import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { redactSecrets, resolveApiKey } from './cerebellum.mjs';
import {
  clampCropRect,
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_DISPLAY,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_MAX_FRAME_WIDTH,
  DEFAULT_MODEL,
  DEFAULT_STEP_TIMEOUT_MS,
  normalizeChatCompletionsUrl,
  parseCropRect,
  validateDebugDir,
} from './config.mjs';
import { readImageDimensions } from './ocr_locate.mjs';

// Multi-frame montages are strictly read-only state/change observations.
// Do NOT import or couple this module into cua_act coordinate loops.

export const MIN_OBSERVE_COUNT = 2;
export const MAX_OBSERVE_COUNT = 4;
export const DEFAULT_OBSERVE_COUNT = 3;
export const MIN_OBSERVE_INTERVAL_MS = 200;
export const MAX_OBSERVE_INTERVAL_MS = 5000;
export const DEFAULT_OBSERVE_INTERVAL_MS = 1000;
export const DEFAULT_MONTAGE_TILE_WIDTH = 640;
export const DEFAULT_MONTAGE_TILE_HEIGHT = 360;

const OBSERVE_SYSTEM_PROMPT = [
  'You are observing a chronological multi-frame contact sheet (tiles labeled F1, F2, ... from left-to-right, top-to-bottom).',
  'Summarize visible state changes, progress, animations, or anomalies strictly based on the frames.',
  'Never output click coordinates or GUI action commands.',
].join('\n');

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

function abortableSleep(ms, signal) {
  const clamped = Math.max(0, Math.round(Number(ms) || 0));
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

function extractAssistantText(payload) {
  const msg = payload?.choices?.[0]?.message?.content;
  if (typeof msg === 'string') return msg;
  if (Array.isArray(msg)) {
    return msg
      .filter(part => part && (part.type === 'text' || typeof part.text === 'string'))
      .map(part => part.text || '')
      .join('');
  }
  return '';
}

export function clampObserveCount(value, fallback = DEFAULT_OBSERVE_COUNT) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_OBSERVE_COUNT, Math.max(MIN_OBSERVE_COUNT, Math.round(n)));
}

export function clampObserveIntervalMs(value, fallback = DEFAULT_OBSERVE_INTERVAL_MS) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_OBSERVE_INTERVAL_MS, Math.max(MIN_OBSERVE_INTERVAL_MS, Math.round(n)));
}

export function resolveMontageSavePath(savePath = '', debugDir = '') {
  const validatedDir = validateDebugDir(debugDir);
  const baseDebugDir = resolve(validatedDir || join(tmpdir(), 'fast-cua-debug'));

  if (savePath === undefined || savePath === null || savePath === '') {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const token = randomBytes(4).toString('hex');
    return join(baseDebugDir, 'montage', `observe-${stamp}-${token}.jpg`);
  }
  if (typeof savePath !== 'string') {
    throw new Error(`INVALID_SAVE_PATH: expected string path; got ${typeof savePath}`);
  }
  if (savePath.includes('\0')) {
    throw new Error('INVALID_SAVE_PATH: path must not contain null bytes');
  }
  const trimmed = savePath.trim();
  if (!trimmed) {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const token = randomBytes(4).toString('hex');
    return join(baseDebugDir, 'montage', `observe-${stamp}-${token}.jpg`);
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw new Error(`INVALID_SAVE_PATH: path must not contain ".." traversal segments; got ${trimmed}`);
  }

  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDebugDir, trimmed);
  const rel = relative(baseDebugDir, candidate);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`INVALID_SAVE_PATH: savePath escapes debugDir (${baseDebugDir})`);
  }
  return candidate;
}

export function computeFrameChanges(frameHashes) {
  if (!Array.isArray(frameHashes) || frameHashes.length < 2) {
    return { changedFrames: [], changedCount: 0 };
  }
  const changedFrames = [];
  let changedCount = 0;
  for (let i = 1; i < frameHashes.length; i++) {
    const changed = frameHashes[i] !== frameHashes[i - 1];
    changedFrames.push(changed);
    if (changed) changedCount += 1;
  }
  return { changedFrames, changedCount };
}

export function getMontageGrid(count) {
  const safeCount = clampObserveCount(count);
  if (safeCount === 4) {
    return { cols: 2, rows: 2, layout: '2x2' };
  }
  return { cols: safeCount, rows: 1, layout: `1x${safeCount}` };
}

export function buildMontageFilterComplex(
  count,
  {
    tileWidth = DEFAULT_MONTAGE_TILE_WIDTH,
    tileHeight = DEFAULT_MONTAGE_TILE_HEIGHT,
    withLabels = true,
  } = {},
) {
  const n = clampObserveCount(count);
  const { cols, rows } = getMontageGrid(n);
  const tw = Math.max(64, Math.round(Number(tileWidth) || DEFAULT_MONTAGE_TILE_WIDTH));
  const th = Math.max(64, Math.round(Number(tileHeight) || DEFAULT_MONTAGE_TILE_HEIGHT));

  const chains = [];
  const labels = [];
  for (let i = 0; i < n; i++) {
    const base = `scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=0x111111`;
    const draw = withLabels
      ? `,drawtext=text='F${i + 1}':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4`
      : '';
    chains.push(`[${i}:v]${base}${draw}[v${i}]`);
    labels.push(`[v${i}]`);
  }
  chains.push(`${labels.join('')}concat=n=${n}:v=1:a=0,tile=${cols}x${rows}:padding=4:margin=4:color=0x222222[out]`);
  return chains.join(';');
}

async function cropFrameBufferIfNeeded(frameBuf, frame, parsedCrop, { execFileImpl, tempDir, timeoutMs }) {
  if (!parsedCrop || frame?.roiApplied) return frameBuf;
  const dims = readImageDimensions(frameBuf);
  const imgW = Number(frame?.imageWidth) > 0 ? Number(frame.imageWidth) : (dims?.width || 0);
  const imgH = Number(frame?.imageHeight) > 0 ? Number(frame.imageHeight) : (dims?.height || 0);
  if (imgW <= 0 || imgH <= 0) return frameBuf;

  const baseX = Number.isFinite(Number(frame?.cropX)) ? Number(frame.cropX) : 0;
  const baseY = Number.isFinite(Number(frame?.cropY)) ? Number(frame.cropY) : 0;
  const effOrigW = Number(frame?.origWidth) > 0
    ? Number(frame.origWidth)
    : (Number(frame?.cropWidth) > 0 ? Number(frame.cropWidth) : imgW);
  const effOrigH = Number(frame?.origHeight) > 0
    ? Number(frame.origHeight)
    : (Number(frame?.cropHeight) > 0 ? Number(frame.cropHeight) : imgH);
  const imgToOrigX = effOrigW / imgW;
  const imgToOrigY = effOrigH / imgH;

  const localCrop = clampCropRect({
    x1: Math.floor((parsedCrop.x1 - baseX) / imgToOrigX),
    y1: Math.floor((parsedCrop.y1 - baseY) / imgToOrigY),
    x2: Math.ceil((parsedCrop.x2 - baseX) / imgToOrigX),
    y2: Math.ceil((parsedCrop.y2 - baseY) / imgToOrigY),
  }, imgW, imgH);
  if (!localCrop) return frameBuf;

  const token = randomBytes(6).toString('hex');
  const inPath = join(tempDir, `fast-cua-mroi-in-${token}.jpg`);
  const outPath = join(tempDir, `fast-cua-mroi-out-${token}.jpg`);
  try {
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(inPath, frameBuf);
    await execFileImpl(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', inPath,
        '-vf', `crop=${localCrop.width}:${localCrop.height}:${localCrop.x1}:${localCrop.y1}`,
        '-frames:v', '1',
        outPath,
      ],
      { timeout: timeoutMs },
    );
    if (existsSync(outPath)) {
      return readFileSync(outPath);
    }
    return frameBuf;
  } finally {
    try { rmSync(inPath, { force: true }); } catch { /* ignore */ }
    try { rmSync(outPath, { force: true }); } catch { /* ignore */ }
  }
}

export async function buildMontageWithFfmpeg({
  framePaths,
  outPath,
  tileWidth = DEFAULT_MONTAGE_TILE_WIDTH,
  tileHeight = DEFAULT_MONTAGE_TILE_HEIGHT,
  execFileImpl = defaultExecFileImpl,
  timeoutMs = 15000,
} = {}) {
  const n = framePaths.length;
  const inputArgs = [];
  for (const p of framePaths) {
    inputArgs.push('-i', p);
  }
  mkdirSync(dirname(outPath), { recursive: true });

  const runWith = async (withLabels) => {
    const filter = buildMontageFilterComplex(n, { tileWidth, tileHeight, withLabels });
    await execFileImpl(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        ...inputArgs,
        '-filter_complex', filter,
        '-map', '[out]',
        '-frames:v', '1',
        '-q:v', '4',
        outPath,
      ],
      { timeout: timeoutMs },
    );
  };

  try {
    await runWith(true);
  } catch (err) {
    if (isBinaryUnavailable(err, 'ffmpeg')) {
      return { ok: false, error: 'ffmpeg_unavailable' };
    }
    try {
      await runWith(false);
    } catch (fallbackErr) {
      if (isBinaryUnavailable(fallbackErr, 'ffmpeg')) {
        return { ok: false, error: 'ffmpeg_unavailable' };
      }
      return {
        ok: false,
        error: 'ffmpeg_failed',
        detail: String(fallbackErr?.message || fallbackErr).slice(0, 240),
      };
    }
  }

  if (!existsSync(outPath) || statSync(outPath).size <= 0) {
    return { ok: false, error: 'ffmpeg_no_output' };
  }
  return { ok: true, path: outPath, layout: getMontageGrid(n).layout };
}

export async function observeFrameChanges({
  driver,
  windowGeom = null,
  screenGeom = null,
  display = DEFAULT_DISPLAY,
  count = DEFAULT_OBSERVE_COUNT,
  intervalMs = DEFAULT_OBSERVE_INTERVAL_MS,
  crop = null,
  prompt = '',
  savePath = '',
  debugDir = '',
  maxFrameWidth = DEFAULT_MAX_FRAME_WIDTH,
  jpegQuality = DEFAULT_JPEG_QUALITY,
  baseUrl = DEFAULT_BASE_URL,
  model = DEFAULT_MODEL,
  apiKey: explicitApiKey,
  secretProvider,
  apiKeyEnv = DEFAULT_API_KEY_ENV,
  envFilePath = '',
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  execFileImpl = defaultExecFileImpl,
  tempDir = tmpdir(),
  sleepImpl = abortableSleep,
  signal,
} = {}) {
  if (!driver || typeof driver.captureFrame !== 'function') {
    return { ok: false, error: 'missing_driver', frameCount: 0, changedCount: 0, changedFrames: [], frameHashes: [], montagePath: null, summary: null };
  }

  const safeCount = clampObserveCount(count, DEFAULT_OBSERVE_COUNT);
  const safeIntervalMs = clampObserveIntervalMs(intervalMs, DEFAULT_OBSERVE_INTERVAL_MS);

  let parsedCrop;
  try {
    parsedCrop = parseCropRect(crop);
  } catch (err) {
    return {
      ok: false,
      error: 'invalid_crop',
      detail: err?.message || String(err),
      frameCount: 0,
      changedCount: 0,
      changedFrames: [],
      frameHashes: [],
      montagePath: null,
      summary: null,
    };
  }

  let montagePath;
  try {
    montagePath = resolveMontageSavePath(savePath, debugDir);
  } catch (err) {
    return {
      ok: false,
      error: 'invalid_save_path',
      detail: err?.message || String(err),
      frameCount: 0,
      changedCount: 0,
      changedFrames: [],
      frameHashes: [],
      montagePath: null,
      summary: null,
    };
  }

  const token = randomBytes(6).toString('hex');
  const framePaths = [];
  const frameHashes = [];

  try {
    mkdirSync(tempDir, { recursive: true });
    for (let i = 0; i < safeCount; i++) {
      if (signal?.aborted) {
        return {
          ok: false,
          error: 'aborted',
          frameCount: frameHashes.length,
          changedCount: computeFrameChanges(frameHashes).changedCount,
          changedFrames: computeFrameChanges(frameHashes).changedFrames,
          intervalMs: safeIntervalMs,
          frameHashes,
          montagePath: null,
          summary: null,
        };
      }
      if (i > 0) {
        await sleepImpl(safeIntervalMs, signal);
      }

      const captureOpts = {
        display,
        windowGeom,
        screenGeom,
        maxWidth: maxFrameWidth,
        jpegQuality,
        resample: 'bilinear',
        signal,
      };
      if (parsedCrop) {
        captureOpts.crop = parsedCrop.param;
      }

      let frame;
      try {
        frame = await driver.captureFrame(captureOpts);
      } catch (err) {
        return {
          ok: false,
          error: 'capture_failed',
          detail: redactSecrets(err?.message || String(err)),
          frameCount: frameHashes.length,
          changedCount: computeFrameChanges(frameHashes).changedCount,
          changedFrames: computeFrameChanges(frameHashes).changedFrames,
          intervalMs: safeIntervalMs,
          frameHashes,
          montagePath: null,
          summary: null,
        };
      }

      let rawBuf = Buffer.from(typeof frame?.base64 === 'string' ? frame.base64 : '', 'base64');
      if (rawBuf.length === 0) {
        return {
          ok: false,
          error: 'empty_frame',
          frameCount: frameHashes.length,
          changedCount: computeFrameChanges(frameHashes).changedCount,
          changedFrames: computeFrameChanges(frameHashes).changedFrames,
          intervalMs: safeIntervalMs,
          frameHashes,
          montagePath: null,
          summary: null,
        };
      }

      let usedLocalCrop = false;
      if (parsedCrop && !frame?.roiApplied) {
        try {
          const croppedBuf = await cropFrameBufferIfNeeded(rawBuf, frame, parsedCrop, {
            execFileImpl,
            tempDir,
            timeoutMs: stepTimeoutMs,
          });
          if (croppedBuf !== rawBuf) {
            rawBuf = croppedBuf;
            usedLocalCrop = true;
          }
        } catch (err) {
          if (isBinaryUnavailable(err, 'ffmpeg')) {
            return {
              ok: false,
              error: 'ffmpeg_unavailable',
              frameCount: frameHashes.length,
              changedCount: computeFrameChanges(frameHashes).changedCount,
              changedFrames: computeFrameChanges(frameHashes).changedFrames,
              intervalMs: safeIntervalMs,
              frameHashes,
              montagePath: null,
              summary: null,
            };
          }
          // Fail-open to raw frame if local ROI crop encounters a non-ENOENT error.
        }
      }

      const frameHash = !usedLocalCrop && typeof frame?.sha256 === 'string' && frame.sha256.trim()
        ? frame.sha256.trim()
        : createHash('sha256').update(rawBuf).digest('hex');
      frameHashes.push(frameHash);

      const framePath = join(tempDir, `fast-cua-montage-${token}-f${i + 1}.jpg`);
      writeFileSync(framePath, rawBuf);
      framePaths.push(framePath);
    }

    const { changedFrames, changedCount } = computeFrameChanges(frameHashes);
    const montageRes = await buildMontageWithFfmpeg({
      framePaths,
      outPath: montagePath,
      execFileImpl,
      timeoutMs: Math.max(stepTimeoutMs, 15000),
    });

    if (!montageRes.ok) {
      return {
        ok: false,
        error: montageRes.error,
        ...(montageRes.detail ? { detail: montageRes.detail } : {}),
        frameCount: frameHashes.length,
        changedCount,
        changedFrames,
        intervalMs: safeIntervalMs,
        frameHashes,
        montagePath: null,
        summary: null,
      };
    }

    let summary = null;
    let summaryError = null;
    const promptText = String(prompt || '').trim();
    const apiKey = promptText
      ? resolveApiKey({ apiKey: explicitApiKey, secretProvider, apiKeyEnv, envFilePath })
      : '';

    if (promptText && apiKey) {
      try {
        const endpoint = normalizeChatCompletionsUrl(baseUrl);
        signal?.throwIfAborted();
        const montageBase64 = readFileSync(montagePath).toString('base64');
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(new Error('OBSERVE_TIMEOUT')), Math.max(stepTimeoutMs, 15000));
        const onExternalAbort = () => controller.abort(signal.reason || new Error('ABORTED'));
        signal?.addEventListener('abort', onExternalAbort, { once: true });

        try {
          const resp = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              max_tokens: 256,
              temperature: 0,
              messages: [
                { role: 'system', content: OBSERVE_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: `Prompt: ${promptText}\nFrames: ${frameHashes.length} (${montageRes.layout}), Interval: ${safeIntervalMs}ms, Changed transitions: ${changedCount}/${changedFrames.length}.`,
                    },
                    {
                      type: 'image_url',
                      image_url: { url: `data:image/jpeg;base64,${montageBase64}` },
                    },
                  ],
                },
              ],
            }),
            signal: controller.signal,
          });
          if (!resp.ok) {
            const errBody = await resp.text().catch(() => '');
            summaryError = `HTTP ${resp.status}${errBody ? `: ${redactSecrets(errBody.slice(0, 200), apiKey)}` : ''}`;
          } else {
            const payload = await resp.json();
            summary = redactSecrets(extractAssistantText(payload).trim(), apiKey) || null;
          }
        } finally {
          clearTimeout(timeoutId);
          signal?.removeEventListener('abort', onExternalAbort);
        }
      } catch (err) {
        summaryError = redactSecrets(err?.message || String(err), apiKey);
      }
    }

    return {
      ok: true,
      frameCount: frameHashes.length,
      changedCount,
      changedFrames,
      intervalMs: safeIntervalMs,
      frameHashes,
      montagePath,
      layout: montageRes.layout,
      summary,
      ...(summaryError ? { summaryError } : {}),
    };
  } finally {
    for (const p of framePaths) {
      try { rmSync(p, { force: true }); } catch { /* ignore */ }
    }
  }
}
