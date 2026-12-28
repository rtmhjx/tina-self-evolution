import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { FastCuaWorld } from '../index.mjs';
import {
  DEFAULT_OCR_BACKEND,
  DEFAULT_PPOCR_DET_HEIGHT,
  DEFAULT_PPOCR_DET_THR,
  DEFAULT_PPOCR_DET_WIDTH,
  DEFAULT_PPOCR_ENABLED,
  DEFAULT_PPOCR_IDLE_TIMEOUT_MS,
  DEFAULT_PPOCR_MAX_BOXES,
  DEFAULT_PPOCR_MODEL_DIR,
  DEFAULT_PPOCR_PYTHON,
  DEFAULT_PPOCR_THREADS,
  DEFAULT_PPOCR_TIMEOUT_MS,
  defaults,
  resolveSettings,
  validateOcrBackend,
} from '../src/config.mjs';
import {
  PPOCR_BACKEND_NAME,
  createPpocrWorkerClient,
  locateTextInImage,
  matchPpocrLines,
} from '../src/ocr_locate.mjs';
import { createWin3TierRouter } from '../src/win_3tier_router.mjs';
import { createWinHttpDriver } from '../src/win_http_driver.mjs';
import { createX11Driver } from '../src/x11_driver.mjs';

function makeTestJpeg(width = 1920, height = 1080) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

function createFakeSpawn(handler) {
  const spawns = [];
  let nextPid = 41000;
  function spawnImpl(cmd, args, opts) {
    const proc = new EventEmitter();
    proc.pid = nextPid++;
    proc.killed = false;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.unref = () => {};
    const rec = { cmd, args, opts, proc, requests: [], signals: [] };
    spawns.push(rec);

    proc.kill = sig => {
      rec.signals.push(sig);
      if (!proc.killed) {
        proc.killed = true;
        queueMicrotask(() => proc.emit('exit', null, sig || 'SIGKILL'));
      }
      return true;
    };

    let buf = '';
    proc.stdin.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line);
          rec.requests.push(msg);
          Promise.resolve(handler(msg, rec, spawns.length - 1)).catch(() => {});
        }
        nl = buf.indexOf('\n');
      }
    });

    return proc;
  }
  return { spawnImpl, spawns };
}

test('config defaults and validation support optional PP-OCRv6 CPU settings without breaking x11 defaults', () => {
  const def = defaults();
  assert.equal(def.driver, 'x11');
  assert.equal(def.ppocrEnabled, DEFAULT_PPOCR_ENABLED);
  assert.equal(def.ppocrEnabled, false);
  assert.equal(def.ocrBackend, DEFAULT_OCR_BACKEND);
  assert.equal(def.ocrBackend, 'winrt');
  assert.equal(def.ppocrPython, DEFAULT_PPOCR_PYTHON);
  assert.equal(def.ppocrModelDir, DEFAULT_PPOCR_MODEL_DIR);
  assert.equal(def.ppocrDetWidth, DEFAULT_PPOCR_DET_WIDTH);
  assert.equal(def.ppocrDetWidth, 960);
  assert.equal(def.ppocrDetHeight, DEFAULT_PPOCR_DET_HEIGHT);
  assert.equal(def.ppocrDetHeight, 544);
  assert.equal(def.ppocrThreads, DEFAULT_PPOCR_THREADS);
  assert.equal(def.ppocrThreads, 4);
  assert.equal(def.ppocrMaxBoxes, DEFAULT_PPOCR_MAX_BOXES);
  assert.equal(def.ppocrMaxBoxes, 150);
  assert.equal(def.ppocrDetThr, DEFAULT_PPOCR_DET_THR);
  assert.equal(def.ppocrTimeoutMs, DEFAULT_PPOCR_TIMEOUT_MS);
  assert.equal(def.ppocrIdleTimeoutMs, DEFAULT_PPOCR_IDLE_TIMEOUT_MS);

  const autoCfg = resolveSettings({ cfg: { ppocrEnabled: true } });
  assert.equal(autoCfg.ocrBackend, 'auto');

  const clamped = resolveSettings({
    cfg: {
      ocrBackend: 'PPOCR_CPU',
      ppocrDetWidth: 9999,
      ppocrDetHeight: 10,
      ppocrThreads: 99,
      ppocrMaxBoxes: 9999,
      ppocrDetThr: 5,
      ppocrTimeoutMs: 1,
      ppocrIdleTimeoutMs: 0,
    },
  });
  assert.equal(clamped.ocrBackend, 'ppocr_cpu');
  assert.equal(clamped.ppocrDetWidth, 2048);
  assert.equal(clamped.ppocrDetHeight, 64);
  assert.equal(clamped.ppocrThreads, 16);
  assert.equal(clamped.ppocrMaxBoxes, 500);
  assert.equal(clamped.ppocrDetThr, 0.99);
  assert.equal(clamped.ppocrTimeoutMs, 500);
  assert.equal(clamped.ppocrIdleTimeoutMs, 0);

  assert.equal(validateOcrBackend('auto'), 'auto');
  assert.throws(() => validateOcrBackend('invalid_backend'), /INVALID_OCR_BACKEND/);
  assert.throws(() => resolveSettings({ cfg: { ppocrModelDir: '/models/../secret' } }), /INVALID_PPOCR_MODEL_DIR/);
  assert.throws(() => resolveSettings({ cfg: { ppocrPython: '/usr/bin/python\0bad' } }), /INVALID_PPOCR_PYTHON/);
});

test('createPpocrWorkerClient reuses one persistent CPU worker, handles split JSON chunks, timeout recycle, and ENOENT', async () => {
  const jpeg = makeTestJpeg(1920, 1080);
  const { spawnImpl, spawns } = createFakeSpawn((msg, rec, spawnIdx) => {
    if (msg.op === 'shutdown') {
      rec.proc.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, op: 'shutdown' })}\n`);
      rec.proc.killed = true;
      queueMicrotask(() => rec.proc.emit('exit', 0, null));
      return;
    }
    if (msg.op === 'ping') {
      rec.proc.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, op: 'ping', loaded: true })}\n`);
      return;
    }
    if (msg.op === 'ocr' && spawnIdx === 0 && rec.requests.length === 2) {
      // Simulate a hung worker on request #2 to verify timeout + recycle
      return;
    }
    const payload = JSON.stringify({
      id: msg.id,
      ok: true,
      op: 'ocr',
      backend: PPOCR_BACKEND_NAME,
      providers: ['CPUExecutionProvider'],
      crop_x: 0,
      crop_y: 0,
      lines: [{ text: '我知道了', bbox: [926, 627, 64, 24], center: [958, 639], confidence: 1.0 }],
      timing_ms: { total_ms: 88.2 },
    });
    // Deliver split chunks with non-JSON preamble noise
    rec.proc.stdout.write(`noise-line\n${payload.slice(0, 20)}`);
    setTimeout(() => rec.proc.stdout.write(`${payload.slice(20)}\n`), 5);
  });

  const client = createPpocrWorkerClient({
    spawnImpl,
    timeoutMs: 120,
    idleTimeoutMs: 0,
  });

  const r1 = await client.recognize({ imageBuffer: jpeg });
  assert.equal(r1.ok, true);
  assert.equal(r1.backend, PPOCR_BACKEND_NAME);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].opts.env.CUDA_VISIBLE_DEVICES, '');
  assert.equal(spawns[0].opts.env.OMP_NUM_THREADS, '4');
  assert.ok(spawns[0].args.includes('--det-width') && spawns[0].args.includes('960'));
  assert.ok(spawns[0].args.includes('--det-height') && spawns[0].args.includes('544'));
  assert.ok(spawns[0].args.includes('--threads') && spawns[0].args.includes('4'));
  assert.ok(spawns[0].args.includes('--max-boxes') && spawns[0].args.includes('150'));

  // Request #2 hangs -> times out and kills worker #0
  const r2 = await client.recognize({ imageBuffer: jpeg, timeoutMs: 100 });
  assert.equal(r2.ok, false);
  assert.equal(r2.error_code, 'ppocr_timeout');
  assert.ok(spawns[0].signals.includes('SIGKILL'));

  // Request #3 restarts a fresh worker #1 seamlessly and reuses it for ping
  const r3 = await client.recognize({ imageBuffer: jpeg });
  assert.equal(r3.ok, true);
  const p = await client.ping();
  assert.equal(p.ok, true);
  assert.equal(spawns.length, 2);
  assert.equal(client.stats().restartCount, 1);
  assert.equal(client.stats().spawnCount, 2);

  await client.dispose();
  assert.equal(client.stats().disposed, true);
  assert.equal(client.stats().running, false);
  const afterDispose = await client.recognize({ imageBuffer: jpeg });
  assert.equal(afterDispose.ok, false);
  assert.equal(afterDispose.error_code, 'ppocr_disposed');

  // ENOENT spawn error
  const missingClient = createPpocrWorkerClient({
    spawnImpl: () => {
      const err = new Error('spawn /missing/python ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  const missingRes = await missingClient.recognize({ imageBuffer: jpeg });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.error_code, 'ppocr_unavailable');
  await missingClient.dispose();
});

test('createPpocrWorkerClient auto-reaps idle worker and handles unexpected exit stderr tail', async () => {
  const { spawnImpl, spawns } = createFakeSpawn((msg, rec) => {
    if (msg.op === 'shutdown') {
      rec.proc.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, op: 'shutdown' })}\n`);
      rec.proc.killed = true;
      queueMicrotask(() => rec.proc.emit('exit', 0, null));
      return;
    }
    rec.proc.stderr.write('boom_detail');
    rec.proc.killed = true;
    queueMicrotask(() => rec.proc.emit('exit', 1, null));
  });

  const client = createPpocrWorkerClient({ spawnImpl, idleTimeoutMs: 1000 });
  const res = await client.ping();
  assert.equal(res.ok, false);
  assert.equal(res.error_code, 'ppocr_worker_exited');
  assert.match(res.error, /boom_detail/);
  assert.equal(spawns.length, 1);
  await client.dispose();
});

test('locateTextInImage supports ppocr_cpu backend, auto fallback from missing tesseract, and screen mapping', async () => {
  const imgBuf = makeTestJpeg(1920, 1080);
  const stubCalls = [];
  const stubClient = {
    async recognize(req) {
      stubCalls.push(req);
      return {
        ok: true,
        backend: PPOCR_BACKEND_NAME,
        providers: ['CPUExecutionProvider'],
        crop_x: req.crop ? req.crop[0] : 0,
        crop_y: req.crop ? req.crop[1] : 0,
        det_input_wh: [960, 544],
        max_boxes: 150,
        lines: [
          { text: '我知道了', bbox: [26, 27, 64, 24], center: [58, 39], confidence: 1.0 },
          { text: '无关文字', bbox: [0, 0, 40, 20], center: [20, 10], confidence: 0.9 },
        ],
        timing_ms: { total_ms: 112.4 },
      };
    },
    async dispose() {},
  };

  // Explicit ppocr_cpu with crop + orig/image scale
  const direct = await locateTextInImage({
    imageBuffer: imgBuf,
    imageWidth: 960,
    imageHeight: 540,
    origWidth: 1920,
    origHeight: 1080,
    screenWidth: 1920,
    screenHeight: 1080,
    crop: [1000, 600, 1400, 800],
    query: '我知道了',
    backend: 'ppocr_cpu',
    ppocrClient: stubClient,
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.backend, PPOCR_BACKEND_NAME);
  assert.deepEqual(stubCalls[0].crop, [500, 300, 700, 400]);
  assert.equal(direct.matches.length, 1);
  // local (500+26, 300+27, w=64, h=24) scaled x2 -> (1052, 654, 1180, 702)
  assert.deepEqual(direct.matches[0].bbox, { x1: 1052, y1: 654, x2: 1180, y2: 702 });
  assert.equal(direct.matches[0].x, 1116);
  assert.equal(direct.matches[0].y, 678);

  // Auto fallback when ffmpeg is missing
  const autoRes = await locateTextInImage({
    imageBuffer: imgBuf,
    query: '我知道了',
    backend: 'auto',
    ppocrClient: stubClient,
    execFileImpl: async () => {
      const err = new Error('spawn ffmpeg ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.backend, PPOCR_BACKEND_NAME);
  assert.deepEqual(autoRes.fallback_reasons, ['ffmpeg_unavailable']);

  // Invalid backend rejected
  const bad = await locateTextInImage({ imageBuffer: imgBuf, query: 'x', backend: 'gpu_magic' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_backend');

  // Empty query returns sorted matches from matchPpocrLines
  const all = matchPpocrLines(
    [
      { text: 'B', bbox: [50, 100, 20, 10], confidence: 0.9 },
      { text: 'A', bbox: [10, 10, 20, 10], confidence: 0.8 },
    ],
    '',
    {},
    { maxMatches: 10 },
  );
  assert.deepEqual(all.map(m => m.text), ['A', 'B']);
});

test('win_3tier_router falls back from WinRT 501/timeout to persistent PP-OCRv6 CPU and preserves 9-key driver contract', async () => {
  const x11Keys = Object.keys(createX11Driver({ display: ':21' })).sort();
  const jpeg = makeTestJpeg(1920, 1080);
  const workerCalls = [];
  let disposeCount = 0;
  const ppocrClient = {
    async recognize(req) {
      workerCalls.push(req);
      return {
        ok: true,
        backend: PPOCR_BACKEND_NAME,
        providers: ['CPUExecutionProvider'],
        crop_x: 0,
        crop_y: 0,
        lines: [
          { text: '我知道了', bbox: [926, 627, 64, 24], center: [958, 639], confidence: 1.0 },
          { text: 'MENU 菜单', bbox: [1562, 961, 228, 29], center: [1676, 976], confidence: 0.936 },
        ],
        timing_ms: { total_ms: 95.0 },
      };
    },
    async dispose() {
      disposeCount += 1;
    },
  };

  let ocrMode = '501';
  const actionBodies = [];
  const winFetch = async (url, opts) => {
    const { pathname } = new URL(url);
    if (pathname === '/ocr') {
      if (ocrMode === '501') {
        return Response.json({ ok: false, error_code: 'ocr_unavailable', error: 'no winrt' }, { status: 501 });
      }
      if (ocrMode === 'hit') {
        return Response.json({
          ok: true,
          lang: 'zh-Hans-CN',
          backend: 'mss',
          lines: [{ text: '我知道了', bbox: [893, 622, 132, 31] }],
        });
      }
      if (ocrMode === 'miss') {
        return Response.json({ ok: true, lang: 'zh-Hans-CN', backend: 'mss', lines: [] });
      }
      if (ocrMode === 'timeout') {
        await new Promise((resolve, reject) => {
          const id = setTimeout(resolve, 400);
          opts.signal?.addEventListener('abort', () => {
            clearTimeout(id);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
        return Response.json({ ok: true, lines: [] });
      }
    }
    if (pathname === '/screenshot') {
      return new Response(jpeg, {
        status: 200,
        headers: {
          'content-type': 'image/jpeg',
          'x-cua-width': '1920',
          'x-cua-height': '1080',
          'x-cua-orig-width': '1920',
          'x-cua-orig-height': '1080',
          'x-cua-crop-x': '0',
          'x-cua-crop-y': '0',
          'x-cua-format': 'jpeg',
        },
      });
    }
    if (pathname === '/action') {
      actionBodies.push(JSON.parse(opts.body));
      return Response.json({ ok: true, method: 'sendinput_mouse' });
    }
    return Response.json({ ok: true, screen: { width: 1920, height: 1080 } });
  };

  // 1) Driver contract preserved
  const winDriver = createWinHttpDriver({
    winBridgeUrl: 'http://win.test',
    winBridgeToken: 'tok-test',
    ppocrEnabled: true,
    ppocrClient,
    ocrTimeoutMs: 120,
    fetchImpl: winFetch,
  });
  assert.deepEqual(Object.keys(winDriver).sort(), x11Keys);
  assert.equal(Object.keys(winDriver).length, 9);
  assert.equal(Object.getOwnPropertyDescriptor(winDriver, 'locateTarget').enumerable, false);
  assert.equal(Object.getOwnPropertyDescriptor(winDriver, 'disposeLocalOcr').enumerable, false);

  // 2) WinRT 200 hit skips PP-OCRv6 entirely
  ocrMode = 'hit';
  const hitWinrt = await winDriver.locateTarget({ query: '我知道了', fullScreen: true });
  assert.equal(hitWinrt.tier, 'ocr');
  assert.equal(hitWinrt.backend, 'mss');
  assert.equal(workerCalls.length, 0);

  // 3) WinRT 501 falls back seamlessly to PP-OCRv6 CPU
  ocrMode = '501';
  const fb501 = await winDriver.locateTarget({ query: '我知道了', fullScreen: true });
  assert.equal(fb501.ok, true);
  assert.equal(fb501.tier, 'ocr');
  assert.equal(fb501.backend, PPOCR_BACKEND_NAME);
  assert.deepEqual(fb501.bbox, [926, 627, 64, 24]);
  assert.deepEqual(fb501.center, [958, 639]);
  assert.ok(fb501.fallback_reasons.includes('ocr_501_ocr_unavailable'));
  assert.ok(fb501.fallback_reasons.includes('ocr_fallback_ppocrv6_cpu'));
  assert.equal(typeof fb501.timings_ms.ppocr_ms, 'number');
  assert.equal(typeof fb501.timings_ms.ocr_capture_ms, 'number');
  assert.equal(workerCalls.length, 1);

  // 4) WinRT timeout falls back seamlessly to PP-OCRv6 CPU
  ocrMode = 'timeout';
  const fbTimeout = await winDriver.locateTarget({ query: 'MENU 菜单', fullScreen: true, ocrTimeoutMs: 100 });
  assert.equal(fbTimeout.ok, true);
  assert.equal(fbTimeout.tier, 'ocr');
  assert.equal(fbTimeout.backend, PPOCR_BACKEND_NAME);
  assert.deepEqual(fbTimeout.center, [1676, 975]);
  assert.ok(fbTimeout.fallback_reasons.includes('ocr_timeout'));
  assert.ok(fbTimeout.fallback_reasons.includes('ocr_fallback_ppocrv6_cpu'));
  assert.equal(workerCalls.length, 2);

  // 5) WinRT 200 miss stays ocr_miss when ppocrFallbackOnMiss is false, falls back when true
  ocrMode = 'miss';
  const missNoFb = await winDriver.locateTarget({ query: '我知道了', fullScreen: true, fallbackToVision: false });
  assert.equal(missNoFb.tier, 'vision');
  assert.ok(missNoFb.fallback_reasons.includes('ocr_miss'));
  assert.equal(workerCalls.length, 2);

  const missWithFb = await winDriver.locateTarget({
    query: '我知道了',
    fullScreen: true,
    ppocrFallbackOnMiss: true,
  });
  assert.equal(missWithFb.tier, 'ocr');
  assert.equal(missWithFb.backend, PPOCR_BACKEND_NAME);
  assert.equal(workerCalls.length, 3);

  // 6) Explicit ocrBackend='ppocr_cpu' on local frame skips all HTTP calls
  const localOnlyRouter = createWin3TierRouter({
    ocrBackend: 'ppocr_cpu',
    ppocrClient,
    fetchImpl: async () => {
      throw new Error('must not touch network');
    },
  });
  const localHit = await localOnlyRouter.locate({
    query: '我知道了',
    fullScreen: true,
    imageBuffer: jpeg,
  });
  assert.equal(localHit.ok, true);
  assert.equal(localHit.tier, 'ocr');
  assert.equal(localHit.backend, PPOCR_BACKEND_NAME);
  assert.deepEqual(localHit.center, [958, 639]);
  assert.equal(localHit.timings_ms.ocr_capture_ms, 0);
  await localOnlyRouter.dispose();

  // 7) Full FastCuaWorld cua_act fastTarget flow completes with vlmCalls: 0 on WinRT 501 + PP-OCRv6 hit
  //    and stop() cleans up owned persistent worker cleanly.
  ocrMode = '501';
  let ownedSpawnDisposeCalls = 0;
  const { spawnImpl } = createFakeSpawn((msg, rec) => {
    if (msg.op === 'shutdown') {
      ownedSpawnDisposeCalls += 1;
      rec.proc.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, op: 'shutdown' })}\n`);
      rec.proc.killed = true;
      queueMicrotask(() => rec.proc.emit('exit', 0, null));
      return;
    }
    rec.proc.stdout.write(`${JSON.stringify({
      id: msg.id,
      ok: true,
      op: 'ocr',
      backend: PPOCR_BACKEND_NAME,
      providers: ['CPUExecutionProvider'],
      crop_x: 0,
      crop_y: 0,
      lines: [{ text: '我知道了', bbox: [926, 627, 64, 24], center: [958, 639], confidence: 1.0 }],
      timing_ms: { total_ms: 50.0 },
    })}\n`);
  });

  const world = new FastCuaWorld({
    cfg: {
      driver: 'win_http',
      winBridgeUrl: 'http://win.test',
      winBridgeToken: 'tok-test',
      ppocrEnabled: true,
      ppocrIdleTimeoutMs: 0,
    },
    winBridgeFetchImpl: winFetch,
  });
  // Swap driver to test owned persistent worker disposal via world.stop()
  world.driver = createWinHttpDriver({
    winBridgeUrl: 'http://win.test',
    winBridgeToken: 'tok-test',
    ppocrEnabled: true,
    ppocrIdleTimeoutMs: 0,
    ppocrSpawnImpl: spawnImpl,
    fetchImpl: winFetch,
  });
  const actRes = await world.handleAct({
    goal: '点击我知道了',
    fastTarget: { text: '我知道了', fullScreen: true, action: 'click' },
  });
  assert.equal(actRes.ok, true);
  assert.equal(actRes.tier, 'ocr');
  assert.equal(actRes.vlmCalls, 0);
  assert.deepEqual(actRes.center, [958, 639]);
  assert.deepEqual(actRes.bbox, [926, 627, 64, 24]);
  assert.ok(actRes.fallback_reasons.includes('ocr_501_ocr_unavailable'));
  assert.ok(actRes.fallback_reasons.includes('ocr_fallback_ppocrv6_cpu'));
  assert.deepEqual(actionBodies, [{ type: 'click', x: 958, y: 639 }]);
  await world.stop();
  assert.equal(ownedSpawnDisposeCalls, 1);

  // Dispose on injected client router must NOT dispose caller-owned client
  await winDriver.disposeLocalOcr();
  assert.equal(disposeCount, 0);

  // 8) Local PP-OCRv6 miss gracefully falls through to Tier 3 Vision with full diagnostics
  ocrMode = '501';
  const missRouter = createWin3TierRouter({
    winBridgeUrl: 'http://win.test',
    winBridgeToken: 'tok-test',
    ppocrEnabled: true,
    ppocrClient: {
      async recognize() {
        return {
          ok: true,
          backend: PPOCR_BACKEND_NAME,
          providers: ['CPUExecutionProvider'],
          crop_x: 0,
          crop_y: 0,
          lines: [{ text: '无关', bbox: [10, 10, 40, 20], confidence: 0.9 }],
        };
      },
      async dispose() {},
    },
    captureFrameFn: async () => ({
      ok: true,
      base64: jpeg.toString('base64'),
      imageWidth: 1920,
      imageHeight: 1080,
      origWidth: 1920,
      origHeight: 1080,
      cropX: 0,
      cropY: 0,
    }),
    fetchImpl: winFetch,
  });
  const ppocrMissRes = await missRouter.locate({ query: '找不到目标', fullScreen: true });
  assert.equal(ppocrMissRes.ok, true);
  assert.equal(ppocrMissRes.tier, 'vision');
  assert.ok(ppocrMissRes.fallback_reasons.includes('ocr_501_ocr_unavailable'));
  assert.ok(ppocrMissRes.fallback_reasons.includes('ocr_fallback_ppocrv6_cpu'));
  assert.ok(ppocrMissRes.fallback_reasons.includes('ppocr_miss'));
  assert.equal(typeof ppocrMissRes.timings_ms.ppocr_ms, 'number');
  assert.equal(typeof ppocrMissRes.timings_ms.vision_ms, 'number');
  await missRouter.dispose();
});

test('createPpocrWorkerClient idle timer reaps inactive worker automatically', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let shutdowns = 0;
  const { spawnImpl, spawns } = createFakeSpawn((msg, rec) => {
    if (msg.op === 'shutdown') {
      shutdowns += 1;
      rec.proc.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, op: 'shutdown' })}\n`);
      rec.proc.killed = true;
      queueMicrotask(() => rec.proc.emit('exit', 0, null));
      return;
    }
    rec.proc.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, op: 'ping', loaded: false })}\n`);
  });

  const client = createPpocrWorkerClient({ spawnImpl, idleTimeoutMs: 1000 });
  const r = await client.ping();
  assert.equal(r.ok, true);
  assert.equal(client.stats().running, true);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shutdowns, 1);
  assert.equal(client.stats().running, false);
  assert.equal(spawns.length, 1);
  await client.dispose();
});
