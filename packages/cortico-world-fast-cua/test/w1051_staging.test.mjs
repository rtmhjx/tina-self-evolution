import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import worldPlugin from '../index.mjs';
import { clampCropRect, parseCropRect, validateResample } from '../src/config.mjs';
import {
  buildMontageFilterComplex,
  clampObserveCount,
  clampObserveIntervalMs,
  computeFrameChanges,
  getMontageGrid,
  observeFrameChanges,
  resolveMontageSavePath,
} from '../src/montage.mjs';
import {
  clampOcrScale,
  locateTextInImage,
  matchTsvLines,
  parseTesseractTsv,
  readImageDimensions,
} from '../src/ocr_locate.mjs';
import { mapImageToScreen } from '../src/ril.mjs';
import { createWinHttpDriver } from '../src/win_http_driver.mjs';

function makeTestJpeg(width = 800, height = 600, extra = '') {
  const head = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  return extra ? Buffer.concat([head, Buffer.from(extra)]) : head;
}

function makeTestPngHeader(width = 400, height = 200) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeFakeToken(tag = 'w1051') {
  return ['tok', tag, '0123456789abcdef01234567'].join('-');
}

function makeFakeApiKey(tag = 'obs') {
  return ['sk', tag, '0123456789abcdef'].join('-');
}

test('parseCropRect, clampCropRect, and validateResample enforce bounds and defaults', () => {
  assert.equal(parseCropRect(undefined), null);
  assert.equal(parseCropRect(null), null);
  assert.equal(parseCropRect(''), null);

  assert.deepEqual(parseCropRect([10, 20, 310, 220]), {
    x1: 10,
    y1: 20,
    x2: 310,
    y2: 220,
    width: 300,
    height: 200,
    param: '10,20,310,220',
  });
  assert.deepEqual(parseCropRect(' -10, 0, 500, 300 '), {
    x1: -10,
    y1: 0,
    x2: 500,
    y2: 300,
    width: 510,
    height: 300,
    param: '-10,0,500,300',
  });

  assert.deepEqual(clampCropRect({ x1: -10, y1: -5, x2: 2000, y2: 400 }, 1920, 1080), {
    x1: 0,
    y1: 0,
    x2: 1920,
    y2: 400,
    width: 1920,
    height: 400,
  });
  assert.equal(clampCropRect({ x1: 2000, y1: 0, x2: 2200, y2: 100 }, 1920, 1080), null);

  assert.throws(() => parseCropRect([10, 20, 30]), /INVALID_CROP/);
  assert.throws(() => parseCropRect('10,20,10,40'), /INVALID_CROP/);
  assert.throws(() => parseCropRect('10,20,30,abc'), /INVALID_CROP/);
  assert.throws(() => parseCropRect('10.5,20,30,40'), /INVALID_CROP/);
  assert.throws(() => parseCropRect([10, 20, 30, true]), /INVALID_CROP/);
  assert.throws(() => parseCropRect({ x: 1 }), /INVALID_CROP/);

  assert.equal(validateResample(undefined), 'lanczos');
  assert.equal(validateResample(''), 'lanczos');
  assert.equal(validateResample('LANCZOS'), 'lanczos');
  assert.equal(validateResample(' bilinear '), 'bilinear');
  assert.throws(() => validateResample('nearest'), /INVALID_RESAMPLE/);
});

test('win_http_driver captureFrame forwards crop & resample and returns origWidth/origHeight without screenWidth clamp bug', async () => {
  const token = makeFakeToken('roi');
  const roiShot = makeTestJpeg(400, 200);
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    requests.push({
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      auth: req.headers.authorization || '',
    });
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    if (url.pathname === '/screenshot') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        width: 400,
        height: 200,
        orig_width: 800,
        orig_height: 400,
        crop_x: 0,
        crop_y: 0,
        format: 'jpeg',
        base64: roiShot.toString('base64'),
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: `http://127.0.0.1:${port}`,
      winBridgeToken: token,
    });

    const frame = await driver.captureFrame({
      windowGeom: { id: 'desktop', hwnd: '0x0', x: 0, y: 0, width: 1920, height: 1080, fullScreen: true },
      crop: [0, 0, 800, 400],
      resample: 'bilinear',
      maxWidth: 400,
      jpegQuality: 70,
    });

    assert.equal(requests[0].searchParams.crop, '0,0,800,400');
    assert.equal(requests[0].searchParams.resample, 'bilinear');
    assert.equal(frame.cropX, 0);
    assert.equal(frame.cropY, 0);
    assert.equal(frame.origWidth, 800);
    assert.equal(frame.origHeight, 400);
    assert.equal(frame.cropWidth, 800);
    assert.equal(frame.cropHeight, 400);
    assert.equal(frame.screenWidth, null);
    assert.equal(frame.screenHeight, null);
    assert.equal(frame.roiApplied, true);

    const mapped = mapImageToScreen(200, 100, frame);
    assert.equal(mapped.x, 400);
    assert.equal(mapped.y, 200);

    await assert.rejects(
      () => driver.captureFrame({ crop: 'bad' }),
      /INVALID_CROP/,
    );
    await assert.rejects(
      () => driver.captureFrame({ resample: 'bicubic' }),
      /INVALID_RESAMPLE/,
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('ocr_locate parses Tesseract TSV, aggregates CJK/ASCII lines, pinpoints single-char tokens, and maps screen coords', () => {
  assert.deepEqual(readImageDimensions(makeTestJpeg(1280, 720)), { width: 1280, height: 720 });
  assert.deepEqual(readImageDimensions(makeTestPngHeader(640, 360)), { width: 640, height: 360 });
  assert.equal(clampOcrScale(undefined), 2);
  assert.equal(clampOcrScale(0.5), 1);
  assert.equal(clampOcrScale(99), 3);

  const tsv = [
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '1\t1\t0\t0\t0\t0\t0\t0\t800\t400\t-1\t',
    '5\t1\t1\t1\t1\t1\t200\t40\t80\t40\t92.5\t商',
    '5\t1\t1\t1\t1\t2\t280\t40\t80\t40\t94.0\t店',
    '5\t1\t1\t1\t1\t3\t420\t40\t40\t40\t89.25\t库',
    '5\t1\t1\t1\t1\t4\t520\t40\t80\t40\t91.0\t社',
    '5\t1\t1\t1\t1\t5\t600\t40\t80\t40\t90.0\t区',
    '5\t1\t2\t1\t1\t1\t100\t120\t120\t36\t88.0\tSteam',
    '5\t1\t2\t1\t1\t2\t240\t120\t140\t36\t95.0\tLibrary',
  ].join('\n');

  const lines = parseTesseractTsv(tsv);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, '商店库社区');
  assert.equal(lines[1].text, 'Steam Library');

  // Mapping: 2x upscale of a cropped ROI starting at (100, 50) on a 1920x1080 screen
  const mapping = {
    baseX: 0,
    baseY: 0,
    localOffsetX: 100,
    localOffsetY: 50,
    actualScaleX: 2,
    actualScaleY: 2,
    imgToOrigX: 1,
    imgToOrigY: 1,
    screenWidth: 1920,
    screenHeight: 1080,
  };

  const singleChar = matchTsvLines(lines, '库', mapping);
  assert.equal(singleChar.length, 1);
  assert.equal(singleChar[0].text, '商店库社区');
  // Token '库' was at (420..460, 40..80) in 2x upscaled crop -> (210..230, 20..40) in crop -> (310..330, 70..90) on screen
  assert.deepEqual(singleChar[0].bbox, { x1: 310, y1: 70, x2: 330, y2: 90 });
  assert.equal(singleChar[0].x, 320);
  assert.equal(singleChar[0].y, 80);
  assert.equal(singleChar[0].confidence, 89.25);

  const asciiCi = matchTsvLines(lines, 'library', mapping);
  assert.equal(asciiCi.length, 1);
  assert.equal(asciiCi[0].text, 'Steam Library');
  assert.deepEqual(asciiCi[0].bbox, { x1: 220, y1: 110, x2: 290, y2: 128 });
  assert.equal(asciiCi[0].x, 255);
  assert.equal(asciiCi[0].y, 119);
});

test('locateTextInImage passes Lanczos + TSV CLI args, clamps scale, and handles missing ffmpeg/tesseract', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1051-ocr-'));
  const imgBuf = makeTestJpeg(1920, 1080);
  const calls = [];
  const sampleTsv = [
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '5\t1\t1\t1\t1\t1\t60\t30\t40\t30\t96.0\t库',
  ].join('\n');

  try {
    const okRes = await locateTextInImage({
      imageBuffer: imgBuf,
      screenWidth: 1920,
      screenHeight: 1080,
      crop: [100, 40, 500, 140],
      query: '库',
      scale: 9,
      tempDir,
      execFileImpl: async (bin, args) => {
        calls.push({ bin, args });
        if (bin === 'ffmpeg') {
          writeFileSync(args[args.length - 1], Buffer.from('stub-png'));
          return { stdout: '', stderr: '' };
        }
        if (bin === 'tesseract') {
          return { stdout: sampleTsv, stderr: '' };
        }
        throw new Error(`unexpected bin ${bin}`);
      },
    });

    assert.equal(okRes.ok, true);
    assert.equal(okRes.scale, 3); // clamped to max 3
    assert.equal(okRes.matches.length, 1);
    assert.deepEqual(okRes.matches[0].bbox, { x1: 120, y1: 50, x2: 133, y2: 60 });
    assert.equal(calls[0].bin, 'ffmpeg');
    assert.match(calls[0].args[calls[0].args.indexOf('-vf') + 1], /crop=400:100:100:40,scale=1200:300:flags=lanczos/);
    assert.equal(calls[1].bin, 'tesseract');
    assert.deepEqual(calls[1].args.slice(1), ['stdout', '-l', 'chi_sim+eng', '--psm', '11', 'tsv']);

    const noFfmpeg = await locateTextInImage({
      imageBuffer: imgBuf,
      query: '库',
      tempDir,
      execFileImpl: async () => {
        const err = new Error('spawn ffmpeg ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.deepEqual(noFfmpeg, { ok: false, error: 'ffmpeg_unavailable', matches: [] });

    const noTess = await locateTextInImage({
      imageBuffer: imgBuf,
      query: '库',
      tempDir,
      execFileImpl: async (bin, args) => {
        if (bin === 'ffmpeg') {
          writeFileSync(args[args.length - 1], Buffer.from('stub-png'));
          return { stdout: '', stderr: '' };
        }
        const err = new Error('spawn tesseract ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.deepEqual(noTess, { ok: false, error: 'tesseract_unavailable', matches: [] });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('montage helpers enforce bounds, path security, frame-diff counts, and decoupled architecture', async () => {
  assert.equal(clampObserveCount(undefined), 3);
  assert.equal(clampObserveCount(1), 2);
  assert.equal(clampObserveCount(10), 4);
  assert.equal(clampObserveIntervalMs(undefined), 1000);
  assert.equal(clampObserveIntervalMs(50), 200);
  assert.equal(clampObserveIntervalMs(99999), 5000);

  assert.deepEqual(computeFrameChanges(['a', 'a', 'a']), { changedFrames: [false, false], changedCount: 0 });
  assert.deepEqual(computeFrameChanges(['a', 'b', 'b', 'c']), { changedFrames: [true, false, true], changedCount: 2 });

  assert.deepEqual(getMontageGrid(2), { cols: 2, rows: 1, layout: '1x2' });
  assert.deepEqual(getMontageGrid(3), { cols: 3, rows: 1, layout: '1x3' });
  assert.deepEqual(getMontageGrid(4), { cols: 2, rows: 2, layout: '2x2' });
  assert.match(buildMontageFilterComplex(4, { withLabels: true }), /tile=2x2/);
  assert.match(buildMontageFilterComplex(3, { withLabels: true }), /tile=3x1/);
  assert.match(buildMontageFilterComplex(3, { withLabels: true }), /drawtext=text='F1'/);

  const debugDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1051-dbg-'));
  try {
    const relPath = resolveMontageSavePath('obs/run1.jpg', debugDir);
    assert.equal(relPath, join(debugDir, 'obs', 'run1.jpg'));
    const absOk = resolveMontageSavePath(join(debugDir, 'nested', 'm.jpg'), debugDir);
    assert.equal(absOk, join(debugDir, 'nested', 'm.jpg'));
    assert.throws(() => resolveMontageSavePath('../escape.jpg', debugDir), /INVALID_SAVE_PATH/);
    assert.throws(() => resolveMontageSavePath('/tmp/outside-file.jpg', debugDir), /INVALID_SAVE_PATH/);
    assert.throws(() => resolveMontageSavePath('bad\0name.jpg', debugDir), /INVALID_SAVE_PATH/);
  } finally {
    rmSync(debugDir, { recursive: true, force: true });
  }

  // Architecture invariant: cerebellum.mjs (cua_act) must never import montage.mjs
  const cerebellumSrc = readFileSync(fileURLToPath(new URL('../src/cerebellum.mjs', import.meta.url)), 'utf8');
  assert.equal(cerebellumSrc.includes('montage'), false);
});

test('FastCuaWorld routes cua_locate_text and cua_observe_change read-only, with optional VLM summary and real ffmpeg tile', async () => {
  const apiKey = makeFakeApiKey('observe');
  const baseDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1051-world-'));
  const debugDir = join(baseDir, 'debug');
  const tempDir = join(baseDir, 'tmp');
  const vlmCalls = [];
  let activateCalls = 0;

  const vlmServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    vlmCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: 'Progress bar moved from 20% to 80%.' } }],
    }));
  });
  await new Promise(resolve => vlmServer.listen(0, '127.0.0.1', resolve));
  const vlmUrl = `http://127.0.0.1:${vlmServer.address().port}/v1/chat/completions`;

  try {
    // 1. Create tiny real JPEG frames using local ffmpeg so montage runs end-to-end with real tile filter!
    mkdirSync(tempDir, { recursive: true });
    const frames = [];
    const { execFileSync } = await import('node:child_process');
    for (const color of ['red', 'green', 'blue']) {
      const f = join(tempDir, `${color}.jpg`);
      execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1`, '-frames:v', '1', f]);
      frames.push(readFileSync(f));
    }

    let capIdx = 0;
    const captureOptsSeen = [];
    const stubDriver = {
      display: 'win-http',
      async probeCapabilities() {
        return { ok: true, tools: { win_http_bridge: true, ffmpeg: true }, missing: [] };
      },
      async probeWindowState(pattern) {
        if (pattern === 'MINIMIZED') {
          return {
            viewable: null,
            hidden: { id: '0x404', hwnd: '0x404', title: 'Minimized', x: -32000, y: -32000, width: 800, height: 600, mapState: 'IsUnMapped' },
            candidatesCount: 1,
          };
        }
        return {
          viewable: { id: 'desktop', hwnd: '0x0', title: 'desktop', x: 0, y: 0, width: 1920, height: 1080, fullScreen: true, mapState: 'IsViewable' },
          hidden: null,
          candidatesCount: 1,
        };
      },
      async activateWindow() {
        activateCalls += 1;
        return { ok: true };
      },
      async captureFrame(opts) {
        captureOptsSeen.push(opts);
        const buf = frames[capIdx % frames.length];
        capIdx += 1;
        return {
          ok: true,
          mimeType: 'image/jpeg',
          base64: buf.toString('base64'),
          bytes: buf.length,
          sha256: `frame-hash-${capIdx}`,
          imageWidth: 320,
          imageHeight: 180,
          cropX: opts.crop ? 100 : 0,
          cropY: opts.crop ? 50 : 0,
          origWidth: opts.crop ? 640 : 1920,
          origHeight: opts.crop ? 360 : 1080,
          cropWidth: opts.crop ? 640 : 1920,
          cropHeight: opts.crop ? 360 : 1080,
          screenWidth: 1920,
          screenHeight: 1080,
          roiApplied: Boolean(opts.crop),
        };
      },
      async executeAction() {
        throw new Error('read-only tools must never executeAction');
      },
      async saveAnnotatedFrame() {
        throw new Error('unused');
      },
    };

    const ocrExecStub = async (bin, args) => {
      if (bin === 'ffmpeg') {
        writeFileSync(args[args.length - 1], Buffer.from('stub-png'));
        return { stdout: '', stderr: '' };
      }
      if (bin === 'tesseract') {
        return {
          stdout: [
            'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
            '5\t1\t1\t1\t1\t1\t40\t20\t20\t20\t95.0\t库',
          ].join('\n'),
          stderr: '',
        };
      }
      throw new Error(`unexpected bin: ${bin}`);
    };

    const world = worldPlugin.create({
      cfg: { driver: 'win_http', baseUrl: vlmUrl, debugDir },
      driver: stubDriver,
      apiKey,
      execFileImpl: ocrExecStub,
      observeSleepImpl: async () => {},
      tempDir,
    });
    const toolMap = Object.fromEntries(world.tools().map(t => [t.name, t]));

    // 1. cua_locate_text: driver mismatch rejected
    const mismatchWrap = await toolMap.cua_locate_text.handler({ query: '库', driver: 'x11' });
    assert.equal(mismatchWrap.failed, true);
    assert.equal(JSON.parse(mismatchWrap.text).reason, 'driver_mismatch');

    // 2. cua_locate_text: minimized window never triggers activateWindow
    const minWrap = await toolMap.cua_locate_text.handler({ query: '库', windowTitle: 'MINIMIZED' });
    assert.equal(minWrap.failed, true);
    assert.equal(JSON.parse(minWrap.text).reason, 'window_minimized');
    assert.equal(activateCalls, 0);

    // 3. cua_locate_text: forwards crop + lanczos and skips redundant local crop when roiApplied=true
    const locateRes = JSON.parse(await toolMap.cua_locate_text.handler({
      query: '库',
      crop: [100, 50, 740, 410],
      scale: 2,
    }));
    assert.equal(locateRes.ok, true);
    assert.equal(captureOptsSeen[0].crop, '100,50,740,410');
    assert.equal(captureOptsSeen[0].resample, 'lanczos');
    assert.equal(locateRes.matches.length, 1);
    // 320x180 -> orig 640x360 (x2), 2x OCR upscale cancels out -> (100+40, 50+20) .. (100+60, 50+40)
    assert.deepEqual(locateRes.matches[0].bbox, { x1: 140, y1: 70, x2: 160, y2: 90 });

    // 4. cua_observe_change: uses real ffmpeg tile filter, no prompt skips VLM
    const realWorld = worldPlugin.create({
      cfg: { driver: 'win_http', baseUrl: vlmUrl, debugDir },
      driver: stubDriver,
      apiKey,
      observeSleepImpl: async () => {},
      tempDir,
    });
    const realTools = Object.fromEntries(realWorld.tools().map(t => [t.name, t]));
    const obsNoPrompt = JSON.parse(await realTools.cua_observe_change.handler({
      count: 3,
      intervalMs: 200,
      savePath: 'obs/no-prompt.jpg',
    }));
    assert.equal(obsNoPrompt.ok, true);
    assert.equal(obsNoPrompt.frameCount, 3);
    assert.equal(obsNoPrompt.changedCount, 2);
    assert.deepEqual(obsNoPrompt.changedFrames, [true, true]);
    assert.equal(obsNoPrompt.intervalMs, 200);
    assert.equal(obsNoPrompt.layout, '1x3');
    assert.equal(obsNoPrompt.summary, null);
    assert.equal(existsSync(obsNoPrompt.montagePath), true);
    assert.equal(vlmCalls.length, 0);

    // 5. cua_observe_change: with prompt + apiKey produces VLM summary and 2x2 montage
    const obsPrompt = JSON.parse(await realTools.cua_observe_change.handler({
      count: 4,
      intervalMs: 500,
      prompt: 'Describe download progress change',
      savePath: 'obs/with-prompt.jpg',
    }));
    assert.equal(obsPrompt.ok, true);
    assert.equal(obsPrompt.frameCount, 4);
    assert.equal(obsPrompt.layout, '2x2');
    assert.equal(obsPrompt.summary, 'Progress bar moved from 20% to 80%.');
    assert.equal(existsSync(obsPrompt.montagePath), true);
    assert.equal(vlmCalls.length, 1);

    // 6. observeFrameChanges without API key skips VLM cleanly
    const obsNoKey = await observeFrameChanges({
      driver: stubDriver,
      count: 2,
      intervalMs: 200,
      prompt: 'Check status',
      debugDir,
      tempDir,
      apiKey: '',
      envFilePath: '/nonexistent/env',
      apiKeyEnv: 'UNSET_FAST_CUA_KEY_FOR_TEST',
      sleepImpl: async () => {},
    });
    assert.equal(obsNoKey.ok, true);
    assert.equal(obsNoKey.summary, null);
    assert.equal(vlmCalls.length, 1);

    // 7. cua_observe_change: driver mismatch, minimized window, savePath escape, and ffmpeg_unavailable
    const obsMismatch = await realTools.cua_observe_change.handler({ driver: 'x11' });
    assert.equal(obsMismatch.failed, true);
    assert.equal(JSON.parse(obsMismatch.text).reason, 'driver_mismatch');

    const obsMin = await realTools.cua_observe_change.handler({ windowTitle: 'MINIMIZED' });
    assert.equal(obsMin.failed, true);
    assert.equal(JSON.parse(obsMin.text).reason, 'window_minimized');
    assert.equal(activateCalls, 0);

    const obsEscape = await realTools.cua_observe_change.handler({ savePath: '../outside.jpg' });
    assert.equal(obsEscape.failed, true);
    assert.equal(JSON.parse(obsEscape.text).error, 'invalid_save_path');

    const obsNoFfmpeg = await observeFrameChanges({
      driver: stubDriver,
      count: 2,
      intervalMs: 200,
      debugDir,
      tempDir,
      sleepImpl: async () => {},
      execFileImpl: async () => {
        const err = new Error('spawn ffmpeg ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.equal(obsNoFfmpeg.ok, false);
    assert.equal(obsNoFfmpeg.error, 'ffmpeg_unavailable');
    assert.equal(obsNoFfmpeg.frameCount, 2);
    assert.equal(obsNoFfmpeg.montagePath, null);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
    await new Promise(resolve => vlmServer.close(resolve));
  }
});
