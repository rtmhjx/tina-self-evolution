import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import worldPlugin, { FastCuaWorld } from '../index.mjs';
import {
  DEFAULT_DRIVER,
  DEFAULT_WIN_BRIDGE_URL,
  defaults,
  normalizeWinBridgeUrl,
  resolveSettings,
  validateDriver,
  validateTokenFilePath,
} from '../src/config.mjs';
import { mapImageToScreen } from '../src/ril.mjs';
import {
  buildWinBridgeActionPayload,
  createWinHttpDriver,
  isFullScreenTarget,
  resolveWinBridgeToken,
  validateHwnd,
} from '../src/win_http_driver.mjs';
import { createX11Driver } from '../src/x11_driver.mjs';

function makeTestJpeg(width = 960, height = 540) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

function makeFakeToken(tag = 'bridge') {
  return ['tok', tag, '0123456789abcdef0123456789'].join('-');
}

async function startMockBridgeServer({ token, onRequest } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let bodyJson = null;
    try {
      bodyJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      bodyJson = null;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const rec = {
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      auth: req.headers.authorization || '',
      body: bodyJson,
    };
    requests.push(rec);

    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `unauthorized header=${req.headers.authorization || ''}` }));
      return;
    }

    if (onRequest) {
      const handled = await onRequest(rec, res);
      if (handled !== false) return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('createWinHttpDriver exposes exact interface matching createX11Driver', () => {
  const x11Keys = Object.keys(createX11Driver({ display: ':21' })).sort();
  const winKeys = Object.keys(createWinHttpDriver({ winBridgeUrl: DEFAULT_WIN_BRIDGE_URL })).sort();
  assert.deepEqual(winKeys, x11Keys);
  assert.deepEqual(winKeys, [
    'activateWindow',
    'captureFrame',
    'display',
    'executeAction',
    'findWindowGeometry',
    'getScreenGeometry',
    'probeCapabilities',
    'probeWindowState',
    'saveAnnotatedFrame',
  ]);
});

test('config defaults remain x11-compatible and validate win_http settings', () => {
  const def = defaults();
  assert.equal(def.driver, DEFAULT_DRIVER);
  assert.equal(def.driver, 'x11');
  assert.equal(def.winBridgeUrl, 'http://127.0.0.1:18795');
  assert.equal(def.winBridgeToken, '');
  assert.equal(def.winBridgeTokenFile, '');

  const x11Cfg = resolveSettings({});
  assert.equal(x11Cfg.driver, 'x11');
  assert.match(x11Cfg.display, /^:[0-9]+([.][0-9]+)?$/);
  assert.equal(x11Cfg.windowTitle, 'QQ');

  const winCfg = resolveSettings({
    cfg: {
      driver: 'win_http',
      winBridgeUrl: 'http://127.0.0.1:19999///',
      winBridgeTokenFile: '/test/bridge.token',
    },
  });
  assert.equal(winCfg.driver, 'win_http');
  assert.equal(winCfg.display, 'win-http');
  assert.equal(winCfg.windowTitle, '*');
  assert.equal(winCfg.winBridgeUrl, 'http://127.0.0.1:19999');

  const winNamedCfg = resolveSettings({
    cfg: {
      driver: 'win_http',
      windowTitle: 'Notepad',
    },
  });
  assert.equal(winNamedCfg.windowTitle, 'Notepad');

  assert.equal(validateDriver('WIN_HTTP'), 'win_http');
  assert.throws(() => validateDriver('wayland'), /INVALID_DRIVER/);
  assert.throws(() => normalizeWinBridgeUrl('ftp://127.0.0.1:18795'), /INVALID_WIN_BRIDGE_URL_PROTOCOL/);
  assert.throws(() => normalizeWinBridgeUrl('not-a-url'), /INVALID_WIN_BRIDGE_URL/);
  assert.throws(() => validateTokenFilePath('/tmp/../secret'), /INVALID_WIN_BRIDGE_TOKEN_FILE/);
  assert.throws(() => validateTokenFilePath('/tmp/bad\0tok'), /INVALID_WIN_BRIDGE_TOKEN_FILE/);
});

test('win_http_driver covers Bearer auth, token file, 401 redaction, health, and screen geometry', async () => {
  const token = makeFakeToken('auth');
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1050-tok-'));
  const tokenFile = join(tempDir, 'bridge.token');
  writeFileSync(tokenFile, `${token}\n`, 'utf8');

  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'GET' && rec.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          pid: 4242,
          screen: { width: 1920, height: 1080 },
          dpi_aware: true,
          version: '0.1.6',
        }));
        return true;
      }
      return false;
    },
  });

  try {
    assert.equal(resolveWinBridgeToken({ winBridgeTokenFile: tokenFile }), token);
    assert.equal(resolveWinBridgeToken({ winBridgeToken: 'explicit', winBridgeTokenFile: tokenFile }), 'explicit');

    const driver = createWinHttpDriver({
      winBridgeUrl: bridge.url,
      winBridgeTokenFile: tokenFile,
      execFileImpl: async (bin, args) => {
        if (bin === 'which' && args[0] === 'ffmpeg') return { stdout: '/usr/bin/ffmpeg\n', stderr: '' };
        throw new Error('missing');
      },
    });
    assert.equal(driver.display, 'win-http');

    const caps = await driver.probeCapabilities();
    assert.equal(caps.ok, true);
    assert.equal(caps.tools.win_http_bridge, true);
    assert.equal(caps.tools.ffmpeg, true);
    assert.deepEqual(caps.missing, []);
    assert.equal(bridge.requests[0].auth, `Bearer ${token}`);

    const screen = await driver.getScreenGeometry();
    assert.deepEqual(screen, { width: 1920, height: 1080 });

    // Wrong token returns structured failure and redacts echoed token
    const badDriver = createWinHttpDriver({
      winBridgeUrl: bridge.url,
      winBridgeToken: 'wrong-token-value',
      execFileImpl: async () => { throw new Error('missing'); },
    });
    const badCaps = await badDriver.probeCapabilities();
    assert.equal(badCaps.ok, false);
    assert.equal(badCaps.tools.win_http_bridge, false);
    assert.deepEqual(badCaps.missing, ['win_http_bridge']);
    assert.match(badCaps.error, /WIN_BRIDGE_HTTP_401/);
    assert.equal(badCaps.error.includes('wrong-token-value'), false);
    assert.equal(badCaps.error.includes(token), false);
    assert.equal(await badDriver.getScreenGeometry(), null);

    // Missing token fails cleanly before making any HTTP call
    const reqCountBefore = bridge.requests.length;
    const noTokDriver = createWinHttpDriver({ winBridgeUrl: bridge.url });
    const noTokCaps = await noTokDriver.probeCapabilities();
    assert.equal(noTokCaps.ok, false);
    assert.match(noTokCaps.error, /MISSING_WIN_BRIDGE_TOKEN/);
    assert.equal(bridge.requests.length, reqCountBefore);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await bridge.close();
  }
});

test('win_http_driver covers probeWindowState, full-screen targets, minimized detection, and activateWindow', async () => {
  const token = makeFakeToken('win');
  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'GET' && rec.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid: 100, screen: { width: 2560, height: 1440 }, dpi_aware: true, version: '0.1.6' }));
        return true;
      }
      if (rec.method === 'GET' && rec.pathname === '/windows') {
        const title = rec.searchParams.title || '';
        const list = title.toLowerCase() === 'game'
          ? [
              { hwnd: '0x101', title: 'Game Launcher', x: 10, y: 10, width: 64, height: 64 },
              { hwnd: '0x202', title: 'Game Small', x: 100, y: 100, width: 800, height: 600 },
              { hwnd: '0x303', title: 'Game Main', x: 200, y: 100, width: 1600, height: 900 },
            ]
          : title.toLowerCase() === 'minimized'
            ? [{ hwnd: '0x404', title: 'Minimized App', x: -32000, y: -32000, width: 160, height: 28 }]
            : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, windows: list }));
        return true;
      }
      if (rec.method === 'POST' && rec.pathname === '/activate') {
        if (rec.body?.hwnd === '0xdead') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Window not found' }));
          return true;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          hwnd: rec.body.hwnd,
          title: 'Restored App',
          x: 50,
          y: 60,
          width: 1280,
          height: 720,
        }));
        return true;
      }
      return false;
    },
  });

  try {
    const driver = createWinHttpDriver({ winBridgeUrl: bridge.url, winBridgeToken: token });

    // Full-screen targets: undefined, '', '*', 'desktop'
    assert.equal(isFullScreenTarget(undefined), true);
    assert.equal(isFullScreenTarget(''), true);
    assert.equal(isFullScreenTarget('*'), true);
    assert.equal(isFullScreenTarget('desktop'), true);
    assert.equal(isFullScreenTarget('Notepad'), false);

    for (const target of [undefined, '', '*', 'desktop']) {
      const state = await driver.probeWindowState(target);
      assert.equal(state.viewable.id, 'desktop');
      assert.equal(state.viewable.fullScreen, true);
      assert.equal(state.viewable.width, 2560);
      assert.equal(state.viewable.height, 1440);
      assert.equal(state.hidden, null);
    }

    // Filters tiny window (<120) and selects largest area window
    const found = await driver.findWindowGeometry('Game');
    assert.equal(found.id, '0x303');
    assert.equal(found.width, 1600);
    assert.equal(found.height, 900);

    // Offscreen minimized window
    const minState = await driver.probeWindowState('minimized');
    assert.equal(minState.viewable, null);
    assert.equal(minState.hidden.id, '0x404');
    assert.equal(minState.hidden.mapState, 'IsUnMapped');

    // activateWindow validation, dryRun, desktop noop, live, and error
    assert.throws(() => validateHwnd('not-hex'), /INVALID_WINDOW_ID/);
    await assert.rejects(() => driver.activateWindow('12345'), /INVALID_WINDOW_ID/);

    const desktopAct = await driver.activateWindow('desktop');
    assert.equal(desktopAct.method, 'desktop_noop');
    assert.equal(desktopAct.executed, false);

    const dryAct = await driver.activateWindow('0x404', { dryRun: true });
    assert.equal(dryAct.dryRun, true);
    assert.equal(dryAct.executed, false);
    assert.deepEqual(dryAct.args, ['activate', '0x404']);

    const liveAct = await driver.activateWindow('0x404', { dryRun: false, settleMs: 0 });
    assert.equal(liveAct.ok, true);
    assert.equal(liveAct.executed, true);
    assert.equal(liveAct.method, 'win_http_activate');
    assert.equal(liveAct.window.x, 50);

    await assert.rejects(() => driver.activateWindow('0xdead', { settleMs: 0 }), /WINDOW_ACTIVATE_FAILED/);
  } finally {
    await bridge.close();
  }
});

test('win_http_driver captureFrame maps cropped & full-screen coords accurately and saves outPath', async () => {
  const token = makeFakeToken('shot');
  const fullShot = makeTestJpeg(960, 540);
  const cropShot = makeTestJpeg(800, 450);
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1050-shot-'));

  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'GET' && rec.pathname === '/screenshot') {
        if (rec.searchParams.hwnd) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            width: 800,
            height: 450,
            orig_width: 1600,
            orig_height: 900,
            crop_x: 200,
            crop_y: 100,
            format: 'jpeg',
            base64: cropShot.toString('base64'),
          }));
          return true;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          width: 960,
          height: 540,
          orig_width: 1920,
          orig_height: 1080,
          crop_x: 0,
          crop_y: 0,
          format: 'jpeg',
          base64: fullShot.toString('base64'),
        }));
        return true;
      }
      return false;
    },
  });

  try {
    const driver = createWinHttpDriver({ winBridgeUrl: bridge.url, winBridgeToken: token });
    const outPath = join(tempDir, 'full.jpg');

    const fullFrame = await driver.captureFrame({
      windowGeom: { id: 'desktop', hwnd: '0x0', x: 0, y: 0, width: 1920, height: 1080, fullScreen: true },
      maxWidth: 960,
      jpegQuality: 72,
      outPath,
    });
    assert.equal(fullFrame.ok, true);
    assert.equal(fullFrame.imageWidth, 960);
    assert.equal(fullFrame.imageHeight, 540);
    assert.equal(fullFrame.cropWidth, 1920);
    assert.equal(fullFrame.cropHeight, 1080);
    assert.equal(fullFrame.screenWidth, 1920);
    assert.equal(fullFrame.screenHeight, 1080);
    assert.equal(fullFrame.path, outPath);
    assert.equal(existsSync(outPath), true);
    assert.equal('hwnd' in bridge.requests[0].searchParams, false);
    assert.equal(bridge.requests[0].searchParams.quality, '72');
    assert.equal(bridge.requests[0].searchParams.max_width, '960');
    assert.equal(bridge.requests[0].searchParams.max_height, '960');

    const fullMapped = mapImageToScreen(480, 270, fullFrame);
    assert.equal(fullMapped.x, 960);
    assert.equal(fullMapped.y, 540);

    const cropFrame = await driver.captureFrame({
      windowGeom: { id: '0x303', hwnd: '0x303', x: 200, y: 100, width: 1600, height: 900 },
      screenGeom: { width: 1920, height: 1080 },
      maxWidth: 800,
    });
    assert.equal(bridge.requests[1].searchParams.hwnd, '0x303');
    assert.equal(cropFrame.cropX, 200);
    assert.equal(cropFrame.cropY, 100);
    assert.equal(cropFrame.cropWidth, 1600);
    assert.equal(cropFrame.cropHeight, 900);
    const cropMapped = mapImageToScreen(400, 225, cropFrame);
    assert.equal(cropMapped.x, 1000);
    assert.equal(cropMapped.y, 550);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await bridge.close();
  }
});

test('win_http_driver builds and sends all action payloads and respects dryRun', async () => {
  const token = makeFakeToken('act');
  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'POST' && rec.pathname === '/action') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: `mock_${rec.body.type}` }));
        return true;
      }
      return false;
    },
  });

  try {
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'click', x: 10, y: 20, button: 'middle', clicks: 2 }),
      { type: 'click', x: 10, y: 20, button: 'middle', clicks: 2 },
    );
    assert.deepEqual(buildWinBridgeActionPayload({ type: 'dblclick', x: 1, y: 2 }), { type: 'double_click', x: 1, y: 2 });
    assert.deepEqual(buildWinBridgeActionPayload({ type: 'rightclick', x: 3, y: 4 }), { type: 'right_click', x: 3, y: 4 });
    assert.deepEqual(buildWinBridgeActionPayload({ type: 'move', x: 5, y: 6 }), { type: 'move', x: 5, y: 6 });
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'drag', x: 10, y: 20, to_x: 300, to_y: 400, steps: 8, duration_ms: 250 }),
      { type: 'drag', x: 10, y: 20, to_x: 300, to_y: 400, steps: 8, duration_ms: 250 },
    );
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'scroll', dy: 4 }),
      { type: 'scroll', direction: 'down', amount: 4 },
    );
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'scroll', dy: -2 }),
      { type: 'scroll', direction: 'up', amount: 2 },
    );
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'scroll', x: 50, y: 60, delta: -240 }),
      { type: 'scroll', x: 50, y: 60, delta: -240 },
    );
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'type', text: '你好世界' }),
      { type: 'type', text: '你好世界' },
    );
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'key', key: 'ctrl+shift+s', hold_ms: 150 }),
      { type: 'hotkey', keys: ['ctrl', 'shift', 's'], hold_ms: 150 },
    );
    assert.deepEqual(
      buildWinBridgeActionPayload({ type: 'key', key: 'w', hold_ms: 400 }),
      { type: 'key', key: 'w', hold_ms: 400 },
    );
    assert.deepEqual(buildWinBridgeActionPayload({ type: 'wait', ms: 250 }), { type: 'wait', ms: 250 });
    assert.equal(buildWinBridgeActionPayload({ type: 'done', reason: 'ok' }), null);
    assert.throws(() => buildWinBridgeActionPayload({ type: 'click', x: -1, y: 0 }), /INVALID_COORD/);
    assert.throws(() => buildWinBridgeActionPayload({ type: 'key', key: '-bad' }), /INVALID_KEY/);

    const driver = createWinHttpDriver({ winBridgeUrl: bridge.url, winBridgeToken: token });

    const dry = await driver.executeAction({ type: 'click', x: 100, y: 200 }, { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.executed, false);
    assert.equal(bridge.requests.length, 0);

    const actions = [
      { type: 'click', x: 100, y: 200 },
      { type: 'dblclick', x: 110, y: 210 },
      { type: 'rightclick', x: 120, y: 220 },
      { type: 'move', x: 130, y: 230 },
      { type: 'drag', x: 10, y: 10, to_x: 90, to_y: 90, steps: 5, duration_ms: 100 },
      { type: 'scroll', dy: 3 },
      { type: 'type', text: 'hello' },
      { type: 'key', key: 'ctrl+v' },
      { type: 'wait', ms: 50 },
    ];
    for (const act of actions) {
      const res = await driver.executeAction(act);
      assert.equal(res.ok, true);
      assert.equal(res.executed, true);
      assert.equal(res.command, 'win_http');
    }
    assert.equal(bridge.requests.length, actions.length);
    assert.deepEqual(bridge.requests[4].body, { type: 'drag', x: 10, y: 10, to_x: 90, to_y: 90, steps: 5, duration_ms: 100 });
    assert.deepEqual(bridge.requests[7].body, { type: 'hotkey', keys: ['ctrl', 'v'] });
  } finally {
    await bridge.close();
  }
});

test('win_http_driver saveAnnotatedFrame reuses local ffmpeg crosshair filter and fails open', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1050-dbg-'));
  const tempDir = join(baseDir, 'tmp');
  const debugDir = join(baseDir, 'debug');
  const rawFrame = makeTestJpeg(400, 300);
  const ffmpegCalls = [];
  let failFfmpeg = false;

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: 'http://127.0.0.1:18795',
      tempDir,
      execFileImpl: async (bin, args, opts) => {
        assert.equal(bin, 'ffmpeg');
        assert.equal(opts.env, undefined);
        ffmpegCalls.push(args);
        if (failFfmpeg) throw new Error('ffmpeg boom');
        writeFileSync(args[args.length - 1], Buffer.concat([rawFrame, Buffer.from('WIN')]));
        return { stdout: '', stderr: '' };
      },
    });

    const okRes = await driver.saveAnnotatedFrame({
      frameBase64: rawFrame.toString('base64'),
      action: { type: 'click', x: 200, y: 150 },
      imageWidth: 400,
      imageHeight: 300,
      step: 1,
      runId: 'win-run',
      debugDir,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.annotated, true);
    assert.match(ffmpegCalls[0][ffmpegCalls[0].indexOf('-vf') + 1], /drawbox=/);

    failFfmpeg = true;
    const fbRes = await driver.saveAnnotatedFrame({
      frameBase64: rawFrame.toString('base64'),
      action: { type: 'click', x: 200, y: 150 },
      imageWidth: 400,
      imageHeight: 300,
      step: 2,
      runId: 'win-run',
      debugDir,
    });
    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.annotated, false);
    assert.deepEqual(readFileSync(fbRes.path), rawFrame);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('FastCuaWorld wires driver=win_http end-to-end with full-screen default and zero token leakage', async () => {
  const bridgeToken = makeFakeToken('e2ewin');
  const apiKey = ['sk', 'wintest', 'abcdef0123456789'].join('-');
  const shot = makeTestJpeg(960, 540);
  const vlmReplies = ['«click!480,270»', '«done!"clicked_center"»'];
  let vlmIdx = 0;

  const bridge = await startMockBridgeServer({
    token: bridgeToken,
    onRequest(rec, res) {
      if (rec.method === 'GET' && rec.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid: 777, screen: { width: 1920, height: 1080 }, dpi_aware: true, version: '0.1.6' }));
        return true;
      }
      if (rec.method === 'GET' && rec.pathname === '/screenshot') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          width: 960,
          height: 540,
          orig_width: 1920,
          orig_height: 1080,
          crop_x: 0,
          crop_y: 0,
          format: 'jpeg',
          base64: shot.toString('base64'),
        }));
        return true;
      }
      if (rec.method === 'POST' && rec.pathname === '/action') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: 'sendinput_mouse' }));
        return true;
      }
      return false;
    },
  });

  const vlmServer = http.createServer((_req, res) => {
    const content = vlmReplies[Math.min(vlmIdx++, vlmReplies.length - 1)];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
    }));
  });
  await new Promise(resolve => vlmServer.listen(0, '127.0.0.1', resolve));
  const vlmUrl = `http://127.0.0.1:${vlmServer.address().port}/v1/chat/completions`;

  try {
    const world = worldPlugin.create({
      cfg: {
        driver: 'win_http',
        winBridgeUrl: bridge.url,
        winBridgeToken: bridgeToken,
        baseUrl: vlmUrl,
      },
      apiKey,
      execFileImpl: async () => ({ stdout: '/usr/bin/ffmpeg\n', stderr: '' }),
    });
    assert.ok(world instanceof FastCuaWorld);

    await world.start({ name: 'mock-host' });
    assert.match(world.environmentPrompt(), /win_http\/bridge ready\/key configured/);
    assert.equal(world.environmentPrompt().includes(bridgeToken), false);

    const toolMap = Object.fromEntries(world.tools().map(t => [t.name, t]));
    const statusRaw = await toolMap.cua_status.handler({});
    assert.equal(statusRaw.includes(bridgeToken), false);
    assert.equal(statusRaw.includes(apiKey), false);
    const status = JSON.parse(statusRaw);
    assert.equal(status.ok, true);
    assert.equal(status.driver, 'win_http');
    assert.equal(status.winBridgeTokenConfigured, true);
    assert.equal(status.windowTitle, '*');
    assert.equal(status.windowFound, true);
    assert.equal(status.windowGeom.id, 'desktop');

    // driver mismatch rejected cleanly
    const mismatchWrap = await toolMap.cua_act.handler({ goal: 'wrong driver', driver: 'x11' });
    assert.equal(mismatchWrap.failed, true);
    assert.equal(JSON.parse(mismatchWrap.text).reason, 'driver_mismatch');

    // Full-screen cua_act without windowTitle
    const actRaw = await toolMap.cua_act.handler({ goal: 'click screen center', maxSteps: 4, dryRun: false });
    assert.equal(actRaw.includes(bridgeToken), false);
    const act = JSON.parse(actRaw);
    assert.equal(act.ok, true);
    assert.equal(act.doneReason, 'clicked_center');
    const actionReq = bridge.requests.find(r => r.method === 'POST' && r.pathname === '/action');
    assert.deepEqual(actionReq.body, { type: 'click', x: 960, y: 540 });

    await world.stop();
  } finally {
    await new Promise(resolve => vlmServer.close(resolve));
    await bridge.close();
  }
});

test('win_http_driver 0.1.8 captureFrame supports roi, upscale, and accurate screen coordinate mapping', async () => {
  const token = makeFakeToken('roi');
  const roiShot = makeTestJpeg(400, 300);
  const upscaledShot = makeTestJpeg(800, 600);
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1123-roi-'));
  const ffmpegCalls = [];

  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'GET' && rec.pathname === '/screenshot') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          width: 400,
          height: 300,
          orig_width: 400,
          orig_height: 300,
          crop_x: 300,
          crop_y: 150,
          format: 'jpeg',
          base64: roiShot.toString('base64'),
        }));
        return true;
      }
      return false;
    },
  });

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: bridge.url,
      winBridgeToken: token,
      tempDir,
      execFileImpl: async (bin, args) => {
        assert.equal(bin, 'ffmpeg');
        ffmpegCalls.push(args);
        writeFileSync(args[args.length - 1], upscaledShot);
        return { stdout: '', stderr: '' };
      },
    });

    // Window-relative ROI auto-upscales to maxWidth=800
    const roiFrame = await driver.captureFrame({
      windowGeom: { id: '0x303', hwnd: '0x303', x: 200, y: 100, width: 1600, height: 900 },
      screenGeom: { width: 1920, height: 1080 },
      roi: { x: 100, y: 50, width: 400, height: 300 },
      maxWidth: 800,
    });
    assert.equal(bridge.requests[0].searchParams.hwnd, '0x303');
    assert.equal(bridge.requests[0].searchParams.crop, '300,150,700,450');
    assert.equal(roiFrame.roiApplied, true);
    assert.equal(roiFrame.upscaleApplied, true);
    assert.equal(roiFrame.overlayApplied, false);
    assert.equal(roiFrame.cropX, 300);
    assert.equal(roiFrame.cropY, 150);
    assert.equal(roiFrame.cropWidth, 400);
    assert.equal(roiFrame.cropHeight, 300);
    assert.equal(roiFrame.imageWidth, 800);
    assert.equal(roiFrame.imageHeight, 600);
    assert.equal(ffmpegCalls.length, 1);
    assert.match(ffmpegCalls[0][ffmpegCalls[0].indexOf('-vf') + 1], /scale=800:-2:flags=lanczos/);

    // Center of 800x600 upscaled ROI (400,300) maps back to (300+200, 150+150) = (500, 300)
    const mapped = mapImageToScreen(400, 300, roiFrame);
    assert.equal(mapped.x, 500);
    assert.equal(mapped.y, 300);

    // Explicit upscale: false skips ffmpeg while preserving roiApplied
    const noUpFrame = await driver.captureFrame({
      windowGeom: { id: '0x303', hwnd: '0x303', x: 200, y: 100, width: 1600, height: 900 },
      screenGeom: { width: 1920, height: 1080 },
      roi: { x: 100, y: 50, width: 400, height: 300 },
      upscale: false,
      maxWidth: 800,
    });
    assert.equal(noUpFrame.roiApplied, true);
    assert.equal(noUpFrame.upscaleApplied, false);
    assert.equal(noUpFrame.imageWidth, 400);
    assert.equal(noUpFrame.imageHeight, 300);
    assert.equal(ffmpegCalls.length, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await bridge.close();
  }
});

test('win_http_driver 0.1.8 captureFrame supports gridOverlay and markLastAction and fails open', async () => {
  const token = makeFakeToken('grid');
  const shot = makeTestJpeg(800, 450);
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1123-grid-'));
  const ffmpegCalls = [];
  let failFfmpeg = false;

  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'GET' && rec.pathname === '/screenshot') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          width: 800,
          height: 450,
          orig_width: 1600,
          orig_height: 900,
          crop_x: 0,
          crop_y: 0,
          format: 'jpeg',
          base64: shot.toString('base64'),
        }));
        return true;
      }
      return false;
    },
  });

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: bridge.url,
      winBridgeToken: token,
      tempDir,
      execFileImpl: async (bin, args) => {
        assert.equal(bin, 'ffmpeg');
        ffmpegCalls.push(args);
        if (failFfmpeg) throw new Error('ffmpeg unavailable');
        writeFileSync(args[args.length - 1], Buffer.concat([shot, Buffer.from('GRID')]));
        return { stdout: '', stderr: '' };
      },
    });

    // Default off: never invokes ffmpeg
    const plain = await driver.captureFrame({ maxWidth: 800 });
    assert.equal(plain.overlayApplied, false);
    assert.equal(ffmpegCalls.length, 0);

    // Enabled: draws grid + lastAction marker
    const overlaid = await driver.captureFrame({
      maxWidth: 800,
      gridOverlay: true,
      gridStepPx: 100,
      markLastAction: true,
      lastAction: { type: 'click', x: 120, y: 240 },
    });
    assert.equal(overlaid.overlayApplied, true);
    assert.equal(ffmpegCalls.length, 1);
    const vf = ffmpegCalls[0][ffmpegCalls[0].indexOf('-vf') + 1];
    assert.match(vf, /drawgrid=w=100:h=100/);
    assert.match(vf, /drawbox=/);
    assert.notEqual(overlaid.sha256, plain.sha256);

    // Fail-open when ffmpeg errors
    failFfmpeg = true;
    const fallback = await driver.captureFrame({
      maxWidth: 800,
      gridOverlay: true,
      gridStepPx: 100,
    });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.overlayApplied, false);
    assert.equal(fallback.sha256, plain.sha256);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await bridge.close();
  }
});

test('win_http_driver 0.1.8 path action validates points and degrades cleanly to sampleSmoothPath segmented drag', async () => {
  const token = makeFakeToken('path');
  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'POST' && rec.pathname === '/action') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: `mock_${rec.body.type}` }));
        return true;
      }
      return false;
    },
  });

  try {
    // Strict validation
    assert.throws(() => buildWinBridgeActionPayload({ type: 'path', points: [] }), /INVALID_PATH/);
    assert.throws(() => buildWinBridgeActionPayload({ type: 'path', points: [{ x: 10, y: 20 }] }), /INVALID_PATH/);
    assert.throws(() => buildWinBridgeActionPayload({ type: 'path', points: Array.from({ length: 65 }, (_, i) => ({ x: i, y: i })) }), /INVALID_PATH/);
    assert.throws(() => buildWinBridgeActionPayload({ type: 'path', points: [{ x: 10, y: 20 }, { x: -5, y: 30 }] }), /INVALID_COORD/);
    assert.equal(buildWinBridgeActionPayload({ type: 'path', points: [{ x: 10, y: 10 }, { x: 10, y: 10 }] }), null);

    const pathAction = {
      type: 'path',
      points: [{ x: 100, y: 100 }, { x: 120, y: 110 }, { x: 140, y: 105 }],
      x: 100,
      y: 100,
      toX: 140,
      toY: 105,
    };
    const built = buildWinBridgeActionPayload(pathAction);
    assert.equal(built.type, 'path_segmented_drag');
    assert.equal(built.degradedFrom, 'path');
    assert.ok(built.segments.length >= 2);
    assert.equal(built.segments[0].type, 'drag');
    assert.equal(built.segments[0].x, 100);
    assert.equal(built.segments[0].y, 100);
    const lastSeg = built.segments[built.segments.length - 1];
    assert.equal(lastSeg.to_x, 140);
    assert.equal(lastSeg.to_y, 105);

    const driver = createWinHttpDriver({ winBridgeUrl: bridge.url, winBridgeToken: token });

    // dryRun plans segmented drags without HTTP calls
    const dryRes = await driver.executeAction(pathAction, { dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.executed, false);
    assert.equal(dryRes.degraded, true);
    assert.equal(dryRes.degradeReason, 'win_bridge_no_native_path_using_segmented_drag');
    assert.equal(dryRes.segmentCount, built.segments.length);
    assert.equal(bridge.requests.length, 0);

    // Live execution sends each drag segment sequentially
    const liveRes = await driver.executeAction(pathAction, { dryRun: false });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.executed, true);
    assert.equal(liveRes.method, 'win_http_path_segmented_drag');
    assert.equal(liveRes.degraded, true);
    assert.equal(liveRes.degradeReason, 'win_bridge_no_native_path_using_segmented_drag');
    assert.equal(liveRes.segmentCount, built.segments.length);
    assert.equal(bridge.requests.length, built.segments.length);
    assert.ok(bridge.requests.every(r => r.body.type === 'drag'));
  } finally {
    await bridge.close();
  }
});

test('win_http_driver W-1130 captureFrame uses raw=1 binary JPEG, headers, captureTimings, and keep-alive reuse', async () => {
  const token = makeFakeToken('w1130raw');
  const rawShot = makeTestJpeg(960, 540);
  let connectionCount = 0;
  let lastAccept = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    lastAccept = req.headers.accept || '';
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ ok: false, error: `unauthorized ${req.headers.authorization}` }));
      return;
    }
    if (url.pathname === '/screenshot') {
      assert.equal(url.searchParams.get('raw'), '1');
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': String(rawShot.length),
        connection: 'keep-alive',
        'x-cua-width': '960',
        'x-cua-height': '540',
        'x-cua-orig-width': '1920',
        'x-cua-orig-height': '1080',
        'x-cua-crop-x': '0',
        'x-cua-crop-y': '0',
        'x-cua-format': 'jpeg',
        'x-cua-upscaled': '0',
        'x-cua-timing-ms': JSON.stringify({ grab_ms: 14.25, resize_ms: 3.5, encode_ms: 4.1, total_ms: 21.9 }),
      });
      res.end(rawShot);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  server.on('connection', () => { connectionCount += 1; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  let ffmpegCalled = false;

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: url,
      winBridgeToken: token,
      execFileImpl: async () => {
        ffmpegCalled = true;
        throw new Error('ffmpeg should not be called');
      },
    });

    const frame1 = await driver.captureFrame({
      windowGeom: { id: 'desktop', hwnd: '0x0', x: 0, y: 0, width: 1920, height: 1080, fullScreen: true },
      maxWidth: 960,
      jpegQuality: 72,
    });
    // Allow undici to return the socket to the idle keep-alive pool (normal gap between VLM steps).
    await new Promise(resolve => setTimeout(resolve, 15));
    const frame2 = await driver.captureFrame({
      windowGeom: { id: 'desktop', hwnd: '0x0', x: 0, y: 0, width: 1920, height: 1080, fullScreen: true },
      maxWidth: 960,
      jpegQuality: 72,
    });

    assert.equal(ffmpegCalled, false);
    assert.match(lastAccept, /image\/jpeg/);
    assert.equal(connectionCount, 1);
    assert.equal(frame1.ok, true);
    assert.equal(frame1.mimeType, 'image/jpeg');
    assert.equal(frame1.bytes, rawShot.length);
    assert.deepEqual(Buffer.from(frame1.base64, 'base64'), rawShot);
    assert.equal(frame1.imageWidth, 960);
    assert.equal(frame1.imageHeight, 540);
    assert.equal(frame1.origWidth, 1920);
    assert.equal(frame1.origHeight, 1080);
    assert.equal(frame1.upscaleApplied, false);
    assert.deepEqual(
      {
        bridgeGrabMs: frame1.captureTimings.bridgeGrabMs,
        bridgeResizeMs: frame1.captureTimings.bridgeResizeMs,
        bridgeEncodeMs: frame1.captureTimings.bridgeEncodeMs,
        bridgeTotalMs: frame1.captureTimings.bridgeTotalMs,
        ffmpegMs: frame1.captureTimings.ffmpegMs,
        transferMode: frame1.captureTimings.transferMode,
      },
      {
        bridgeGrabMs: 14.25,
        bridgeResizeMs: 3.5,
        bridgeEncodeMs: 4.1,
        bridgeTotalMs: 21.9,
        ffmpegMs: 0,
        transferMode: 'raw_jpeg',
      },
    );
    assert.ok(frame1.captureTimings.httpMs >= 0);
    assert.ok(frame1.captureTimings.totalMs >= frame1.captureTimings.httpMs);
    assert.equal(frame2.captureTimings.transferMode, 'raw_jpeg');

    // Error response in raw-requested path still redacts bearer token
    const badDriver = createWinHttpDriver({ winBridgeUrl: url, winBridgeToken: 'secret-bad-tok' });
    await assert.rejects(
      () => badDriver.captureFrame({ maxWidth: 960 }),
      (err) => {
        assert.match(err.message, /WIN_BRIDGE_HTTP_401/);
        assert.equal(err.message.includes('secret-bad-tok'), false);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('win_http_driver W-1130 falls back seamlessly to legacy JSON bridge and tolerates malformed timing header', async () => {
  const token = makeFakeToken('w1130fb');
  const shot = makeTestJpeg(800, 450);
  let mode = 'legacy_no_timing';

  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method === 'GET' && rec.pathname === '/screenshot') {
        assert.equal(rec.searchParams.raw, '1');
        if (mode === 'legacy_no_timing') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            width: 800,
            height: 450,
            orig_width: 1600,
            orig_height: 900,
            crop_x: 0,
            crop_y: 0,
            format: 'jpeg',
            base64: shot.toString('base64'),
          }));
          return true;
        }
        if (mode === 'json_with_timing') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            width: 800,
            height: 450,
            orig_width: 1600,
            orig_height: 900,
            crop_x: 10,
            crop_y: 20,
            format: 'jpeg',
            base64: shot.toString('base64'),
            timing_ms: { grab_ms: 8.1, resize_ms: 2.2, encode_ms: 3.3, total_ms: 13.6 },
          }));
          return true;
        }
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'x-cua-width': '800',
          'x-cua-height': '450',
          'x-cua-orig-width': '1600',
          'x-cua-orig-height': '900',
          'x-cua-crop-x': '0',
          'x-cua-crop-y': '0',
          'x-cua-format': 'jpeg',
          'x-cua-timing-ms': '{not-json',
        });
        res.end(shot);
        return true;
      }
      return false;
    },
  });

  try {
    const driver = createWinHttpDriver({ winBridgeUrl: bridge.url, winBridgeToken: token });

    const legacy = await driver.captureFrame({ maxWidth: 800 });
    assert.equal(legacy.captureTimings.transferMode, 'json_base64');
    assert.equal(legacy.captureTimings.bridgeGrabMs, null);
    assert.equal(legacy.captureTimings.bridgeResizeMs, null);
    assert.equal(legacy.captureTimings.bridgeEncodeMs, null);
    assert.equal(legacy.captureTimings.bridgeTotalMs, null);
    assert.equal(legacy.captureTimings.ffmpegMs, 0);
    assert.ok(legacy.captureTimings.httpMs >= 0);
    assert.ok(legacy.captureTimings.totalMs >= 0);
    assert.deepEqual(Buffer.from(legacy.base64, 'base64'), shot);

    mode = 'json_with_timing';
    const timedJson = await driver.captureFrame({ maxWidth: 800 });
    assert.equal(timedJson.captureTimings.transferMode, 'json_base64');
    assert.equal(timedJson.captureTimings.bridgeGrabMs, 8.1);
    assert.equal(timedJson.captureTimings.bridgeResizeMs, 2.2);
    assert.equal(timedJson.captureTimings.bridgeEncodeMs, 3.3);
    assert.equal(timedJson.captureTimings.bridgeTotalMs, 13.6);
    assert.equal(timedJson.cropX, 10);
    assert.equal(timedJson.cropY, 20);

    mode = 'raw_bad_timing';
    const badTiming = await driver.captureFrame({ maxWidth: 800 });
    assert.equal(badTiming.captureTimings.transferMode, 'raw_jpeg');
    assert.equal(badTiming.captureTimings.bridgeGrabMs, null);
    assert.equal(badTiming.captureTimings.bridgeTotalMs, null);
    assert.equal(badTiming.imageWidth, 800);
  } finally {
    await bridge.close();
  }
});

test('win_http_driver W-1130 allow_upscale=1 skips ffmpeg without overlay and delegates back when overlay or legacy', async () => {
  const token = makeFakeToken('w1130up');
  const tempDir = mkdtempSync(join(tmpdir(), 'fast-cua-w1130-up-'));
  const ffmpegCalls = [];
  let scenario = 'bridge_landscape';

  const bridge = await startMockBridgeServer({
    token,
    onRequest(rec, res) {
      if (rec.method !== 'GET' || rec.pathname !== '/screenshot') return false;
      if (scenario === 'bridge_landscape') {
        assert.equal(rec.searchParams.raw, '1');
        assert.equal(rec.searchParams.allow_upscale, '1');
        const img = makeTestJpeg(800, 600);
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'x-cua-width': '800',
          'x-cua-height': '600',
          'x-cua-orig-width': '400',
          'x-cua-orig-height': '300',
          'x-cua-crop-x': '300',
          'x-cua-crop-y': '150',
          'x-cua-format': 'jpeg',
          'x-cua-upscaled': '1',
          'x-cua-timing-ms': JSON.stringify({ grab_ms: 5.0, resize_ms: 2.5, encode_ms: 3.0, total_ms: 10.5 }),
        });
        res.end(img);
        return true;
      }
      if (scenario === 'bridge_tall_height_capped') {
        assert.equal(rec.searchParams.allow_upscale, '1');
        const img = makeTestJpeg(533, 800);
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'x-cua-width': '533',
          'x-cua-height': '800',
          'x-cua-orig-width': '400',
          'x-cua-orig-height': '600',
          'x-cua-crop-x': '100',
          'x-cua-crop-y': '50',
          'x-cua-format': 'jpeg',
          'x-cua-upscaled': '1',
        });
        res.end(img);
        return true;
      }
      if (scenario === 'bridge_4x_clamped') {
        assert.equal(rec.searchParams.allow_upscale, '1');
        const img = makeTestJpeg(400, 400);
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'x-cua-width': '400',
          'x-cua-height': '400',
          'x-cua-orig-width': '100',
          'x-cua-orig-height': '100',
          'x-cua-crop-x': '50',
          'x-cua-crop-y': '50',
          'x-cua-format': 'jpeg',
          'x-cua-upscaled': '1',
        });
        res.end(img);
        return true;
      }
      if (scenario === 'overlay_no_bridge_upscale') {
        assert.equal('allow_upscale' in rec.searchParams, false);
        const img = makeTestJpeg(400, 300);
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'x-cua-width': '400',
          'x-cua-height': '300',
          'x-cua-orig-width': '400',
          'x-cua-orig-height': '300',
          'x-cua-crop-x': '300',
          'x-cua-crop-y': '150',
          'x-cua-format': 'jpeg',
          'x-cua-upscaled': '0',
        });
        res.end(img);
        return true;
      }
      if (scenario === 'legacy_ignores_allow_upscale') {
        assert.equal(rec.searchParams.allow_upscale, '1');
        const img = makeTestJpeg(400, 300);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          width: 400,
          height: 300,
          orig_width: 400,
          orig_height: 300,
          crop_x: 300,
          crop_y: 150,
          format: 'jpeg',
          base64: img.toString('base64'),
        }));
        return true;
      }
      assert.equal('allow_upscale' in rec.searchParams, false);
      const img = makeTestJpeg(400, 300);
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'x-cua-width': '400',
        'x-cua-height': '300',
        'x-cua-orig-width': '400',
        'x-cua-orig-height': '300',
        'x-cua-crop-x': '300',
        'x-cua-crop-y': '150',
        'x-cua-format': 'jpeg',
        'x-cua-upscaled': '0',
      });
      res.end(img);
      return true;
    },
  });

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: bridge.url,
      winBridgeToken: token,
      tempDir,
      execFileImpl: async (bin, args) => {
        assert.equal(bin, 'ffmpeg');
        ffmpegCalls.push(args);
        writeFileSync(args[args.length - 1], makeTestJpeg(800, 600));
        return { stdout: '', stderr: '' };
      },
    });

    const roiOpts = {
      windowGeom: { id: '0x303', hwnd: '0x303', x: 200, y: 100, width: 1600, height: 900 },
      screenGeom: { width: 1920, height: 1080 },
      roi: { x: 100, y: 50, width: 400, height: 300 },
      maxWidth: 800,
    };

    const up = await driver.captureFrame(roiOpts);
    assert.equal(up.upscaleApplied, true);
    assert.equal(up.overlayApplied, false);
    assert.equal(up.imageWidth, 800);
    assert.equal(up.imageHeight, 600);
    assert.equal(ffmpegCalls.length, 0);
    assert.equal(up.captureTimings.ffmpegMs, 0);
    assert.equal(up.captureTimings.bridgeResizeMs, 2.5);
    const mapped = mapImageToScreen(400, 300, up);
    assert.equal(mapped.x, 500);
    assert.equal(mapped.y, 300);
    assert.equal(mapped.clamped, false);

    scenario = 'bridge_tall_height_capped';
    const tall = await driver.captureFrame({
      ...roiOpts,
      roi: { x: 0, y: 0, width: 400, height: 600 },
      maxWidth: 800,
      maxHeight: 800,
    });
    assert.equal(tall.upscaleApplied, true);
    assert.equal(tall.imageWidth, 533);
    assert.equal(tall.imageHeight, 800);
    assert.equal(ffmpegCalls.length, 0);

    scenario = 'bridge_4x_clamped';
    const clamped = await driver.captureFrame({
      ...roiOpts,
      roi: { x: 0, y: 0, width: 100, height: 100 },
      maxWidth: 800,
    });
    assert.equal(clamped.upscaleApplied, true);
    assert.equal(clamped.imageWidth, 400);
    assert.equal(clamped.imageHeight, 400);
    assert.equal(ffmpegCalls.length, 0);

    scenario = 'overlay_no_bridge_upscale';
    const withOverlay = await driver.captureFrame({ ...roiOpts, gridOverlay: true });
    assert.equal(withOverlay.upscaleApplied, true);
    assert.equal(withOverlay.overlayApplied, true);
    assert.equal(ffmpegCalls.length, 1);
    assert.ok(withOverlay.captureTimings.ffmpegMs >= 0);

    scenario = 'legacy_ignores_allow_upscale';
    const legacyFallback = await driver.captureFrame(roiOpts);
    assert.equal(legacyFallback.upscaleApplied, true);
    assert.equal(legacyFallback.captureTimings.transferMode, 'json_base64');
    assert.equal(ffmpegCalls.length, 2);

    scenario = 'upscale_disabled';
    const noUp = await driver.captureFrame({ ...roiOpts, upscale: false });
    assert.equal(noUp.upscaleApplied, false);
    assert.equal(ffmpegCalls.length, 2);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await bridge.close();
  }
});

test('win_http_driver W-1134 forwards windowTitle/method, parses backend/window headers, and reuses keep-alive', async () => {
  const token = makeFakeToken('w1134meta');
  const shot = makeTestJpeg(1280, 720);
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    sockets.add(req.socket);
    const parsed = new URL(req.url, 'http://127.0.0.1');
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(parsed.pathname, '/screenshot');
    assert.equal(parsed.searchParams.get('raw'), '1');
    if (parsed.searchParams.has('window_title')) {
      assert.equal(parsed.searchParams.get('window_title'), 'Cortico 桌宠');
      assert.equal(parsed.searchParams.get('method'), 'print_window');
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': String(shot.length),
        connection: 'keep-alive',
        'keep-alive': 'timeout=30, max=200',
        'x-cua-width': '1280',
        'x-cua-height': '720',
        'x-cua-orig-width': '1920',
        'x-cua-orig-height': '1077',
        'x-cua-crop-x': '0',
        'x-cua-crop-y': '0',
        'x-cua-format': 'jpeg',
        'x-cua-backend': 'print_window',
        'x-cua-hwnd': '0x24d0370',
        'x-cua-window-title': encodeURIComponent('Cortico 桌宠'),
        'x-cua-rect': '0,0,1920,1077',
        'x-cua-upscaled': '0',
        'x-cua-timing-ms': JSON.stringify({ grab_ms: 48.2, resize_ms: 12.1, encode_ms: 15.0, total_ms: 75.3 }),
      });
      res.end(shot);
      return;
    }
    res.writeHead(200, {
      'content-type': 'image/jpeg',
      'content-length': String(shot.length),
      connection: 'keep-alive',
      'keep-alive': 'timeout=30, max=200',
      'x-cua-width': '1280',
      'x-cua-height': '720',
      'x-cua-orig-width': '1920',
      'x-cua-orig-height': '1080',
      'x-cua-crop-x': '0',
      'x-cua-crop-y': '0',
      'x-cua-format': 'jpeg',
      'x-cua-backend': 'mss',
      'x-cua-upscaled': '0',
      'x-cua-timing-ms': JSON.stringify({ grab_ms: 41.0, resize_ms: 9.0, encode_ms: 14.0, total_ms: 64.0 }),
    });
    res.end(shot);
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const driver = createWinHttpDriver({ winBridgeUrl: url, winBridgeToken: token });
    const f1 = await driver.captureFrame({ maxWidth: 1280, maxHeight: 720, jpegQuality: 72 });
    assert.equal(f1.captureTimings.transferMode, 'raw_jpeg');
    assert.equal(f1.captureTimings.backend, 'mss');
    assert.equal(f1.captureTimings.bridgeGrabMs, 41.0);
    assert.equal('windowHwnd' in f1, false);

    // Allow undici to return socket 1 to the keep-alive pool on the next tick.
    await new Promise(resolve => setTimeout(resolve, 10));

    const f2 = await driver.captureFrame({
      windowTitle: 'Cortico 桌宠',
      method: 'print_window',
      maxWidth: 1280,
      maxHeight: 720,
      jpegQuality: 72,
    });
    assert.equal(f2.captureTimings.transferMode, 'raw_jpeg');
    assert.equal(f2.captureTimings.backend, 'print_window');
    assert.equal(f2.windowHwnd, '0x24d0370');
    assert.equal(f2.windowTitle, 'Cortico 桌宠');
    assert.deepEqual(f2.windowRect, [0, 0, 1920, 1077]);
    await new Promise(resolve => setTimeout(resolve, 10));
    const f3 = await driver.captureFrame({ maxWidth: 1280, maxHeight: 720, jpegQuality: 72 });
    assert.equal(f3.captureTimings.backend, 'mss');
    assert.equal(sockets.size, 1);

    await assert.rejects(
      () => driver.captureFrame({ method: 'dxcam' }),
      /INVALID_CAPTURE_METHOD/,
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
