import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import test from 'node:test';
import { extractKeyFromEnvFile, redactSecrets, runCerebellumLoop } from '../src/cerebellum.mjs';
import {
  DEFAULT_OSCILLATION_WINDOW,
  DEFAULT_REPEAT_CLICK_LIMIT,
  DEFAULT_REPEAT_COORD_TOLERANCE_PX,
  defaults,
  resolveSettings,
  validateDebugDir,
} from '../src/config.mjs';
import {
  buildCrosshairFilter,
  buildXdotoolArgs,
  createX11Driver,
  needsClipboardType,
  parseWindowTree,
  readJpegDimensions,
  sanitizeRunId,
  writeClipboardXclip,
} from '../src/x11_driver.mjs';

function makeFakeSecret(label = 'mock') {
  return ['sk', label, '9876543210abcdef'].join('-');
}

function makeMinimalJpeg(width = 800, height = 600) {
  // Minimal valid JPEG SOI + SOF0 marker bytes for readJpegDimensions testing.
  const buf = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  return buf;
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let bodyJson = null;
    try {
      bodyJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      bodyJson = null;
    }
    handler({ req, res, bodyJson, bodyText });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function makeStubDriver({ hashes, windowGeom = { id: '0x1e00003', title: 'QQ', x: 240, y: 73, width: 800, height: 600 } } = {}) {
  let captureIdx = 0;
  const executed = [];
  const planned = [];
  return {
    executed,
    planned,
    async probeCapabilities() {
      return { ok: true, tools: { scrot: true, xdotool: true, xwininfo: true, ffmpeg: true }, missing: [] };
    },
    async findWindowGeometry(pattern) {
      if (pattern === 'MISSING') return null;
      return windowGeom;
    },
    async captureFrame() {
      const idx = captureIdx++;
      const hash = hashes ? hashes[Math.min(idx, hashes.length - 1)] : `hash-step-${idx}`;
      return {
        ok: true,
        mimeType: 'image/jpeg',
        base64: Buffer.from(`fake-jpeg-${idx}`).toString('base64'),
        bytes: 1234,
        sha256: hash,
        imageWidth: 400,
        imageHeight: 300,
        cropX: windowGeom.x,
        cropY: windowGeom.y,
        cropWidth: windowGeom.width,
        cropHeight: windowGeom.height,
        screenWidth: 1280,
        screenHeight: 720,
        windowGeom,
        captureMs: 5 + idx,
      };
    },
    async executeAction(action, opts = {}) {
      if (opts.dryRun) {
        planned.push(action);
        return { ok: true, dryRun: true, executed: false, command: 'xdotool', args: ['mousemove', '--sync', String(action.x ?? 0), String(action.y ?? 0)], actMs: 1 };
      }
      executed.push(action);
      return { ok: true, dryRun: false, executed: true, command: 'xdotool', args: ['mousemove', '--sync', String(action.x ?? 0), String(action.y ?? 0)], actMs: 2 };
    },
  };
}

test('cerebellum executes full 3-step QQ sticker click -> select -> done loop', async () => {
  const replies = [
    'click!150,260',          // bare syntax without guillemets
    '«click!210,205»',        // bracketed syntax
    '«done!"sent"»',
  ];
  const requests = [];
  const server = await startMockServer(({ req, res, bodyJson }) => {
    requests.push({ auth: req.headers.authorization, body: bodyJson });
    const content = replies[requests.length - 1];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 100, completion_tokens: 6, total_tokens: 106 },
    }));
  });

  try {
    const driver = makeStubDriver();
    const apiKey = makeFakeSecret('loop');
    const result = await runCerebellumLoop({
      goal: 'send cat sticker',
      windowTitle: 'QQ',
      baseUrl: server.url,
      apiKey,
      driver,
      maxSteps: 6,
    });

    assert.equal(result.ok, true);
    assert.equal(result.reason, 'done');
    assert.equal(result.doneReason, 'sent');
    assert.equal(result.stepCount, 3);
    assert.equal(driver.executed.length, 2);

    // 400x300 frame mapped to 800x600 window at (240, 73) => scale 2x
    assert.deepEqual(driver.executed[0], { type: 'click', x: 240 + 300, y: 73 + 520 });
    assert.deepEqual(driver.executed[1], { type: 'click', x: 240 + 420, y: 73 + 410 });
    assert.equal(result.usage.promptTokens, 300);
    assert.equal(result.usage.completionTokens, 18);
    assert.equal(result.usage.totalTokens, 318);
    assert.equal(typeof result.totalMs, 'number');
    assert.equal(result.steps[0].captureMs, 5);
    assert.equal(typeof result.steps[0].vlmMs, 'number');
    assert.equal(result.steps[0].actMs, 2);

    // Verify stateless single-turn request format & DeepSeek defaults
    assert.equal(requests.length, 3);
    for (const r of requests) {
      assert.equal(r.body.model, 'deepseek-chat');
      assert.equal(r.body.max_tokens, 48);
      assert.equal(r.body.temperature, 0);
      assert.equal(r.body.messages.length, 2);
      assert.equal(r.auth, `Bearer ${apiKey}`);
    }
    assert.equal(JSON.stringify(result).includes(apiKey), false);
  } finally {
    await server.close();
  }
});

test('cerebellum dryRun records planned actions with zero real clicks', async () => {
  const replies = ['«click!100,100»', '«done!"dry_ok"»'];
  let idx = 0;
  const server = await startMockServer(({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: replies[idx++] } }],
      usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
    }));
  });

  try {
    const driver = makeStubDriver();
    const res = await runCerebellumLoop({
      goal: 'dry run test',
      baseUrl: server.url,
      apiKey: makeFakeSecret('dry'),
      driver,
      dryRun: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(driver.executed.length, 0);
    assert.equal(driver.planned.length, 1);
    assert.equal(res.steps[0].executed, false);
    assert.equal(res.steps[0].dryRun, true);
  } finally {
    await server.close();
  }
});

test('cerebellum respects explicit step budgets above and below 12', async () => {
  let stepNum = 0;
  const server = await startMockServer(({ res }) => {
    stepNum++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: `click!${10 + stepNum * 30},20` } }],
      usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
    }));
  });

  try {
    const driver = makeStubDriver();
    const shortRes = await runCerebellumLoop({
      goal: 'loop forever',
      baseUrl: server.url,
      apiKey: makeFakeSecret('cap1'),
      driver,
      maxSteps: 2,
    });
    assert.equal(shortRes.ok, false);
    assert.equal(shortRes.reason, 'max_steps_exceeded');
    assert.equal(shortRes.stepCount, 2);

    stepNum = 0;
    const longRes = await runCerebellumLoop({
      goal: 'longer budget',
      baseUrl: server.url,
      apiKey: makeFakeSecret('cap2'),
      driver: makeStubDriver(),
      maxSteps: 18,
    });
    assert.equal(longRes.ok, false);
    assert.equal(longRes.reason, 'max_steps_exceeded');
    assert.equal(longRes.maxSteps, 18);
    assert.equal(longRes.stepCount, 18);
  } finally {
    await server.close();
  }
});

test('cerebellum trips stuck_repeat_action after 3 identical clicks on unchanged frame', async () => {
  const server = await startMockServer(({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: 'click!120,140' } }],
      usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
    }));
  });

  try {
    const driver = makeStubDriver({ hashes: ['same-frame-sha'] });
    const res = await runCerebellumLoop({
      repeatClickLimit: 3,
      goal: 'stuck test',
      baseUrl: server.url,
      apiKey: makeFakeSecret('stuck'),
      driver,
      maxSteps: 6,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'stuck_repeat_action');
    assert.equal(res.stepCount, 3);
    assert.equal(res.steps[2].tripped, 'stuck_repeat_action');
    assert.equal(driver.executed.length, 2); // 3rd redundant click prevented
  } finally {
    await server.close();
  }
});

test('cerebellum handles upstream 500 and 429 cleanly without leaking apiKey', async () => {
  const apiKey = makeFakeSecret('leakcheck');
  for (const [status, expectedReason] of [[500, 'vlm_http_error'], [429, 'vlm_rate_limited']]) {
    const server = await startMockServer(({ res }) => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(`upstream failure echoing ${apiKey} and Bearer ${apiKey}`);
    });
    try {
      const res = await runCerebellumLoop({
        goal: 'upstream fail',
        baseUrl: server.url,
        apiKey,
        driver: makeStubDriver(),
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, expectedReason);
      assert.equal(res.status, status);
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes(apiKey), false, 'apiKey must never appear in returned result');
      assert.equal(serialized.includes('[REDACTED]'), true);
    } finally {
      await server.close();
    }
  }
});

test('extractKeyFromEnvFile and redactSecrets keep secrets strictly safe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fast-cua-env-'));
  const envFile = join(dir, '.env');
  const dummyVal = 'PLACEHOLDER_TEST_TOKEN_XYZ';
  writeFileSync(envFile, `# comment\nexport DEEPSEEK_API_KEY="${dummyVal}"\nOTHER=1\n`, 'utf8');
  try {
    assert.equal(extractKeyFromEnvFile(envFile, 'DEEPSEEK_API_KEY'), dummyVal);
    assert.equal(extractKeyFromEnvFile(join(dir, 'missing.env'), 'DEEPSEEK_API_KEY'), '');
    const secret = makeFakeSecret('redact');
    const cleaned = redactSecrets(`error ${secret} Bearer ${secret}`, secret);
    assert.equal(cleaned.includes(secret), false);
    assert.equal(cleaned.includes('[REDACTED]'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('x11_driver parses largest viewable window, reads JPEG dims, and respects dryRun', async () => {
  const tree = [
    'xwininfo: Window id: 0x26d (the root window) (has no name)',
    '     0x1000001 "QQ Helper": ("qq" "QQ")  100x50+10+10  +10+10',
    '     0x1e00002 "QQ": ("qq" "QQ")  900x700+0+0  +0+0',
    '     0x1e00003 "QQ": ("qq" "QQ")  800x600+240+73  +240+73',
  ].join('\n');

  const parsedDefault = parseWindowTree(tree, 'QQ');
  assert.equal(parsedDefault.length, 2);
  assert.equal(parsedDefault[0].id, '0x1e00002');
  assert.equal(parsedDefault[1].id, '0x1e00003');
  assert.equal(parsedDefault[1].x, 240);
  assert.equal(parsedDefault[1].y, 73);

  const parsedLegacy = parseWindowTree(tree, 'QQ', { minWidth: 10, minHeight: 10 });
  assert.equal(parsedLegacy.length, 3);
  assert.equal(parsedLegacy[0].id, '0x1e00002');
  assert.equal(parsedLegacy[1].id, '0x1e00003');
  assert.equal(parsedLegacy[1].x, 240);
  assert.equal(parsedLegacy[1].y, 73);

  const calls = [];
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-drv-'));
  try {
    const driver = createX11Driver({
      display: ':21',
      tempDir,
      execFileImpl: async (bin, args) => {
        calls.push({ bin, args });
        if (bin === 'which') return { stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
        if (bin === 'xwininfo' && args[0] === '-root' && args[1] === '-tree') return { stdout: tree, stderr: '' };
        if (bin === 'xwininfo' && args[0] === '-root') return { stdout: '  Width: 1280\n  Height: 720\n', stderr: '' };
        if (bin === 'xwininfo' && args[0] === '-id') {
          const state = args[1] === '0x1e00002' ? 'IsUnMapped' : 'IsViewable';
          return { stdout: `  Map State: ${state}\n`, stderr: '' };
        }
        if (bin === 'scrot') {
          const rawPath = args[args.indexOf('-F') + 1];
          writeFileSync(rawPath, Buffer.from('raw-png'));
          return { stdout: '', stderr: '' };
        }
        if (bin === 'ffmpeg') {
          const outPath = args[args.length - 1];
          writeFileSync(outPath, makeMinimalJpeg(800, 600));
          return { stdout: '', stderr: '' };
        }
        if (bin === 'xdotool') return { stdout: '', stderr: '' };
        throw new Error(`unexpected call: ${bin} ${args.join(' ')}`);
      },
    });

    const caps = await driver.probeCapabilities();
    assert.equal(caps.ok, true);

    const win = await driver.findWindowGeometry('QQ');
    assert.equal(win.id, '0x1e00003');
    assert.equal(win.mapState, 'IsViewable');

    const frame = await driver.captureFrame({ windowGeom: win, maxWidth: 1024 });
    assert.equal(frame.ok, true);
    assert.equal(frame.imageWidth, 800);
    assert.equal(frame.imageHeight, 600);
    assert.equal(frame.cropX, 240);
    assert.equal(frame.cropY, 73);
    assert.equal(frame.path, null);
    assert.ok(frame.sha256.length === 64);
    assert.deepEqual(readJpegDimensions(makeMinimalJpeg(640, 480)), { width: 640, height: 480 });

    const beforeDry = calls.filter(c => c.bin === 'xdotool').length;
    const dryRes = await driver.executeAction({ type: 'click', x: 500, y: 400 }, { dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.executed, false);
    assert.equal(calls.filter(c => c.bin === 'xdotool').length, beforeDry);

    const liveRes = await driver.executeAction({ type: 'click', x: 500, y: 400 }, { dryRun: false });
    assert.equal(liveRes.executed, true);
    assert.equal(calls.filter(c => c.bin === 'xdotool').length, beforeDry + 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('config defaults and clamps minWindowWidth, minWindowHeight, and autoActivateWindow', () => {
  const def = defaults();
  assert.equal(def.minWindowWidth, 120);
  assert.equal(def.minWindowHeight, 120);
  assert.equal(def.autoActivateWindow, true);

  const resolvedDef = resolveSettings({});
  assert.equal(resolvedDef.minWindowWidth, 120);
  assert.equal(resolvedDef.minWindowHeight, 120);
  assert.equal(resolvedDef.autoActivateWindow, true);

  const clampedLow = resolveSettings({ cfg: { minWindowWidth: 10, minWindowHeight: 0, autoActivateWindow: false } });
  assert.equal(clampedLow.minWindowWidth, 32);
  assert.equal(clampedLow.minWindowHeight, 32);
  assert.equal(clampedLow.autoActivateWindow, false);

  const clampedHigh = resolveSettings({ cfg: { minWindowWidth: 5000, minWindowHeight: 2400 } });
  assert.equal(clampedHigh.minWindowWidth, 1920);
  assert.equal(clampedHigh.minWindowHeight, 1920);

  const fallbackInvalid = resolveSettings({ cfg: { minWindowWidth: 'abc', minWindowHeight: null } });
  assert.equal(fallbackInvalid.minWindowWidth, 120);
  assert.equal(fallbackInvalid.minWindowHeight, 120);
});

test('x11_driver filters 22x22 tray icon and probeWindowState separates hidden main window', async () => {
  const real21Tree = [
    'xwininfo: Window id: 0x26d (the root window) (has no name)',
    '     0x4200001 "qq": ("qq" "Qq")  1x1+0+0  +0+0',
    '     0x4200002 "qq": ("qq" "Qq")  10x10+0+0  +0+0',
    '     0x4200003 "qq": ("qq" "Qq")  22x22+0+0  +792+2',
    '     0x400001f "QQ": ("qq" "QQ")  800x600+240+73  +240+73',
    '     0x4000016 "QQ": ("qq" "QQ")  960x640+160+40  +160+40',
  ].join('\n');

  const parsed = parseWindowTree(real21Tree, 'QQ');
  assert.deepEqual(parsed.map(w => w.id), ['0x4000016', '0x400001f']);

  const driver = createX11Driver({
    display: ':21',
    execFileImpl: async (bin, args) => {
      if (bin === 'xwininfo' && args[0] === '-root' && args[1] === '-tree') {
        return { stdout: real21Tree, stderr: '' };
      }
      if (bin === 'xwininfo' && args[0] === '-id') {
        const state = args[1] === '0x4200003' ? 'IsViewable' : 'IsUnMapped';
        return { stdout: `  Map State: ${state}\n`, stderr: '' };
      }
      throw new Error(`unexpected call: ${bin} ${args.join(' ')}`);
    },
  });

  const state = await driver.probeWindowState('QQ');
  assert.equal(state.viewable, null);
  assert.equal(state.candidatesCount, 2);
  assert.equal(state.hidden.id, '0x4000016');
  assert.equal(state.hidden.width, 960);
  assert.equal(state.hidden.height, 640);
  assert.equal(state.hidden.mapState, 'IsUnMapped');

  const geom = await driver.findWindowGeometry('QQ');
  assert.equal(geom, null);

  // Explicit small minWidth/minHeight opt-in still reaches the tray icon when requested.
  const optInState = await driver.probeWindowState('QQ', { minWidth: 16, minHeight: 16 });
  assert.equal(optInState.candidatesCount, 3);
  assert.equal(optInState.viewable.id, '0x4200003');
  assert.equal(optInState.hidden.id, '0x4000016');
});

test('x11_driver activateWindow rejects invalid windowId, respects dryRun, and supports abort signal', async () => {
  const calls = [];
  const driver = createX11Driver({
    display: ':21',
    execFileImpl: async (bin, args) => {
      calls.push({ bin, args });
      return { stdout: '', stderr: '' };
    },
  });

  for (const badId of ['', '12345', '0x', '0xGGGG', '0x4000016;id', '0x4000016 ', null, undefined]) {
    await assert.rejects(
      () => driver.activateWindow(badId),
      /INVALID_WINDOW_ID/,
      `expected INVALID_WINDOW_ID for ${JSON.stringify(badId)}`,
    );
  }
  assert.equal(calls.length, 0);

  const dryRes = await driver.activateWindow('0x4000016', { dryRun: true });
  assert.deepEqual(dryRes, {
    ok: true,
    dryRun: true,
    executed: false,
    command: 'xdotool',
    args: ['windowactivate', '0x4000016'],
  });
  assert.equal(calls.length, 0);

  const controller = new AbortController();
  const livePromise = driver.activateWindow('0x4000016', {
    dryRun: false,
    settleMs: 5000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error('TEST_ABORT')), 15);
  await assert.rejects(() => livePromise, /TEST_ABORT/);
  assert.deepEqual(calls, [{ bin: 'xdotool', args: ['windowactivate', '0x4000016'] }]);

  const okRes = await driver.activateWindow('0x4000016', { dryRun: false, settleMs: 0 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.dryRun, false);
  assert.equal(okRes.executed, true);
  assert.equal(okRes.command, 'xdotool');
  assert.deepEqual(okRes.args, ['windowactivate', '0x4000016']);
  assert.equal(okRes.method, 'windowactivate');
  assert.equal(okRes.windowId, '0x4000016');
  assert.equal(okRes.settleMs, 0);
  assert.equal(typeof okRes.actMs, 'number');
});

test('cerebellum handles minimized window with autoActivateWindow false and activation failure', async () => {
  const hiddenGeom = { id: '0x4000016', title: 'QQ', x: 160, y: 40, width: 960, height: 640, mapState: 'IsUnMapped' };
  let activateCalls = 0;
  const driver = {
    async probeWindowState() {
      return { viewable: null, hidden: hiddenGeom, candidatesCount: 1 };
    },
    async activateWindow() {
      activateCalls += 1;
      return { ok: true, dryRun: false, executed: true, command: 'xdotool', args: ['windowactivate', '--sync', hiddenGeom.id] };
    },
    async captureFrame() {
      throw new Error('must not capture while hidden');
    },
  };

  const disabledRes = await runCerebellumLoop({
    goal: 'send sticker',
    baseUrl: 'http://127.0.0.1:1/v1/chat/completions',
    apiKey: makeFakeSecret('minoff'),
    driver,
    dryRun: false,
    autoActivateWindow: false,
  });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.reason, 'window_minimized');
  assert.deepEqual(disabledRes.hiddenWindowGeom, hiddenGeom);
  assert.equal(activateCalls, 0);

  const failedRes = await runCerebellumLoop({
    goal: 'send sticker',
    baseUrl: 'http://127.0.0.1:1/v1/chat/completions',
    apiKey: makeFakeSecret('minfail'),
    driver,
    dryRun: false,
    autoActivateWindow: true,
  });
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.reason, 'window_activate_failed');
  assert.equal(activateCalls, 1);
  assert.deepEqual(failedRes.hiddenWindowGeom, hiddenGeom);
});

function parseDrawboxes(filterStr) {
  const parts = String(filterStr || '').split(',');
  assert.ok(parts.length >= 3, `expected at least 3 drawbox clauses, got: ${filterStr}`);
  return parts.map(part => {
    const m = part.match(/^drawbox=x=(\d+):y=(\d+):w=(\d+):h=(\d+):color=([^:]+):t=([a-zA-Z0-9]+)$/);
    assert.ok(m, `unexpected drawbox clause: ${part}`);
    return {
      x: Number(m[1]),
      y: Number(m[2]),
      w: Number(m[3]),
      h: Number(m[4]),
      color: m[5],
      t: m[6],
    };
  });
}

test('config defaults and validates debugDir and saveDebugFramesDefault', () => {
  const def = defaults();
  assert.equal(def.debugDir, '');
  assert.equal(def.saveDebugFramesDefault, false);

  const resolvedDef = resolveSettings({});
  assert.equal(resolvedDef.debugDir, '');
  assert.equal(resolvedDef.saveDebugFramesDefault, false);

  const valid = resolveSettings({ cfg: { debugDir: '/tmp/fast-cua-debug//sub', saveDebugFramesDefault: true } });
  assert.equal(valid.debugDir, '/tmp/fast-cua-debug/sub');
  assert.equal(valid.saveDebugFramesDefault, true);

  assert.equal(validateDebugDir('   '), '');
  assert.throws(() => validateDebugDir('/tmp/bad\0dir'), /INVALID_DEBUG_DIR/);
  assert.throws(() => validateDebugDir('../evil'), /INVALID_DEBUG_DIR/);
  assert.throws(() => validateDebugDir('/tmp/a/../b'), /INVALID_DEBUG_DIR/);
  assert.throws(() => validateDebugDir('a\\..\\b'), /INVALID_DEBUG_DIR/);
  assert.throws(() => resolveSettings({ cfg: { debugDir: '/tmp/../escape' } }), /INVALID_DEBUG_DIR/);
});

test('buildCrosshairFilter handles center, all 4 corners, clamping, tiny frames, and invalid coords', () => {
  const W = 800;
  const H = 600;
  const cases = [
    { label: 'center', x: 400, y: 300, expectBox: { w: 24, h: 24 } },
    { label: 'top-left', x: 0, y: 0 },
    { label: 'top-right', x: W - 1, y: 0 },
    { label: 'bottom-left', x: 0, y: H - 1 },
    { label: 'bottom-right', x: W - 1, y: H - 1 },
    { label: 'negative-clamped', x: -50, y: -20 },
    { label: 'overflow-clamped', x: 1200, y: 900 },
  ];

  for (const c of cases) {
    const filter = buildCrosshairFilter(c.x, c.y, W, H);
    const boxes = parseDrawboxes(filter);
    assert.ok(boxes.some(b => b.color.startsWith('red')), `${c.label}: expected red crosshair`);
    for (const b of boxes) {
      assert.ok(b.x >= 0 && b.y >= 0, `${c.label}: negative origin ${JSON.stringify(b)}`);
      assert.ok(b.w >= 1 && b.h >= 1, `${c.label}: non-positive size ${JSON.stringify(b)}`);
      assert.ok(b.x + b.w <= W, `${c.label}: width overflow ${JSON.stringify(b)}`);
      assert.ok(b.y + b.h <= H, `${c.label}: height overflow ${JSON.stringify(b)}`);
    }
    if (c.expectBox) {
      const locator = boxes[2];
      assert.equal(locator.w, c.expectBox.w);
      assert.equal(locator.h, c.expectBox.h);
    }
  }

  // 1x1 edge frame stays strictly within [0..1]x[0..1]
  for (const b of parseDrawboxes(buildCrosshairFilter(0, 0, 1, 1))) {
    assert.equal(b.x, 0);
    assert.equal(b.y, 0);
    assert.equal(b.w, 1);
    assert.equal(b.h, 1);
  }

  assert.throws(() => buildCrosshairFilter(Number.NaN, 10, W, H), /INVALID_COORD/);
  assert.throws(() => buildCrosshairFilter(10, Number.POSITIVE_INFINITY, W, H), /INVALID_COORD/);
  assert.throws(() => buildCrosshairFilter(null, 10, W, H), /INVALID_COORD/);
  assert.throws(() => buildCrosshairFilter('abc', 10, W, H), /INVALID_COORD/);
  assert.throws(() => buildCrosshairFilter(10, 10, 0, H), /INVALID_IMAGE_SIZE/);
});

test('saveAnnotatedFrame annotates coords via mock ffmpeg, skips ffmpeg on non-coords, fails open, and sanitizes runId', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'fast-cua-dbgtest-'));
  const tempDir = join(baseDir, 'tmp');
  const debugDir = join(baseDir, 'debug');
  const rawFrame = makeMinimalJpeg(400, 300);
  const frameBase64 = rawFrame.toString('base64');
  const ffmpegCalls = [];
  let shouldFailFfmpeg = false;

  try {
    const driver = createX11Driver({
      display: ':21',
      tempDir,
      execFileImpl: async (bin, args) => {
        if (bin !== 'ffmpeg') {
          throw new Error(`unexpected binary: ${bin} ${args.join(' ')}`);
        }
        ffmpegCalls.push(args);
        if (shouldFailFfmpeg) {
          throw new Error('mock ffmpeg boom');
        }
        const inIdx = args.indexOf('-i');
        assert.ok(inIdx !== -1 && existsSync(args[inIdx + 1]), 'temp input JPEG must exist during ffmpeg call');
        const outPath = args[args.length - 1];
        writeFileSync(outPath, Buffer.concat([rawFrame, Buffer.from('ANN')]));
        return { stdout: '', stderr: '' };
      },
    });

    // 1. Coordinate action invokes ffmpeg with drawbox, cleans temp input, returns annotated: true
    const clickRes = await driver.saveAnnotatedFrame({
      frameBase64,
      action: { type: 'click', x: 120, y: 200 },
      imageWidth: 400,
      imageHeight: 300,
      step: 1,
      runId: 'run-01_test',
      debugDir,
      jpegQuality: 80,
    });
    assert.equal(clickRes.ok, true);
    assert.equal(clickRes.annotated, true);
    assert.equal(clickRes.bytes, rawFrame.length + 3);
    assert.ok(clickRes.path.endsWith('/run-01_test/step-01-click.jpg'));
    assert.equal(existsSync(clickRes.path), true);
    assert.equal(ffmpegCalls.length, 1);
    const vfIdx = ffmpegCalls[0].indexOf('-vf');
    assert.ok(vfIdx !== -1);
    assert.match(ffmpegCalls[0][vfIdx + 1], /drawbox=/);
    assert.equal(readdirSync(tempDir).length, 0, 'temp input JPEG must be cleaned up');

    // 2. Non-coordinate action saves raw frame without calling ffmpeg
    const doneRes = await driver.saveAnnotatedFrame({
      frameBase64,
      action: { type: 'done', reason: 'sent' },
      imageWidth: 400,
      imageHeight: 300,
      step: 2,
      runId: 'run-01_test',
      debugDir,
    });
    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.annotated, false);
    assert.equal(doneRes.bytes, rawFrame.length);
    assert.ok(doneRes.path.endsWith('/run-01_test/step-02-done.jpg'));
    assert.deepEqual(readFileSync(doneRes.path), rawFrame);
    assert.equal(ffmpegCalls.length, 1, 'ffmpeg must not be called for done');

    // 3. ffmpeg failure fails open and writes raw frame without throwing
    shouldFailFfmpeg = true;
    const fbRes = await driver.saveAnnotatedFrame({
      frameBase64,
      action: { type: 'dblclick', x: 50, y: 60 },
      imageWidth: 400,
      imageHeight: 300,
      step: 3,
      runId: 'run-01_test',
      debugDir,
    });
    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.annotated, false);
    assert.equal(fbRes.bytes, rawFrame.length);
    assert.match(fbRes.fallbackReason, /mock ffmpeg boom/);
    assert.deepEqual(readFileSync(fbRes.path), rawFrame);
    assert.equal(readdirSync(tempDir).length, 0, 'temp input JPEG must be cleaned up even on error');
    assert.equal(ffmpegCalls.length, 2);

    // 4. Malicious runId is sanitized and output remains strictly inside debugDir
    shouldFailFfmpeg = false;
    assert.equal(sanitizeRunId('../../evil'), 'evil');
    assert.equal(sanitizeRunId('../../../'), 'run');
    const evilRes = await driver.saveAnnotatedFrame({
      frameBase64,
      action: { type: 'move', x: 10, y: 20 },
      imageWidth: 400,
      imageHeight: 300,
      step: 4,
      runId: '../../evil',
      debugDir,
    });
    assert.equal(evilRes.ok, true);
    assert.equal(evilRes.annotated, true);
    const rel = relative(resolve(debugDir), resolve(evilRes.path));
    assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel), `escaped debugDir: ${evilRes.path}`);
    assert.equal(rel, join('evil', 'step-04-move.jpg'));
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('runCerebellumLoop fails open if saveAnnotatedFrame throws and omits debugFramesDir when disabled or 0 saved', async () => {
  const replies = ['«click!100,100»', '«done!"ok"»'];
  let idx = 0;
  const server = await startMockServer(({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: replies[idx++] } }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    }));
  });

  try {
    const driver = makeStubDriver();
    let saveAttempts = 0;
    driver.saveAnnotatedFrame = async () => {
      saveAttempts += 1;
      throw new Error('disk full');
    };

    const res = await runCerebellumLoop({
      goal: 'fail open debug test',
      baseUrl: server.url,
      apiKey: makeFakeSecret('dbgfailopen'),
      driver,
      dryRun: true,
      saveDebugFrames: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.reason, 'done');
    assert.equal(saveAttempts, 2);
    assert.equal('debugFramesDir' in res, false);
    assert.equal('debugFramePath' in res.steps[0], false);
  } finally {
    await server.close();
  }
});

test('buildXdotoolArgs removes --sync from all mouse actions and inserts sleep 0.03 before clicks', () => {
  assert.deepEqual(
    buildXdotoolArgs({ type: 'click', x: 100, y: 200 }),
    ['mousemove', '100', '200', 'sleep', '0.03', 'click', '1'],
  );
  assert.deepEqual(
    buildXdotoolArgs({ type: 'dblclick', x: 100, y: 200 }),
    ['mousemove', '100', '200', 'sleep', '0.03', 'click', '--repeat', '2', '--delay', '60', '1'],
  );
  assert.deepEqual(
    buildXdotoolArgs({ type: 'rightclick', x: 100, y: 200 }),
    ['mousemove', '100', '200', 'sleep', '0.03', 'click', '3'],
  );
  assert.deepEqual(
    buildXdotoolArgs({ type: 'move', x: 100, y: 200 }),
    ['mousemove', '100', '200'],
  );
  for (const t of ['click', 'dblclick', 'rightclick', 'move']) {
    assert.equal(buildXdotoolArgs({ type: t, x: 1, y: 2 }).includes('--sync'), false);
  }
});

test('needsClipboardType classifies printable ASCII vs non-ASCII/CJK/control characters', () => {
  assert.equal(needsClipboardType(''), false);
  assert.equal(needsClipboardType('hello world 123 !~'), false);
  assert.equal(needsClipboardType(' ~'), false);
  assert.equal(needsClipboardType(null), false);
  assert.equal(needsClipboardType(undefined), false);
  assert.equal(needsClipboardType('你好'), true);
  assert.equal(needsClipboardType('hello 你好'), true);
  assert.equal(needsClipboardType('line1\nline2'), true);
  assert.equal(needsClipboardType('line1\rline2'), true);
  assert.equal(needsClipboardType('col1\tcol2'), true);
  assert.equal(needsClipboardType('café'), true);
  assert.equal(needsClipboardType('sticker 😀'), true);
  assert.equal(needsClipboardType('a\x7fb'), true);
});

test('executeAction routes CJK type via clipboardWriter with dryRun safety, fallback, and ASCII passthrough', async () => {
  const xdotoolCalls = [];
  const clipboardWrites = [];
  let shouldFailClipboard = false;

  const driver = createX11Driver({
    display: ':21',
    execFileImpl: async (bin, args) => {
      assert.equal(bin, 'xdotool');
      xdotoolCalls.push(args);
      return { stdout: '', stderr: '' };
    },
    clipboardWriter: async (text, opts) => {
      clipboardWrites.push({ text, opts });
      if (shouldFailClipboard) {
        throw new Error('ENOENT: xclip not installed');
      }
    },
  });

  // 1. CJK dryRun must not touch clipboard or xdotool
  const cjkText = '猫猫开心\n点赞';
  const cjkDry = await driver.executeAction({ type: 'type', text: cjkText }, { dryRun: true });
  assert.equal(cjkDry.ok, true);
  assert.equal(cjkDry.dryRun, true);
  assert.equal(cjkDry.executed, false);
  assert.equal(cjkDry.method, 'clipboard_paste');
  assert.deepEqual(cjkDry.plannedArgs, ['key', '--clearmodifiers', 'ctrl+v']);
  assert.equal(cjkDry.clipboardTextLength, cjkText.length);
  assert.equal(clipboardWrites.length, 0);
  assert.equal(xdotoolCalls.length, 0);

  // 2. CJK live run writes UTF-8 via clipboardWriter then presses ctrl+v
  const cjkLive = await driver.executeAction({ type: 'type', text: cjkText }, { dryRun: false });
  assert.equal(cjkLive.ok, true);
  assert.equal(cjkLive.dryRun, false);
  assert.equal(cjkLive.executed, true);
  assert.equal(cjkLive.method, 'clipboard_paste');
  assert.equal(cjkLive.clipboardTextLength, cjkText.length);
  assert.equal(clipboardWrites.length, 1);
  assert.equal(clipboardWrites[0].text, cjkText);
  assert.equal(clipboardWrites[0].opts.display, ':21');
  assert.deepEqual(xdotoolCalls[0], ['key', '--clearmodifiers', 'ctrl+v']);

  // 3. xclip failure falls back smoothly to xdotool type
  shouldFailClipboard = true;
  const fallbackRes = await driver.executeAction({ type: 'type', text: '测试回退' }, { dryRun: false });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.executed, true);
  assert.equal(fallbackRes.method, 'xdotool_type_fallback');
  assert.match(fallbackRes.fallbackReason, /ENOENT/);
  assert.deepEqual(xdotoolCalls[1], ['type', '--delay', '12', '--clearmodifiers', '--', '测试回退']);

  // 4. Aborted clipboard call does not fall back to xdotool type
  const abortController = new AbortController();
  const abortDriver = createX11Driver({
    display: ':21',
    execFileImpl: async () => {
      throw new Error('must not run xdotool fallback after abort');
    },
    clipboardWriter: async () => {
      abortController.abort(new Error('USER_ABORT'));
      throw new Error('aborted during write');
    },
  });
  await assert.rejects(
    () => abortDriver.executeAction({ type: 'type', text: '中断测试' }, { dryRun: false, signal: abortController.signal }),
    /USER_ABORT/,
  );

  // 5. Pure ASCII still uses xdotool type directly and never calls clipboardWriter
  shouldFailClipboard = false;
  const writesBeforeAscii = clipboardWrites.length;
  const asciiDry = await driver.executeAction({ type: 'type', text: 'hello world' }, { dryRun: true });
  assert.equal(asciiDry.executed, false);
  assert.equal(asciiDry.method, 'xdotool_type');
  assert.deepEqual(asciiDry.args, ['type', '--delay', '12', '--clearmodifiers', '--', 'hello world']);

  const asciiLive = await driver.executeAction({ type: 'type', text: 'hello world' }, { dryRun: false });
  assert.equal(asciiLive.executed, true);
  assert.equal(asciiLive.method, 'xdotool_type');
  assert.deepEqual(xdotoolCalls[2], ['type', '--delay', '12', '--clearmodifiers', '--', 'hello world']);
  assert.equal(clipboardWrites.length, writesBeforeAscii);
});

test('writeClipboardXclip uses anti-hang spawn options, settles on exit without close, handles ENOENT/EPIPE/non-zero/timeout', async () => {
  function makeMockChild() {
    const child = new EventEmitter();
    child.killed = false;
    child.killSignals = [];
    child.kill = (sig) => {
      child.killed = true;
      child.killSignals.push(sig);
    };
    const stdin = new EventEmitter();
    stdin.written = [];
    stdin.ended = false;
    stdin.end = (data, enc) => {
      stdin.written.push({ data, enc });
      stdin.ended = true;
    };
    child.stdin = stdin;
    return child;
  }

  // 1. Happy path: settles on 'exit' 0 even though 'close' never fires
  const spawned = [];
  const okChild = makeMockChild();
  const okPromise = writeClipboardXclip('你好 xclip', {
    display: ':21',
    timeoutMs: 1000,
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      queueMicrotask(() => okChild.emit('exit', 0, null));
      return okChild;
    },
  });
  await okPromise;
  assert.equal(spawned[0].cmd, 'xclip');
  assert.deepEqual(spawned[0].args, ['-selection', 'clipboard', '-in']);
  assert.equal(spawned[0].opts.env.DISPLAY, ':21');
  assert.deepEqual(spawned[0].opts.stdio, ['pipe', 'ignore', 'ignore']);
  assert.deepEqual(okChild.stdin.written, [{ data: '你好 xclip', enc: 'utf8' }]);
  assert.equal(okChild.stdin.ended, true);

  // 2. ENOENT error rejects cleanly
  const errChild = makeMockChild();
  await assert.rejects(
    () => writeClipboardXclip('你好', {
      display: ':21',
      spawnImpl: () => {
        queueMicrotask(() => errChild.emit('error', Object.assign(new Error('spawn xclip ENOENT'), { code: 'ENOENT' })));
        return errChild;
      },
    }),
    /ENOENT/,
  );

  // 3. EPIPE on stdin is ignored and promise settles via exit code
  const epipeChild = makeMockChild();
  await assert.rejects(
    () => writeClipboardXclip('你好', {
      display: ':21',
      spawnImpl: () => {
        queueMicrotask(() => {
          epipeChild.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
          epipeChild.emit('exit', 1, null);
        });
        return epipeChild;
      },
    }),
    /XCLIP_EXIT_1/,
  );

  // 4. Hung xclip triggers bounded timeout and SIGKILL
  const hangChild = makeMockChild();
  await assert.rejects(
    () => writeClipboardXclip('挂死测试', {
      display: ':21',
      timeoutMs: 120,
      spawnImpl: () => hangChild,
    }),
    /XCLIP_TIMEOUT/,
  );
  assert.deepEqual(hangChild.killSignals, ['SIGKILL']);
});

test('activateWindow falls back to windowmap+windowraise and reports combined error if both fail', async () => {
  const calls = [];
  let mode = 'fallback_ok';
  const driver = createX11Driver({
    display: ':21',
    execFileImpl: async (bin, args) => {
      calls.push({ bin, args });
      if (args[0] === 'windowactivate') {
        throw new Error('BadMatch X_SetInputFocus');
      }
      if (mode === 'both_fail' && args[0] === 'windowmap') {
        throw new Error('BadWindow');
      }
      return { stdout: '', stderr: '' };
    },
  });

  const fbRes = await driver.activateWindow('0x4000016', { dryRun: false, settleMs: 0 });
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.executed, true);
  assert.equal(fbRes.method, 'windowmap_raise_fallback');
  assert.deepEqual(fbRes.args, ['windowmap', '0x4000016', 'windowraise', '0x4000016']);
  assert.match(fbRes.fallbackReason, /BadMatch/);
  assert.deepEqual(calls, [
    { bin: 'xdotool', args: ['windowactivate', '0x4000016'] },
    { bin: 'xdotool', args: ['windowmap', '0x4000016', 'windowraise', '0x4000016'] },
  ]);

  mode = 'both_fail';
  await assert.rejects(
    () => driver.activateWindow('0x4000016', { dryRun: false, settleMs: 0 }),
    /WINDOW_ACTIVATE_FAILED: primary=BadMatch.*fallback=BadWindow/,
  );
});

test('probeCapabilities reports optional tools.xclip without affecting core ok flag', async () => {
  const driverMissingXclip = createX11Driver({
    display: ':21',
    execFileImpl: async (bin, args) => {
      assert.equal(bin, 'which');
      if (args[0] === 'xclip') return { stdout: '', stderr: '' };
      return { stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
    },
  });
  const capsNoXclip = await driverMissingXclip.probeCapabilities();
  assert.equal(capsNoXclip.ok, true);
  assert.deepEqual(capsNoXclip.missing, []);
  assert.equal(capsNoXclip.tools.xclip, false);
  assert.equal(capsNoXclip.paths.xclip, null);

  const driverWithXclip = createX11Driver({
    display: ':21',
    execFileImpl: async (bin, args) => ({ stdout: `/usr/bin/${args[0]}\n`, stderr: '' }),
  });
  const capsWithXclip = await driverWithXclip.probeCapabilities();
  assert.equal(capsWithXclip.ok, true);
  assert.deepEqual(capsWithXclip.missing, []);
  assert.equal(capsWithXclip.tools.xclip, true);
  assert.equal(capsWithXclip.paths.xclip, '/usr/bin/xclip');
});

function makeMockFetch(replies) {
  const requests = [];
  let idx = 0;
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, body });
    const content = replies[Math.min(idx++, replies.length - 1)];
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
        };
      },
      async text() {
        return '';
      },
    };
  };
  return { fetchImpl, requests };
}

test('config exports default loop guard constants for 0.1.4', () => {
  assert.equal(DEFAULT_REPEAT_CLICK_LIMIT, 3);
  assert.equal(DEFAULT_REPEAT_COORD_TOLERANCE_PX, 12);
  assert.equal(DEFAULT_OSCILLATION_WINDOW, 6);
});

test('cerebellum trips stuck_repeat_action on 3 identical clicks even when frameHash changes (sameFrame: false)', async () => {
  const { fetchImpl } = makeMockFetch(['click!337,452', 'click!337,452', 'click!337,452', 'click!337,452']);
  const windowGeom = { id: '0x4000016', title: 'QQ', x: 160, y: 40, width: 960, height: 640 };
  const hashes = ['anim-1', 'anim-2', 'anim-3', 'anim-4'];
  let idx = 0;
  const driver = {
    executed: [],
    async findWindowGeometry() {
      return windowGeom;
    },
    async captureFrame() {
      const i = idx++;
      return {
        ok: true,
        mimeType: 'image/jpeg',
        base64: Buffer.from(`qq-dyn-${i}`).toString('base64'),
        bytes: 100,
        sha256: hashes[Math.min(i, hashes.length - 1)],
        imageWidth: 960,
        imageHeight: 640,
        cropX: windowGeom.x,
        cropY: windowGeom.y,
        cropWidth: windowGeom.width,
        cropHeight: windowGeom.height,
        screenWidth: 1280,
        screenHeight: 720,
        windowGeom,
        captureMs: 2,
      };
    },
    async executeAction(action) {
      this.executed.push(action);
      return { ok: true, dryRun: false, executed: true, actMs: 1 };
    },
  };
  const res = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'send sticker on animated frame',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('dynrepeat'),
    driver,
    fetchImpl,
    maxSteps: 8,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stuck_repeat_action');
  assert.equal(res.sameFrame, false);
  assert.equal(res.stepCount, 3);
  assert.equal(res.steps[2].tripped, 'stuck_repeat_action');
  assert.equal(res.steps[2].sameFrame, false);
  assert.match(res.error, /sameFrame:\s*false/);
  assert.equal(driver.executed.length, 2);

  // Confirm unchanged frame reports sameFrame: true
  const sameMock = makeMockFetch(['click!120,140', 'click!120,140', 'click!120,140']);
  const sameDriver = makeStubDriver({ hashes: ['static-sha'] });
  const sameRes = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'repeat on static frame',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('statrepeat'),
    driver: sameDriver,
    fetchImpl: sameMock.fetchImpl,
    maxSteps: 6,
  });
  assert.equal(sameRes.reason, 'stuck_repeat_action');
  assert.equal(sameRes.sameFrame, true);
  assert.equal(sameRes.steps[2].sameFrame, true);
  assert.match(sameRes.error, /sameFrame:\s*true/);
});

test('cerebellum trips stuck_repeat_action on 3 jittered clicks within 12px tolerance and allows progressive drift', async () => {
  const { fetchImpl } = makeMockFetch(['click!120,140', 'click!126,144', 'click!118,148', 'click!120,140']);
  const driver = makeStubDriver({ hashes: ['f1', 'f2', 'f3', 'f4'] });
  const res = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'jitter repeat test',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('jitter'),
    driver,
    fetchImpl,
    maxSteps: 6,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stuck_repeat_action');
  assert.equal(res.sameFrame, false);
  assert.equal(res.stepCount, 3);
  assert.equal(res.steps[2].tripped, 'stuck_repeat_action');
  assert.equal(driver.executed.length, 2);

  // Anchor-based check: 100 -> 110 -> 120 (total 20px from anchor) does not falsely trip
  const driftMock = makeMockFetch(['click!100,100', 'click!110,100', 'click!120,100', '«done!"ok"»']);
  const driftDriver = makeStubDriver({ hashes: ['d1', 'd2', 'd3', 'd4'] });
  const driftRes = await runCerebellumLoop({
    repeatClickLimit: 3,
    goal: 'drift test',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('drift'),
    driver: driftDriver,
    fetchImpl: driftMock.fetchImpl,
    maxSteps: 6,
  });
  assert.equal(driftRes.ok, true);
  assert.equal(driftRes.reason, 'done');
  assert.equal(driftRes.stepCount, 4);
});

test('cerebellum trips stuck_oscillation on A-B-A-B pattern at step 4 and inside 6-step window', async () => {
  const windowGeom = { id: '0x4000016', title: 'QQ', x: 160, y: 40, width: 960, height: 640 };
  const make960Driver = () => {
    let i = 0;
    const executed = [];
    return {
      executed,
      async findWindowGeometry() {
        return windowGeom;
      },
      async captureFrame() {
        const idx = i++;
        return {
          ok: true,
          mimeType: 'image/jpeg',
          base64: Buffer.from(`qq-${idx}`).toString('base64'),
          bytes: 100,
          sha256: `qq-hash-${idx}`,
          imageWidth: 960,
          imageHeight: 640,
          cropX: windowGeom.x,
          cropY: windowGeom.y,
          cropWidth: windowGeom.width,
          cropHeight: windowGeom.height,
          screenWidth: 1280,
          screenHeight: 720,
          windowGeom,
          captureMs: 2,
        };
      },
      async executeAction(action) {
        executed.push(action);
        return { ok: true, dryRun: false, executed: true, actMs: 1 };
      },
    };
  };

  // Exact real-world oscillation from src:context:99ca1812e24f
  const { fetchImpl } = makeMockFetch([
    'rightclick!540,340',
    'click!590,415',
    'rightclick!540,340',
    'click!590,415',
    'rightclick!540,340',
  ]);
  const driver = make960Driver();
  const res = await runCerebellumLoop({
    oscillationWindow: 6,
    goal: 'send qq sticker',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('osc4'),
    driver,
    fetchImpl,
    maxSteps: 8,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stuck_oscillation');
  assert.equal(res.stepCount, 4);
  assert.equal(res.steps[3].tripped, 'stuck_oscillation');
  assert.equal(driver.executed.length, 3);

  // Delayed oscillation with slight jitter inside 12px grid bucket trips at step 6
  const delayedMock = makeMockFetch([
    'click!100,100',
    'click!240,200',
    'rightclick!540,340',
    'click!590,415',
    'rightclick!541,339',
    'click!589,416',
  ]);
  const delayedDriver = make960Driver();
  const delayedRes = await runCerebellumLoop({
    oscillationWindow: 6,
    goal: 'delayed oscillation',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('osc6'),
    driver: delayedDriver,
    fetchImpl: delayedMock.fetchImpl,
    maxSteps: 8,
  });
  assert.equal(delayedRes.ok, false);
  assert.equal(delayedRes.reason, 'stuck_oscillation');
  assert.equal(delayedRes.stepCount, 6);
  assert.equal(delayedRes.steps[5].tripped, 'stuck_oscillation');
  assert.equal(delayedDriver.executed.length, 5);
});

test('cerebellum reports repetition after consecutive near/same clicks and retains 4 recent actions', async () => {
  const { fetchImpl, requests } = makeMockFetch([
    'click!100,100',
    'click!104,102',
    'click!200,200',
    'click!260,220',
    '«done!"recovered"»',
  ]);
  const driver = makeStubDriver({ hashes: ['h1', 'h2', 'h3', 'h4', 'h5'] });
  const res = await runCerebellumLoop({
    goal: 'recover after warning',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('warn'),
    driver,
    fetchImpl,
    maxSteps: 8,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'done');
  assert.equal(res.doneReason, 'recovered');
  assert.equal(requests.length, 5);

  const sysPrompt = requests[0].body.messages[0].content;
  assert.match(sysPrompt, /WxH/);
  assert.match(sysPrompt, /0,0/);
  assert.match(sysPrompt, /«done!"reason"»/);

  const userTexts = requests.map(r => r.body.messages[1].content[0].text);
  assert.equal(userTexts[0].includes('Recent actions:'), false);
  assert.equal(userTexts[1].includes('Recent actions repeated near'), false);
  assert.match(userTexts[2], /Recent actions:[\s\S]*Recent actions repeated near click!\(104,102\)/);
  assert.equal(userTexts[3].includes('Recent actions repeated near'), false);

  // Step 5 should retain all 4 prior actions in Recent actions
  assert.match(userTexts[4], /- step1:/);
  assert.match(userTexts[4], /- step2:/);
  assert.match(userTexts[4], /- step3:/);
  assert.match(userTexts[4], /- step4:/);
});

test('cerebellum completes 3 advancing distinct clicks and done without false circuit-breaker trips', async () => {
  const { fetchImpl } = makeMockFetch([
    'click!80,260',
    'click!160,220',
    'click!280,140',
    '«done!"sent"»',
  ]);
  const driver = makeStubDriver({ hashes: ['s1', 's2', 's3', 's4'] });
  const res = await runCerebellumLoop({
    goal: '3 distinct clicks then done',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('clean'),
    driver,
    fetchImpl,
    maxSteps: 6,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'done');
  assert.equal(res.doneReason, 'sent');
  assert.equal(res.stepCount, 4);
  assert.equal(driver.executed.length, 3);
  assert.equal(res.steps.every(s => s.tripped === undefined), true);
});

test('config defaults clampScroll and asyncDebugFrames to true and honors explicit false', () => {
  const def = defaults();
  assert.equal(def.clampScroll, true);
  assert.equal(def.asyncDebugFrames, true);

  const resolvedDef = resolveSettings({});
  assert.equal(resolvedDef.clampScroll, true);
  assert.equal(resolvedDef.asyncDebugFrames, true);

  const resolvedOff = resolveSettings({ cfg: { clampScroll: false, asyncDebugFrames: false } });
  assert.equal(resolvedOff.clampScroll, false);
  assert.equal(resolvedOff.asyncDebugFrames, false);
});

test('cerebellum normalizes scroll!360 with clampScroll default, specifies notch range in prompt, and feeds parseError hints', async () => {
  const { fetchImpl, requests } = makeMockFetch([
    '«scroll!360»',
    '«scroll!99999»',
    '«bogus!123»',
    '«done!"recovered"»',
  ]);
  const driver = makeStubDriver({ hashes: ['sc1', 'sc2', 'sc3', 'sc4'] });
  const res = await runCerebellumLoop({
    goal: 'scroll down then recover from invalid commands',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('scrollfix'),
    driver,
    fetchImpl,
    maxSteps: 6,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'done');
  assert.equal(res.stepCount, 4);

  // Prompt explicitly documents wheel notch units and range
  const sysPrompt = requests[0].body.messages[0].content;
  assert.match(sysPrompt, /«scroll!dy»/);
  assert.match(sysPrompt, /-100\.\.100/);
  assert.match(sysPrompt, /\+down/);
  assert.match(sysPrompt, /-up/);

  // Step 1 normalized scroll!360 -> dy: 3
  assert.deepEqual(driver.executed, [{ type: 'scroll', dy: 3 }]);
  assert.deepEqual(res.steps[0].action, { type: 'scroll', dy: 3 });
  assert.equal(res.steps[0].normalizedScrollFrom, 360);
  assert.match(requests[1].body.messages[1].content[0].text, /step1: scroll!3 \(normalized from 360\)/);

  // Step 2 unrecoverable scroll error feeds concise hint into step 3 prompt
  assert.equal(res.steps[1].parseError, 'SCROLL_OUT_OF_BOUNDS');
  assert.match(res.steps[1].parseHint, /-100\.\.100/);
  assert.match(requests[2].body.messages[1].content[0].text, /step2: invalid\(SCROLL_OUT_OF_BOUNDS\) - .*?-100\.\.100/);

  // Step 3 unknown verb feeds concise hint into step 4 prompt
  assert.equal(res.steps[2].parseError, 'UNKNOWN_VERB');
  assert.match(requests[3].body.messages[1].content[0].text, /step3: invalid\(UNKNOWN_VERB\) - .*scroll/);

  // Every step includes finite numeric timing fields
  for (const s of res.steps) {
    assert.equal(typeof s.saveFrameMs, 'number');
    assert.equal(Number.isFinite(s.saveFrameMs), true);
    assert.ok(s.saveFrameMs >= 0);
    assert.equal(typeof s.stepTotalMs, 'number');
    assert.equal(Number.isFinite(s.stepTotalMs), true);
    assert.ok(s.stepTotalMs >= 0);
  }

  // With clampScroll: false, scroll!360 is rejected and produces a corrective hint
  const strictMock = makeMockFetch(['«scroll!360»', '«scroll!3»', '«done!"ok"»']);
  const strictDriver = makeStubDriver({ hashes: ['st1', 'st2', 'st3'] });
  const strictRes = await runCerebellumLoop({
    goal: 'strict scroll test',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('strictscroll'),
    driver: strictDriver,
    fetchImpl: strictMock.fetchImpl,
    clampScroll: false,
    maxSteps: 4,
  });
  assert.equal(strictRes.ok, true);
  assert.equal(strictRes.steps[0].parseError, 'SCROLL_OUT_OF_BOUNDS');
  assert.match(strictMock.requests[1].body.messages[1].content[0].text, /invalid\(SCROLL_OUT_OF_BOUNDS\) - .*?-100\.\.100/);
  assert.deepEqual(strictDriver.executed, [{ type: 'scroll', dy: 3 }]);
});

test('cerebellum saves debug frames asynchronously by default, measures saveFrameMs and stepTotalMs, and drains before return', async () => {
  const { fetchImpl } = makeMockFetch(['«scroll!360»', '«done!"ok"»']);
  const driver = makeStubDriver({ hashes: ['t1', 't2'] });
  let step2EnteredWhileStep1Saving = false;
  let step1SaveDone = false;

  const origCapture = driver.captureFrame.bind(driver);
  let capCount = 0;
  driver.captureFrame = async (...args) => {
    capCount += 1;
    if (capCount === 2 && !step1SaveDone) {
      step2EnteredWhileStep1Saving = true;
    }
    return origCapture(...args);
  };
  driver.saveAnnotatedFrame = async ({ step }) => {
    const delayMs = step === 1 ? 80 : 15;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    if (step === 1) step1SaveDone = true;
    return {
      ok: true,
      path: `/tmp/mock-dbg/run-1/step-0${step}.jpg`,
      annotated: false,
    };
  };

  const res = await runCerebellumLoop({
    goal: 'async save timing test',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('asynctiming'),
    driver,
    fetchImpl,
    saveDebugFrames: true,
    maxSteps: 4,
  });

  assert.equal(res.ok, true);
  assert.equal(step2EnteredWhileStep1Saving, true, 'step 2 must not block on step 1 debug frame save');
  assert.equal(res.debugFramesDir, '/tmp/mock-dbg/run-1');
  assert.equal(res.steps[0].debugFramePath, '/tmp/mock-dbg/run-1/step-01.jpg');
  assert.equal(res.steps[1].debugFramePath, '/tmp/mock-dbg/run-1/step-02.jpg');
  assert.equal(Number.isFinite(res.steps[0].saveFrameMs), true);
  assert.ok(res.steps[0].saveFrameMs >= 60, `expected step 1 saveFrameMs >= 60, got ${res.steps[0].saveFrameMs}`);
  assert.equal(Number.isFinite(res.steps[0].stepTotalMs), true);
  assert.ok(res.steps[0].stepTotalMs < res.steps[0].saveFrameMs, `expected async stepTotalMs (${res.steps[0].stepTotalMs}) < saveFrameMs (${res.steps[0].saveFrameMs})`);

  // Also verify asyncDebugFrames: false waits synchronously
  const syncMock = makeMockFetch(['«scroll!2»', '«done!"ok"»']);
  const syncDriver = makeStubDriver({ hashes: ['sy1', 'sy2'] });
  let syncStep1Done = false;
  let syncStep2Waited = false;
  const origSyncCap = syncDriver.captureFrame.bind(syncDriver);
  let syncCapCount = 0;
  syncDriver.captureFrame = async (...args) => {
    syncCapCount += 1;
    if (syncCapCount === 2 && syncStep1Done) syncStep2Waited = true;
    return origSyncCap(...args);
  };
  syncDriver.saveAnnotatedFrame = async ({ step }) => {
    await new Promise(resolve => setTimeout(resolve, step === 1 ? 30 : 5));
    if (step === 1) syncStep1Done = true;
    return { ok: true, path: `/tmp/mock-dbg/sync/step-0${step}.jpg`, annotated: false };
  };
  const syncRes = await runCerebellumLoop({
    goal: 'sync save timing test',
    baseUrl: 'http://127.0.0.1:9999/v1/chat/completions',
    apiKey: makeFakeSecret('synctiming'),
    driver: syncDriver,
    fetchImpl: syncMock.fetchImpl,
    saveDebugFrames: true,
    asyncDebugFrames: false,
    maxSteps: 4,
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncStep2Waited, true);
  assert.ok(syncRes.steps[0].stepTotalMs >= syncRes.steps[0].saveFrameMs);
});
