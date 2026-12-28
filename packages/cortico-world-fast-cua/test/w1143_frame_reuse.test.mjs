import assert from 'node:assert/strict';
import test from 'node:test';
import { FastCuaWorld } from '../index.mjs';
import { runCerebellumLoop } from '../src/cerebellum.mjs';
import { DEFAULT_FRAME_REUSE_TTL_MS, defaults, resolveSettings } from '../src/config.mjs';
import { canReuseOcrFrame, normalizeFrameReuseTtlMs, normalizeHwndHex, normalizeRoiBounds } from '../src/fast_target.mjs';
import { PPOCR_BACKEND_NAME } from '../src/ocr_locate.mjs';
import { createWin3TierRouter } from '../src/win_3tier_router.mjs';
import { createWinHttpDriver } from '../src/win_http_driver.mjs';
import { createX11Driver } from '../src/x11_driver.mjs';

function makeTestJpeg(width = 1920, height = 1110) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

const BUNNY_WINDOW = {
  hwnd: '0x360546',
  title: 'Bunny eShop',
  x: 0,
  y: 0,
  width: 1936,
  height: 1119,
};

function makeMissPpocrClient(onRecognize) {
  return {
    async recognize(req) {
      if (typeof onRecognize === 'function') await onRecognize(req);
      return {
        ok: true,
        backend: PPOCR_BACKEND_NAME,
        providers: ['CPUExecutionProvider'],
        crop_x: 0,
        crop_y: 0,
        lines: [{ text: '无关文字', bbox: [10, 10, 40, 20], confidence: 0.9 }],
        timing_ms: { total_ms: 42.0 },
      };
    },
    async dispose() {},
  };
}

function createWorldFixture({
  cfg = {},
  windowGeom = BUNNY_WINDOW,
  screenshotMeta = {},
  ocrStatus = 501,
  replies = ['«done!"w1143_ok"»'],
  ppocrClient = makeMissPpocrClient(),
} = {}) {
  const bridgeCalls = [];
  const vlmCalls = [];
  const jpeg = makeTestJpeg(screenshotMeta.width ?? 1920, screenshotMeta.height ?? 1110);
  const world = new FastCuaWorld({
    cfg: {
      driver: 'win_http',
      windowTitle: windowGeom.title,
      winBridgeUrl: 'http://win.test',
      winBridgeToken: 'tok-win-w1143',
      uiaBridgeUrl: 'http://uia.test',
      uiaBridgeToken: 'tok-uia-w1143',
      ocrBackend: 'ppocr_cpu',
      maxFrameWidth: 1920,
      baseUrl: 'http://vision.test/v1',
      apiKeyEnv: 'W1143_UNUSED_TEST_KEY',
      ...cfg,
    },
    ppocrClient,
    secret: () => 'test-vision-key-w1143',
    async winBridgeFetchImpl(url, opts) {
      const { pathname, searchParams } = new URL(url);
      bridgeCalls.push({ pathname, searchParams: Object.fromEntries(searchParams.entries()), method: opts.method });
      if (pathname === '/health') {
        return Response.json({ ok: true, screen: { width: 1920, height: 1080 } });
      }
      if (pathname === '/windows') {
        return Response.json({ ok: true, windows: [windowGeom] });
      }
      if (pathname === '/ocr') {
        if (ocrStatus === 501) {
          return Response.json({ ok: false, error_code: 'ocr_unavailable', error: 'no winrt' }, { status: 501 });
        }
        return Response.json({ ok: true, lines: [] });
      }
      if (pathname === '/uia/find') {
        return Response.json({ ok: true, matches: [] });
      }
      if (pathname === '/screenshot') {
        const headers = {
          'content-type': 'image/jpeg',
          'x-cua-format': 'jpeg',
          'x-cua-width': String(screenshotMeta.width ?? 1920),
          'x-cua-height': String(screenshotMeta.height ?? 1110),
          'x-cua-orig-width': String(screenshotMeta.origWidth ?? windowGeom.width),
          'x-cua-orig-height': String(screenshotMeta.origHeight ?? windowGeom.height),
          'x-cua-crop-x': String(screenshotMeta.cropX ?? 0),
          'x-cua-crop-y': String(screenshotMeta.cropY ?? 0),
        };
        if (screenshotMeta.hwnd !== null) {
          headers['x-cua-hwnd'] = screenshotMeta.hwnd ?? windowGeom.hwnd;
        }
        if (screenshotMeta.windowTitle !== null) {
          headers['x-cua-window-title'] = encodeURIComponent(screenshotMeta.windowTitle ?? windowGeom.title);
        }
        return new Response(jpeg, { status: 200, headers });
      }
      if (pathname === '/action') {
        return Response.json({ ok: true, method: 'sendinput_mouse' });
      }
      throw new Error(`Unexpected bridge call: ${pathname}`);
    },
    async fetchImpl(url, opts) {
      const content = replies[vlmCalls.length] ?? '«done!"fallback"»';
      vlmCalls.push({ url, body: JSON.parse(opts.body) });
      return Response.json({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    },
  });

  const actTool = world.tools().find(t => t.name === 'cua_act');
  return {
    world,
    bridgeCalls,
    vlmCalls,
    screenshotCalls: () => bridgeCalls.filter(c => c.pathname === '/screenshot').length,
    async invoke(args) {
      const raw = await actTool.handler({ goal: 'Click missing target', ...args });
      return JSON.parse(raw.text ?? raw);
    },
  };
}

test('config defaults and normalization handle frameReuseTtlMs with explicit 0 disable', () => {
  assert.equal(DEFAULT_FRAME_REUSE_TTL_MS, 2500);
  assert.equal(defaults().frameReuseTtlMs, 2500);
  assert.equal(resolveSettings({}).frameReuseTtlMs, 2500);
  assert.equal(resolveSettings({ cfg: { frameReuseTtlMs: 0 } }).frameReuseTtlMs, 0);
  assert.equal(resolveSettings({ cfg: { frameReuseTtlMs: -100 } }).frameReuseTtlMs, 0);
  assert.equal(resolveSettings({ cfg: { frameReuseTtlMs: 999999 } }).frameReuseTtlMs, 60000);
  assert.equal(resolveSettings({ cfg: { frameReuseTtlMs: 'invalid' } }).frameReuseTtlMs, 2500);
  assert.equal(normalizeFrameReuseTtlMs(undefined, 2500), 2500);
  assert.equal(normalizeFrameReuseTtlMs(0, 2500), 0);
  assert.equal(normalizeHwndHex('0x00360546'), '0x360546');
  assert.equal(normalizeHwndHex('0x0'), null);
  assert.deepEqual(normalizeRoiBounds('10, 20, 110, 220'), [10, 20, 110, 220]);
  assert.deepEqual(normalizeRoiBounds({ x: 10, y: 20, width: 100, height: 200 }), [10, 20, 110, 220]);
});

test('driver 9-key contract, non-enumerable hooks, and no-fastTarget compatibility remain intact', async () => {
  const x11Keys = Object.keys(createX11Driver({ display: ':21' })).sort();
  const winDriver = createWinHttpDriver({ winBridgeUrl: 'http://win.test', winBridgeToken: 'tok' });
  assert.deepEqual(Object.keys(winDriver).sort(), x11Keys);
  assert.equal(Object.keys(winDriver).length, 9);
  assert.equal(Object.getOwnPropertyDescriptor(winDriver, 'locateTarget').enumerable, false);
  assert.equal(Object.getOwnPropertyDescriptor(winDriver, 'disposeLocalOcr').enumerable, false);

  const f = createWorldFixture();
  const res = await f.invoke({});
  assert.equal(res.ok, true);
  assert.equal(f.screenshotCalls(), 1);
  for (const key of ['tier', 'center', 'bbox', 'timings_ms', 'fallback_reasons', 'vlmCalls']) {
    assert.equal(key in res, false);
  }
  await f.world.stop();
});

test('D3 ppocr_cpu miss reuses the same frame in Tier 3 step 1 (screenshotCalls === 1) without leaking base64', async () => {
  const f = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', maxFrameWidth: 1920 },
  });
  const res = await f.invoke({
    dryRun: true,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'vision');
  assert.equal(res.vlmCalls, 1);
  assert.equal(f.vlmCalls.length, 1);
  assert.equal(f.screenshotCalls(), 1);
  assert.equal(res.timings_ms.frame_reused_from_ocr, true);
  assert.ok(res.fallback_reasons.includes('uia_skipped_window_kind'));
  assert.ok(res.fallback_reasons.includes('ppocr_miss'));
  assert.ok(res.fallback_reasons.includes('frame_reused_from_ocr'));
  assert.equal(res.steps[0].captureMs, 0);
  assert.equal(res.steps[0].frameReusedFromOcr, true);
  assert.equal('reusableFrame' in res, false);
  assert.doesNotMatch(JSON.stringify(res), /base64|reusableFrame/);
  await f.world.stop();
});

test('auto WinRT 501 fallback to ppocr_cpu miss also reuses frame on Tier 3 step 1', async () => {
  const f = createWorldFixture({
    cfg: { ocrBackend: 'auto', maxFrameWidth: 1920 },
    ocrStatus: 501,
  });
  const res = await f.invoke({
    dryRun: true,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'vision');
  assert.equal(f.screenshotCalls(), 1);
  assert.ok(res.fallback_reasons.includes('ocr_501_ocr_unavailable'));
  assert.ok(res.fallback_reasons.includes('ocr_fallback_ppocrv6_cpu'));
  assert.ok(res.fallback_reasons.includes('ppocr_miss'));
  assert.ok(res.fallback_reasons.includes('frame_reused_from_ocr'));
  assert.equal(res.timings_ms.frame_reused_from_ocr, true);
  await f.world.stop();
});

test('expired TTL triggers a fresh Tier 3 screenshot (screenshotCalls === 2)', async () => {
  const f = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', frameReuseTtlMs: 25, maxFrameWidth: 1920 },
    ppocrClient: makeMissPpocrClient(async () => {
      await new Promise(resolve => setTimeout(resolve, 45));
    }),
  });
  const res = await f.invoke({
    dryRun: true,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'vision');
  assert.equal(f.screenshotCalls(), 2);
  assert.equal(res.timings_ms.frame_reused_from_ocr, undefined);
  assert.equal(res.fallback_reasons.includes('frame_reused_from_ocr'), false);
  assert.equal(res.steps[0].frameReusedFromOcr, undefined);
  await f.world.stop();
});

test('frameReuseTtlMs: 0 disables reuse via world config and via runCerebellumLoop override', async () => {
  const fCfg = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', frameReuseTtlMs: 0, maxFrameWidth: 1920 },
  });
  const rCfg = await fCfg.invoke({
    dryRun: true,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(rCfg.ok, true);
  assert.equal(fCfg.screenshotCalls(), 2);
  assert.equal(rCfg.timings_ms.frame_reused_from_ocr, undefined);
  assert.equal(rCfg.fallback_reasons.includes('frame_reused_from_ocr'), false);
  await fCfg.world.stop();

  const fOverride = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', frameReuseTtlMs: 2500, maxFrameWidth: 1920 },
  });
  const rOverride = await runCerebellumLoop({
    goal: 'override disable',
    windowTitle: BUNNY_WINDOW.title,
    driver: fOverride.world.driver,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
    frameReuseTtlMs: 0,
    maxFrameWidth: 1920,
    baseUrl: 'http://vision.test/v1',
    apiKey: 'test-vision-key-w1143',
    fetchImpl: async () => Response.json({ choices: [{ message: { content: '«done!"ok"»' } }] }),
    dryRun: true,
  });
  assert.equal(rOverride.ok, true);
  assert.equal(fOverride.screenshotCalls(), 2);
  assert.equal(rOverride.fallback_reasons.includes('frame_reused_from_ocr'), false);
  await fOverride.world.stop();
});

test('ROI match with upscale: false reuses frame, while ROI needing upscale, ROI mismatch, or uncropped bridge frame re-captures', async () => {
  const fHit = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', maxFrameWidth: 1920 },
    screenshotMeta: { width: 400, height: 300, origWidth: 400, origHeight: 300, cropX: 200, cropY: 100 },
  });
  const rHit = await fHit.invoke({
    dryRun: true,
    roi: [200, 100, 600, 400],
    upscale: false,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(rHit.ok, true);
  assert.equal(fHit.screenshotCalls(), 1);
  assert.equal(rHit.timings_ms.frame_reused_from_ocr, true);
  await fHit.world.stop();

  const fUpscale = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', maxFrameWidth: 1920 },
    screenshotMeta: { width: 400, height: 300, origWidth: 400, origHeight: 300, cropX: 200, cropY: 100 },
  });
  const rUpscale = await fUpscale.invoke({
    dryRun: true,
    roi: [200, 100, 600, 400],
    upscale: true,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(rUpscale.ok, true);
  assert.equal(fUpscale.screenshotCalls(), 2);
  assert.equal(rUpscale.fallback_reasons.includes('frame_reused_from_ocr'), false);
  await fUpscale.world.stop();

  let stubCapCalls = 0;
  const uncroppedRouter = createWin3TierRouter({
    ocrBackend: 'ppocr_cpu',
    ppocrClient: makeMissPpocrClient(),
    captureFrameFn: async () => {
      stubCapCalls += 1;
      return {
        ok: true,
        base64: makeTestJpeg(1920, 1080).toString('base64'),
        imageWidth: 1920,
        imageHeight: 1080,
        origWidth: 1920,
        origHeight: 1080,
        cropX: 0,
        cropY: 0,
        roiApplied: false,
      };
    },
  });
  const uncroppedRes = await uncroppedRouter.locate({ query: '不存在', fullScreen: true, roi: [200, 100, 600, 400] });
  assert.equal(stubCapCalls, 2);
  assert.equal(uncroppedRes.timings_ms.frame_reused_from_ocr, undefined);
  assert.equal(uncroppedRes.fallback_reasons.includes('frame_reused_from_ocr'), false);
  await uncroppedRouter.dispose();

  const baseFrame = {
    base64: 'YWJj',
    imageWidth: 400,
    imageHeight: 300,
    origWidth: 400,
    origHeight: 300,
    roiApplied: true,
    upscaleApplied: false,
  };
  const reusable = {
    frame: baseFrame,
    capturedAtMs: 1000,
    ttlMs: 2500,
    fullScreen: false,
    hwnd: '0x360546',
    windowTitle: 'Bunny eShop',
    roi: [200, 100, 600, 400],
  };
  assert.equal(
    canReuseOcrFrame(reusable, { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', roi: [200, 100, 600, 400], upscale: false, maxWidth: 1920 }, { nowMs: 1500 }),
    true,
  );
  assert.equal(
    canReuseOcrFrame(reusable, { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', roi: [200, 100, 650, 400], upscale: false, maxWidth: 1920 }, { nowMs: 1500 }),
    false,
  );
  assert.equal(
    canReuseOcrFrame(reusable, { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', roi: null, maxWidth: 1920 }, { nowMs: 1500 }),
    false,
  );
  assert.equal(
    canReuseOcrFrame(
      { ...reusable, roi: null, frame: { ...baseFrame, imageWidth: 1920, imageHeight: 1110, origWidth: 1936, origHeight: 1119 } },
      { windowGeom: { ...BUNNY_WINDOW, hwnd: '0x999999' }, windowTitle: 'Bunny eShop', maxWidth: 1920 },
      { nowMs: 1500 },
    ),
    false,
  );
  assert.equal(
    canReuseOcrFrame(
      { ...reusable, roi: null, hwnd: null, frame: { ...baseFrame, imageWidth: 1920, imageHeight: 1110, origWidth: 1936, origHeight: 1119 } },
      { windowGeom: { ...BUNNY_WINDOW, hwnd: null }, windowTitle: 'Other App', maxWidth: 1920 },
      { nowMs: 1500 },
    ),
    false,
  );
  assert.equal(
    canReuseOcrFrame(
      { ...reusable, roi: null, fullScreen: true, hwnd: null, windowTitle: null, frame: { ...baseFrame, imageWidth: 1920, imageHeight: 1080, origWidth: 1920, origHeight: 1080 } },
      { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', maxWidth: 1920 },
      { nowMs: 1500 },
    ),
    false,
  );
  assert.equal(
    canReuseOcrFrame(
      { ...reusable, roi: null, frame: { ...baseFrame, imageWidth: 1920, imageHeight: 1110, origWidth: 1936, origHeight: 1119 } },
      { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', maxWidth: 1024 },
      { nowMs: 1500 },
    ),
    false,
  );
  assert.equal(
    canReuseOcrFrame(
      { ...reusable, roi: null, frame: { ...baseFrame, imageWidth: 1920, imageHeight: 1110, origWidth: 1936, origHeight: 1119, overlayApplied: false } },
      { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', maxWidth: 1920, gridOverlay: true },
      { nowMs: 1500 },
    ),
    false,
  );
  assert.equal(
    canReuseOcrFrame(
      { ...reusable, roi: null, frame: { ...baseFrame, imageWidth: 1920, imageHeight: 1110, origWidth: 1280, origHeight: 720 } },
      { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', maxWidth: 1920 },
      { nowMs: 1500 },
    ),
    false,
  );
  assert.equal(
    canReuseOcrFrame(reusable, { windowGeom: BUNNY_WINDOW, windowTitle: 'Bunny eShop', roi: [200, 100, 600, 400], upscale: false, maxWidth: 1920 }, { nowMs: 900 }),
    false,
  );
});

test('window mismatch on live bridge hwnd header triggers a fresh screenshot', async () => {
  const f = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', maxFrameWidth: 1920 },
    screenshotMeta: { hwnd: '0xabcdef' },
  });
  const res = await f.invoke({
    dryRun: true,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(res.ok, true);
  assert.equal(f.screenshotCalls(), 2);
  assert.equal(res.fallback_reasons.includes('frame_reused_from_ocr'), false);
  await f.world.stop();
});

test('Tier 3 step 2 always captures a fresh frame after step 1 reuses the OCR frame', async () => {
  const f = createWorldFixture({
    cfg: { ocrBackend: 'ppocr_cpu', maxFrameWidth: 1920 },
    replies: ['«click!100,80»', '«done!"second_step_done"»'],
  });
  const res = await f.invoke({
    dryRun: true,
    maxSteps: 2,
    fastTarget: { text: '不存在的按钮', windowKind: 'unity' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'vision');
  assert.equal(res.stepCount, 2);
  assert.equal(res.vlmCalls, 2);
  assert.equal(f.screenshotCalls(), 2);
  assert.equal(res.steps[0].frameReusedFromOcr, true);
  assert.equal(res.steps[0].captureMs, 0);
  assert.equal(res.steps[1].frameReusedFromOcr, undefined);
  assert.equal(res.timings_ms.frame_reused_from_ocr, true);
  assert.ok(res.fallback_reasons.includes('frame_reused_from_ocr'));
  await f.world.stop();
});

test('standalone createWin3TierRouter with fallbackToVision: true reuses fresh frame and re-captures when expired', async () => {
  let nowMs = 10000;
  let captureCount = 0;
  const jpeg = makeTestJpeg(1920, 1080);
  const router = createWin3TierRouter({
    ocrBackend: 'ppocr_cpu',
    frameReuseTtlMs: 2500,
    nowFn: () => nowMs,
    ppocrClient: makeMissPpocrClient(async () => {
      nowMs += 1300;
    }),
    captureFrameFn: async () => {
      captureCount += 1;
      return {
        ok: true,
        base64: jpeg.toString('base64'),
        imageWidth: 1920,
        imageHeight: 1080,
        origWidth: 1920,
        origHeight: 1080,
        cropX: 0,
        cropY: 0,
      };
    },
  });

  const hitReuse = await router.locate({ query: '找不到', fullScreen: true });
  assert.equal(hitReuse.ok, true);
  assert.equal(hitReuse.tier, 'vision');
  assert.equal(captureCount, 1);
  assert.equal(hitReuse.timings_ms.vision_ms, 0);
  assert.equal(hitReuse.timings_ms.frame_reused_from_ocr, true);
  assert.ok(hitReuse.fallback_reasons.includes('frame_reused_from_ocr'));

  let slowNowMs = 20000;
  let slowCaptureCount = 0;
  const slowRouter = createWin3TierRouter({
    ocrBackend: 'ppocr_cpu',
    frameReuseTtlMs: 2500,
    nowFn: () => slowNowMs,
    ppocrClient: makeMissPpocrClient(async () => {
      slowNowMs += 2600;
    }),
    captureFrameFn: async () => {
      slowCaptureCount += 1;
      return {
        ok: true,
        base64: jpeg.toString('base64'),
        imageWidth: 1920,
        imageHeight: 1080,
        origWidth: 1920,
        origHeight: 1080,
        cropX: 0,
        cropY: 0,
      };
    },
  });

  const expired = await slowRouter.locate({ query: '找不到', fullScreen: true });
  assert.equal(expired.ok, true);
  assert.equal(expired.tier, 'vision');
  assert.equal(slowCaptureCount, 2);
  assert.equal(expired.timings_ms.frame_reused_from_ocr, undefined);
  assert.equal(expired.fallback_reasons.includes('frame_reused_from_ocr'), false);

  // Verify non-enumerable handoff when fallbackToVision: false
  const handoff = await router.locate({ query: '找不到', fullScreen: true, fallbackToVision: false });
  assert.equal(Object.prototype.propertyIsEnumerable.call(handoff, 'reusableFrame'), false);
  assert.ok(handoff.reusableFrame);
  assert.doesNotMatch(JSON.stringify(handoff), /reusableFrame|base64/);

  await router.dispose();
  await slowRouter.dispose();
});
