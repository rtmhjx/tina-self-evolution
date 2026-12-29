import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  DEFAULT_OCR_LANG,
  createWin3TierRouter,
  matchOcrLine,
  normalizeOcrText,
  redactUrlFragments,
} from '../src/win_3tier_router.mjs';
import { createWinHttpDriver } from '../src/win_http_driver.mjs';
import { createX11Driver } from '../src/x11_driver.mjs';

function makeTestJpeg(width = 640, height = 360) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

function makeToken(label) {
  return ['tok', label, 'w1136-offline-0123456789'].join('-');
}

async function startLoopbackMock({ token, handler }) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = null;
      }
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const rec = {
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      auth: req.headers.authorization || '',
      body,
    };
    requests.push(rec);

    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error_code: 'unauthorized', error: 'bad token' }));
      return;
    }

    const handled = await handler(rec, res);
    if (handled === false) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error_code: 'not_found', error: 'not_found' }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function sendJson(res, status, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
  });
  res.end(buf);
  return true;
}

test('normalizeOcrText, matchOcrLine, and redactUrlFragments handle Chinese WinRT quirks and secrets', () => {
  assert.equal(normalizeOcrText('平 台 考 核'), '平台考核');
  assert.equal(
    normalizeOcrText('平 台 考 核 ： 努 力 让 店 铺 资 金 超 过 100 ， 000 吧 ！'),
    '平台考核:努力让店铺资金超过100,000吧!',
  );

  const lines = [
    { text: '平 台 考 核', bbox: [466, 244, 120, 26] },
    { text: '最 大 化', bbox: [1800, 71, 28, 28] },
    { text: 'Y 宝 贝 列 表', bbox: [1023, 178, 178, 27] },
  ];

  // Exact match ignoring spaces
  const exactHit = matchOcrLine(lines, '平台考核');
  assert.ok(exactHit);
  assert.equal(exactHit.match_type, 'exact');
  assert.equal(exactHit.score, 1);
  assert.deepEqual(exactHit.bbox, [466, 244, 120, 26]);
  assert.deepEqual(exactHit.center, [526, 257]);

  // Substring match with crop_x/crop_y offset
  const subHit = matchOcrLine(lines, '宝贝列表', { cropX: 100, cropY: 50 });
  assert.ok(subHit);
  assert.equal(subHit.match_type, 'substring');
  assert.deepEqual(subHit.bbox, [1123, 228, 178, 27]);
  assert.deepEqual(subHit.local_bbox, [1023, 178, 178, 27]);
  assert.deepEqual(subHit.center, [1212, 241]);

  // Fuzzy match on 1-char OCR typo (4 chars -> 0.75)
  const fuzzyHit = matchOcrLine([{ text: '平 台 考 孩', bbox: [10, 20, 80, 20] }], '平台考核');
  assert.ok(fuzzyHit);
  assert.equal(fuzzyHit.match_type, 'fuzzy');
  assert.equal(fuzzyHit.score, 0.75);

  // Guard against false positive between 最小化 and 最大化 (score 0.667 < 0.75)
  assert.equal(matchOcrLine(lines, '最小化'), null);

  // URL fragment redaction helper
  assert.equal(
    redactUrlFragments('http://127.0.0.1:7797/pet#key=abc123&token=t99&secret=s42&tab=home'),
    'http://127.0.0.1:7797/pet#key=<REDACTED>&token=<REDACTED>&secret=<REDACTED>&tab=home',
  );
  assert.equal(
    redactUrlFragments('http://127.0.0.1:7797/pet#key=<REDACTED>'),
    'http://127.0.0.1:7797/pet#key=<REDACTED>',
  );
});

test('createWinHttpDriver keeps exact X11 enumerable keys and exposes non-enumerable locateTarget hook', () => {
  const x11Keys = Object.keys(createX11Driver({ display: ':21' })).sort();
  const winDriver = createWinHttpDriver({ winBridgeUrl: 'http://127.0.0.1:18795' });
  const winKeys = Object.keys(winDriver).sort();
  assert.deepEqual(winKeys, x11Keys);
  assert.equal(typeof winDriver.locateTarget, 'function');
  assert.equal(Object.prototype.propertyIsEnumerable.call(winDriver, 'locateTarget'), false);
});

test('Tier 1 UIA hit returns clickable node center with zero OCR and zero screenshot calls', async () => {
  const uiaToken = makeToken('uia');
  const winToken = makeToken('win');

  const uiaMock = await startLoopbackMock({
    token: uiaToken,
    handler: (rec, res) => {
      if (rec.method === 'POST' && rec.pathname === '/uia/find') {
        assert.equal(rec.body.window_title, '哔哩哔哩直播姬');
        assert.equal(rec.body.query, '最小化');
        return sendJson(res, 200, {
          ok: true,
          target: { hwnd: 396072, hwnd_hex: '0x60b28', title: '哔哩哔哩直播姬' },
          truncated: false,
          match_count: 1,
          matches: [
            {
              ref_id: '42.396072.4.0.0.106',
              name: '最小化',
              control_type: 'Button',
              automation_id: 'view_4',
              enabled: true,
              clickable: true,
              rect: { x: 1764, y: 71, w: 28, h: 28 },
              center: [1778, 85],
            },
          ],
        });
      }
      return false;
    },
  });

  const winMock = await startLoopbackMock({
    token: winToken,
    handler: () => false,
  });

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: winMock.url,
      winBridgeToken: winToken,
      uiaBridgeUrl: uiaMock.url,
      uiaBridgeToken: uiaToken,
    });
    const res = await driver.locateTarget({
      windowTitle: '哔哩哔哩直播姬',
      query: '最小化',
      controlType: 'Button',
    });

    assert.equal(res.ok, true);
    assert.equal(res.tier, 'uia');
    assert.deepEqual(res.center, [1778, 85]);
    assert.deepEqual(res.rect, { x: 1764, y: 71, w: 28, h: 28 });
    assert.equal(res.node.automation_id, 'view_4');
    assert.deepEqual(res.fallback_reasons, []);
    assert.equal(typeof res.timings_ms.uia_ms, 'number');
    assert.equal(res.timings_ms.ocr_ms, null);
    assert.equal(res.timings_ms.vision_ms, null);
    assert.equal(uiaMock.requests.length, 1);
    assert.equal(winMock.requests.length, 0);
  } finally {
    await uiaMock.close();
    await winMock.close();
  }
});

test('Tier 1 falls back to Tier 2 WinRT OCR on 423 foreground_lock, 404, timeout, truncated miss, and unconfigured UIA', async () => {
  const uiaToken = makeToken('uia-fb');
  const winToken = makeToken('win-fb');
  let uiaMode = '423';

  const uiaMock = await startLoopbackMock({
    token: uiaToken,
    handler: async (rec, res) => {
      if (rec.method !== 'POST' || rec.pathname !== '/uia/find') return false;
      if (uiaMode === '423') {
        return sendJson(res, 423, {
          ok: false,
          error_code: 'foreground_lock',
          error: '[foreground_lock_failed] blocked',
          fallback_hint: 'use_18795_sendinput',
        });
      }
      if (uiaMode === '404') {
        return sendJson(res, 404, {
          ok: false,
          error_code: 'window_not_found',
          error: 'window missing',
        });
      }
      if (uiaMode === 'timeout') {
        await new Promise(resolve => setTimeout(resolve, 400));
        return sendJson(res, 200, { ok: true, matches: [] });
      }
      if (uiaMode === 'truncated') {
        return sendJson(res, 200, {
          ok: true,
          truncated: true,
          partial: true,
          match_count: 0,
          matches: [],
        });
      }
      return false;
    },
  });

  const winMock = await startLoopbackMock({
    token: winToken,
    handler: (rec, res) => {
      if (rec.method === 'POST' && rec.pathname === '/ocr') {
        assert.equal(rec.body.lang, DEFAULT_OCR_LANG);
        assert.equal(rec.body.window_title, 'Bunny eShop');
        return sendJson(res, 200, {
          ok: true,
          lang: 'zh-Hans-CN',
          backend: 'print_window',
          width: 1936,
          height: 1119,
          crop_x: 0,
          crop_y: 0,
          lines: [
            { text: '平 台 考 核', bbox: [466, 244, 120, 26] },
            { text: '平 台 考 核 ： 努 力 让 店 铺 资 金 超 过 100 ， 000 吧 ！', bbox: [466, 280, 471, 26] },
            { text: '菜 单', bbox: [1754, 976, 47, 19] },
          ],
          timing_ms: { grab_ms: 60.5, ocr_ms: 169.9, total_ms: 244.8 },
        });
      }
      return false;
    },
  });

  try {
    const router = createWin3TierRouter({
      uiaBridgeUrl: uiaMock.url,
      uiaBridgeToken: uiaToken,
      winBridgeUrl: winMock.url,
      winBridgeToken: winToken,
      uiaTimeoutMs: 120,
    });

    const cases = [
      { mode: '423', expectReason: 'uia_423_foreground_lock', query: '平台考核' },
      { mode: '404', expectReason: 'uia_404_window_not_found', query: '平台考核' },
      { mode: 'timeout', expectReason: 'uia_timeout', query: '平台考核' },
      { mode: 'truncated', expectReason: 'uia_truncated_miss', query: '努力让店铺资金超过100,000' },
    ];

    for (const tc of cases) {
      uiaMode = tc.mode;
      const res = await router.locate({
        windowTitle: 'Bunny eShop',
        query: tc.query,
        ocrMethod: 'print_window',
      });
      assert.equal(res.ok, true);
      assert.equal(res.tier, 'ocr');
      assert.ok(res.fallback_reasons.includes(tc.expectReason), `expected ${tc.expectReason} in ${res.fallback_reasons}`);
      assert.equal(typeof res.timings_ms.uia_ms, 'number');
      assert.equal(typeof res.timings_ms.ocr_ms, 'number');
      assert.equal(res.timings_ms.vision_ms, null);
      if (tc.query === '平台考核') {
        assert.equal(res.match_type, 'exact');
        assert.deepEqual(res.bbox, [466, 244, 120, 26]);
        assert.deepEqual(res.center, [526, 257]);
      } else {
        assert.equal(res.match_type, 'substring');
        assert.deepEqual(res.bbox, [466, 280, 471, 26]);
      }
    }

    // No screenshot call was made on any Tier 2 hit.
    assert.equal(winMock.requests.filter(r => r.pathname === '/screenshot').length, 0);

    // Unconfigured uiaBridgeUrl drops directly to Tier 2.
    const ocrOnlyRouter = createWin3TierRouter({
      winBridgeUrl: winMock.url,
      winBridgeToken: winToken,
    });
    const resUnconf = await ocrOnlyRouter.locate({ windowTitle: 'Bunny eShop', query: '菜单' });
    assert.equal(resUnconf.tier, 'ocr');
    assert.deepEqual(resUnconf.fallback_reasons, ['uia_not_configured']);
    assert.deepEqual(resUnconf.center, [1777, 985]);
    assert.equal(resUnconf.timings_ms.uia_ms, null);
  } finally {
    await uiaMock.close();
    await winMock.close();
  }
});

test('Tier 1 + Tier 2 miss or OCR 501 gracefully falls back to Tier 3 vision capture with full diagnostics', async () => {
  const uiaToken = makeToken('uia-v');
  const winToken = makeToken('win-v');
  const jpeg = makeTestJpeg(640, 360);
  let ocrStatus = 200;

  const uiaMock = await startLoopbackMock({
    token: uiaToken,
    handler: (rec, res) => {
      if (rec.method === 'POST' && rec.pathname === '/uia/find') {
        return sendJson(res, 200, { ok: true, truncated: false, match_count: 0, matches: [] });
      }
      return false;
    },
  });

  const winMock = await startLoopbackMock({
    token: winToken,
    handler: (rec, res) => {
      if (rec.method === 'POST' && rec.pathname === '/ocr') {
        if (ocrStatus === 501) {
          return sendJson(res, 501, {
            ok: false,
            error_code: 'ocr_unavailable',
            error: 'winrt-Windows.Media.Ocr is not installed on this host',
          });
        }
        return sendJson(res, 200, {
          ok: true,
          lang: 'zh-Hans-CN',
          backend: 'mss',
          width: 640,
          height: 360,
          crop_x: 0,
          crop_y: 0,
          lines: [{ text: '无关文字', bbox: [10, 10, 80, 20] }],
        });
      }
      if (rec.method === 'GET' && rec.pathname === '/screenshot') {
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'content-length': String(jpeg.length),
          'x-cua-width': '640',
          'x-cua-height': '360',
          'x-cua-orig-width': '640',
          'x-cua-orig-height': '360',
          'x-cua-backend': 'mss',
          'x-cua-format': 'jpeg',
          'x-cua-timing-ms': JSON.stringify({ grab_ms: 42.1, resize_ms: 0, encode_ms: 6.4, total_ms: 48.5 }),
        });
        res.end(jpeg);
        return true;
      }
      return false;
    },
  });

  try {
    const driver = createWinHttpDriver({
      winBridgeUrl: winMock.url,
      winBridgeToken: winToken,
      uiaBridgeUrl: uiaMock.url,
      uiaBridgeToken: uiaToken,
    });

    // Case A: UIA miss + OCR miss -> Tier 3 vision
    ocrStatus = 200;
    const missRes = await driver.locateTarget({
      hwnd: '0x360546',
      query: '不存在按钮',
    });
    assert.equal(missRes.ok, true);
    assert.equal(missRes.tier, 'vision');
    assert.deepEqual(missRes.fallback_reasons, ['uia_miss', 'ocr_miss']);
    assert.ok(missRes.frame);
    assert.equal(missRes.frame.ok, true);
    assert.equal(missRes.frame.captureTimings.backend, 'mss');
    assert.equal(typeof missRes.timings_ms.uia_ms, 'number');
    assert.equal(typeof missRes.timings_ms.ocr_ms, 'number');
    assert.equal(typeof missRes.timings_ms.vision_ms, 'number');
    assert.equal(typeof missRes.timings_ms.total_ms, 'number');

    // Case B: UIA miss + OCR 501 unavailable -> Tier 3 vision
    ocrStatus = 501;
    const res501 = await driver.locateTarget({
      windowTitle: 'Bunny eShop',
      query: '平台考核',
      windowKind: 'unity',
    });
    assert.equal(res501.ok, true);
    assert.equal(res501.tier, 'vision');
    assert.deepEqual(res501.fallback_reasons, ['uia_skipped_non_standard_window', 'ocr_501_ocr_unavailable']);
    assert.ok(res501.frame);
    assert.equal(res501.timings_ms.uia_ms, null);
    assert.equal(typeof res501.timings_ms.ocr_ms, 'number');
    assert.equal(typeof res501.timings_ms.vision_ms, 'number');

    const shotReqs = winMock.requests.filter(r => r.pathname === '/screenshot');
    assert.equal(shotReqs.length, 2);
    assert.equal(shotReqs[0].searchParams.hwnd, '0x360546');
    assert.equal(shotReqs[1].searchParams.window_title, 'Bunny eShop');
  } finally {
    await uiaMock.close();
    await winMock.close();
  }
});

test('Sensitive #key= / #token= / #secret= fragments are preserved redacted and scrubbed as defense-in-depth', async () => {
  const uiaToken = makeToken('uia-sec');
  const winToken = makeToken('win-sec');
  let rawSecretMode = false;

  const uiaMock = await startLoopbackMock({
    token: uiaToken,
    handler: (rec, res) => {
      if (rec.method === 'POST' && rec.pathname === '/uia/find') {
        const value = rawSecretMode
          ? 'http://127.0.0.1:7797/pet#key=rawLeakKey999&token=rawTok888&secret=rawSec777&tab=pet'
          : 'http://127.0.0.1:7797/pet#key=<REDACTED>&token=<REDACTED>&tab=pet';
        return sendJson(res, 200, {
          ok: true,
          target: { hwnd: 38601584, hwnd_hex: '0x24d0370', title: 'Cortico 桌宠' },
          truncated: false,
          match_count: 1,
          matches: [
            {
              ref_id: '42.32442838.4.4.5.2',
              name: 'Cortico 桌宠',
              control_type: 'Document',
              automation_id: 'RootWebArea',
              value,
              enabled: true,
              clickable: true,
              rect: { x: 0, y: 0, w: 1920, h: 1077 },
              center: [960, 538],
            },
          ],
        });
      }
      return false;
    },
  });

  const winMock = await startLoopbackMock({ token: winToken, handler: () => false });

  try {
    const router = createWin3TierRouter({
      uiaBridgeUrl: uiaMock.url,
      uiaBridgeToken: uiaToken,
      winBridgeUrl: winMock.url,
      winBridgeToken: winToken,
    });

    // 1) Already redacted from upgraded adapter passes through intact
    rawSecretMode = false;
    const passRes = await router.locate({ windowTitle: 'Cortico 桌宠', controlType: 'Document' });
    assert.equal(passRes.tier, 'uia');
    assert.equal(passRes.node.value, 'http://127.0.0.1:7797/pet#key=<REDACTED>&token=<REDACTED>&tab=pet');

    // 2) Raw secrets from an unpatched adapter are scrubbed by the router itself
    rawSecretMode = true;
    const scrubRes = await router.locate({ windowTitle: 'Cortico 桌宠', controlType: 'Document' });
    assert.equal(scrubRes.tier, 'uia');
    assert.equal(
      scrubRes.node.value,
      'http://127.0.0.1:7797/pet#key=<REDACTED>&token=<REDACTED>&secret=<REDACTED>&tab=pet',
    );
    const dumped = JSON.stringify(scrubRes);
    for (const leaked of ['rawLeakKey999', 'rawTok888', 'rawSec777']) {
      assert.equal(dumped.includes(leaked), false);
    }
  } finally {
    await uiaMock.close();
    await winMock.close();
  }
});
