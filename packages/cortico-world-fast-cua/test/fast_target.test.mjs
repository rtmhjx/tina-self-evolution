import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import worldPlugin, { FastCuaWorld } from '../index.mjs';
import { runCerebellumLoop } from '../src/cerebellum.mjs';

const goal = 'Open Settings';
const label = '设置';
const match = { clickable: true, rect: { x: 412, y: 206, w: 64, h: 28 }, center: [445, 221] };
const line = { text: '设 置', bbox: [12, 6, 64, 28] };
const windowGeom = { hwnd: '0x303', title: 'Panel', x: 200, y: 100, width: 800, height: 600 };

// Use the world, Windows HTTP driver, router and Vision loop as shipped.
// Only the two bridge transports and the VLM transport are simulated.
function fixture({ matches = [], lines = [], replies = [], cfg = {}, actionStatus = 200 } = {}) {
  const calls = [];
  const vlm = [];
  let keyReads = 0;
  const world = new FastCuaWorld({
    cfg: {
      driver: 'win_http',
      windowTitle: 'Panel',
      winBridgeUrl: 'http://win.test',
      winBridgeToken: 'test-win-token',
      uiaBridgeUrl: 'http://uia.test/',
      uiaBridgeToken: 'test-uia-token',
      baseUrl: 'http://vision.test/v1',
      apiKeyEnv: 'W1138_UNUSED_TEST_KEY',
      ...cfg,
    },
    secret() {
      keyReads++;
      return replies.length ? 'test-vision-key' : '';
    },
    async winBridgeFetchImpl(url, opts) {
      const { host, pathname, searchParams } = new URL(url);
      const body = opts.body && JSON.parse(opts.body);
      calls.push({ host, path: pathname, body, searchParams, auth: opts.headers.authorization });
      switch (pathname) {
        case '/uia/find': return Response.json({ ok: true, matches });
        case '/ocr': return Response.json({ ok: true, lines, crop_x: 400, crop_y: 200 });
        case '/health': return Response.json({ ok: true, screen: { width: 1920, height: 1080 } });
        case '/windows': return Response.json({ ok: true, windows: [windowGeom] });
        case '/screenshot':
          return Response.json({
            ok: true, base64: 'Y2FwdHVyZQ==', format: 'jpeg', width: 400, height: 300,
            orig_width: 800, orig_height: 600, crop_x: 200, crop_y: 100,
          });
        case '/action':
          return actionStatus === 200
            ? Response.json({ ok: true, method: 'sendinput_mouse' })
            : Response.json({ ok: false, error: 'lost acknowledgement' }, { status: actionStatus });
        default: throw new Error(`Unexpected bridge request ${pathname}`);
      }
    },
    async fetchImpl(url, opts) {
      const content = replies[vlm.length];
      vlm.push({ url, body: JSON.parse(opts.body) });
      return Response.json({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    },
  });
  const act = world.tools().find(t => t.name === 'cua_act');
  return {
    world, calls, vlm,
    paths: () => calls.map(c => c.path),
    keyReads: () => keyReads,
    async invoke(args) {
      const raw = await act.handler({ goal, ...args });
      const result = JSON.parse(raw.text ?? raw);
      assert.equal(raw.failed === true, !result.ok);
      return result;
    },
  };
}

test('fastTarget is optional on cua_act alone and the published tool schemas match the runtime', () => {
  const desc = JSON.parse(readFileSync(new URL('../describe.json', import.meta.url), 'utf8'));
  assert.deepEqual(desc.tools, worldPlugin.describe.tools);
  for (const { name, parameters } of desc.tools) {
    assert.equal('fastTarget' in parameters.properties, name === 'cua_act');
    if (name !== 'cua_act') continue;
    assert.deepEqual(parameters.required, ['goal']);
    const schema = parameters.properties.fastTarget;
    assert.deepEqual(schema.required, ['text']);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.action.enum, ['click', 'double_click', 'right_click', 'move']);
    assert.equal(schema.properties.maxTier.default, 3);
  }
});

test('cua_act UIA hit performs exactly one action at the supplied screen center without a key or VLM', async () => {
  const f = fixture({ matches: [{ ...match, value: 'private-node-value' }] });
  const res = await f.invoke({ fastTarget: { text: label, controlType: 'Button' } });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'uia');
  assert.deepEqual(res.center, [445, 221]);
  assert.deepEqual(res.bbox, [412, 206, 64, 28]);
  assert.deepEqual(res.fallback_reasons, []);
  assert.equal(typeof res.timings_ms.uia_ms, 'number');
  assert.equal(res.timings_ms.ocr_ms, null);
  assert.equal(res.timings_ms.vision_ms, null);
  assert.ok(res.timings_ms.total_ms >= res.timings_ms.uia_ms);
  assert.equal(res.vlmCalls, 0);
  assert.equal(f.vlm.length, 0);
  assert.equal(f.keyReads(), 0);
  assert.equal(res.usage.totalTokens, 0);
  assert.equal(res.stepCount, 1);
  assert.equal(res.steps[0].executed, true);
  assert.equal(res.steps[0].vlmMs, 0);
  assert.equal(res.steps[0].captureMs, 0);
  assert.deepEqual(f.paths(), ['/uia/find', '/action']);
  assert.equal(f.calls[0].host, 'uia.test');
  assert.equal(f.calls[0].auth, 'Bearer test-uia-token');
  assert.deepEqual(f.calls[0].body, { window_title: 'Panel', query: label, control_type: 'Button' });
  assert.equal(f.calls[1].host, 'win.test');
  assert.equal(f.calls[1].auth, 'Bearer test-win-token');
  assert.deepEqual(f.calls[1].body, { type: 'click', x: 445, y: 221 });
  assert.deepEqual(res.steps[0].screenAction, f.calls[1].body);
  assert.doesNotMatch(JSON.stringify(res), /private-node-value|test-(win|uia)-token/);
  assert.equal(Object.keys(f.world.driver).length, 9);
  assert.equal(Object.getOwnPropertyDescriptor(f.world.driver, 'locateTarget').enumerable, false);
});

test('cua_act skips UIA on unity, game and canvas, then uses the absolute OCR center once', async () => {
  for (const windowKind of ['unity', 'GAME', ' canvas ']) {
    const f = fixture({ matches: [match], lines: [line] });
    const res = await f.invoke({
      fastTarget: { text: label, windowKind, action: 'double_click' },
      roi: [400, 200, 550, 280],
    });
    assert.equal(res.ok, true);
    assert.equal(res.tier, 'ocr');
    assert.deepEqual(res.center, [444, 220]);
    assert.deepEqual(res.bbox, [412, 206, 64, 28]);
    assert.deepEqual(res.fallback_reasons, ['uia_skipped_window_kind']);
    assert.equal(res.timings_ms.uia_ms, null);
    assert.equal(typeof res.timings_ms.ocr_ms, 'number');
    assert.equal(res.vlmCalls, 0);
    assert.equal(f.vlm.length, 0);
    assert.equal(f.keyReads(), 0);
    assert.deepEqual(f.paths(), ['/ocr', '/action']);
    assert.deepEqual(f.calls[0].body.roi, [400, 200, 550, 280]);
    assert.equal(f.calls[0].body.window_title, 'Panel');
    assert.deepEqual(f.calls[1].body, { type: 'double_click', x: 444, y: 220 });
  }
});

test('cua_act falls through a normal UIA miss to a right click via OCR with both timings', async () => {
  const f = fixture({ lines: [line] });
  const res = await f.invoke({ fastTarget: { text: label, action: 'right_click', maxTier: 2 } });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'ocr');
  assert.equal(res.vlmCalls, 0);
  assert.equal(f.vlm.length, 0);
  assert.deepEqual(res.fallback_reasons, ['uia_miss']);
  assert.equal(typeof res.timings_ms.uia_ms, 'number');
  assert.equal(typeof res.timings_ms.ocr_ms, 'number');
  assert.deepEqual(f.paths(), ['/uia/find', '/ocr', '/action']);
  assert.deepEqual(f.calls[2].body, { type: 'right_click', x: 444, y: 220 });
});

test('an unconfigured UIA endpoint or token goes directly to OCR without borrowing Windows credentials', async () => {
  for (const [cfg, reason] of [
    [{ uiaBridgeUrl: '' }, 'uia_not_configured'],
    [{ uiaBridgeToken: '' }, 'uia_token_missing'],
  ]) {
    const f = fixture({ cfg, lines: [line] });
    const res = await f.invoke({ fastTarget: { text: label } });
    assert.equal(res.ok, true);
    assert.equal(res.tier, 'ocr');
    assert.deepEqual(res.fallback_reasons, [reason]);
    assert.equal(res.vlmCalls, 0);
    assert.deepEqual(f.paths(), ['/ocr', '/action']);
    assert.equal(f.calls[0].host, 'win.test');
    assert.equal(f.calls[0].auth, 'Bearer test-win-token');
  }
});

test('desktop OCR omits window selectors and dryRun plans a move without sending /action', async () => {
  for (const args of [{ fullScreen: true }, { windowTitle: '*' }, { windowTitle: 'desktop' }]) {
    const f = fixture({ lines: [line] });
    const res = await f.invoke({
      windowTitle: args.windowTitle, dryRun: true,
      fastTarget: { text: label, action: 'move', fullScreen: args.fullScreen },
    });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.steps[0].executed, false);
    assert.deepEqual(res.steps[0].plannedArgs, [{ type: 'move', x: 444, y: 220 }]);
    assert.deepEqual(res.fallback_reasons, ['uia_skipped_fullscreen_target']);
    assert.deepEqual(f.paths(), ['/ocr']);
    assert.equal('window_title' in f.calls[0].body, false);
    assert.equal('hwnd' in f.calls[0].body, false);
    assert.equal(f.vlm.length, 0);
  }
});

test('UIA and OCR misses enter the ordinary Vision loop once with its full budget and diagnostics', async () => {
  const f = fixture({ replies: ['«click!100,80»', '«done!"opened"»'] });
  const res = await f.invoke({ fastTarget: { text: label }, maxSteps: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'vision');
  assert.equal(res.doneReason, 'opened');
  assert.deepEqual(res.fallback_reasons, ['uia_miss', 'ocr_miss']);
  assert.equal(typeof res.timings_ms.uia_ms, 'number');
  assert.equal(typeof res.timings_ms.ocr_ms, 'number');
  assert.equal(res.vlmCalls, 2);
  assert.equal(f.vlm.length, 2);
  assert.equal(res.stepCount, 2);
  assert.equal(res.usage.totalTokens, 24);
  assert.match(f.vlm[0].body.messages[1].content[0].text, /Goal: Open Settings/);
  assert.deepEqual(f.paths(), ['/uia/find', '/ocr', '/windows', '/screenshot', '/action', '/screenshot']);
  assert.deepEqual(f.calls[4].body, { type: 'click', x: 400, y: 260 });
});

test('a screen ROI filters UIA candidates and is preserved by OCR and Vision on a miss', async () => {
  const outside = { clickable: true, rect: { x: 210, y: 102, w: 64, h: 28 } };
  const args = { fastTarget: { text: label }, roi: '400,200,550,280', upscale: false };
  const second = fixture({ matches: [outside, match] });
  assert.deepEqual((await second.invoke(args)).center, match.center);
  assert.deepEqual(second.paths(), ['/uia/find', '/action']);

  const ocr = fixture({ matches: [outside], lines: [line] });
  const hit = await ocr.invoke(args);
  assert.equal(hit.tier, 'ocr');
  assert.deepEqual(hit.fallback_reasons, ['uia_invalid_center']);
  assert.deepEqual(ocr.paths(), ['/uia/find', '/ocr', '/action']);

  const vision = fixture({ matches: [outside], replies: ['«done!"reviewed"»'] });
  const miss = await vision.invoke(args);
  assert.equal(miss.tier, 'vision');
  assert.deepEqual(miss.fallback_reasons, ['uia_invalid_center', 'ocr_miss']);
  assert.deepEqual(vision.paths(), ['/uia/find', '/ocr', '/windows', '/screenshot']);
  assert.deepEqual(vision.calls[1].body.roi, [400, 200, 550, 280]);
  assert.equal(vision.calls[3].searchParams.get('crop'), args.roi);
  assert.equal(vision.calls[3].searchParams.get('hwnd'), windowGeom.hwnd);
  assert.match(vision.vlm[0].body.messages[1].content[0].text, /Zoomed ROI view/);
});

test('cua_act with no hint leaves the Vision result and request sequence unchanged', async () => {
  const f = fixture({ matches: [match], lines: [line], replies: ['«done!"legacy"»'] });
  const res = await f.invoke({});
  assert.equal(res.ok, true);
  assert.equal(res.doneReason, 'legacy');
  assert.deepEqual(f.paths(), ['/windows', '/screenshot']);
  assert.equal(f.vlm.length, 1);
  for (const key of ['tier', 'center', 'bbox', 'timings_ms', 'fallback_reasons', 'vlmCalls']) {
    assert.equal(key in res, false);
  }
});

test('a missing or throwing hook falls back to Vision without serializing driver exceptions', async () => {
  for (const [locateTarget, reason] of [
    [undefined, 'locate_target_unavailable'],
    [() => { throw new Error('private driver data'); }, 'locate_target_error'],
  ]) {
    const f = fixture({ replies: ['«done!"found"»'] });
    Object.defineProperty(f.world.driver, 'locateTarget', { value: locateTarget });
    const res = await f.invoke({ fastTarget: { text: label } });
    assert.equal(res.ok, true);
    assert.equal(res.tier, 'vision');
    assert.deepEqual(res.fallback_reasons, [reason]);
    assert.equal(res.vlmCalls, 1);
    assert.equal(f.vlm.length, 1);
    assert.deepEqual(f.paths(), ['/windows', '/screenshot']);
    assert.doesNotMatch(JSON.stringify(res), /private driver data/);
  }
});

test('Vision setup and HTTP errors retain the lookup timings and count only attempted VLM calls', async () => {
  const timings = { uia_ms: 4, ocr_ms: 12, vision_ms: null, total_ms: 17 };
  const reasons = ['uia_timeout', 'ocr_miss'];
  const params = {
    goal, fastTarget: { text: label }, windowTitle: '', apiKeyEnv: 'W1138_UNUSED_TEST_KEY',
    driver: {
      async locateTarget() { return { ok: true, tier: 'vision', timings_ms: timings, fallback_reasons: reasons }; },
      async captureFrame() { return { imageWidth: 100, imageHeight: 80, base64: 'AQ==' }; },
    },
    async fetchImpl() { return new Response('Unavailable', { status: 503 }); },
  };
  const noKey = await runCerebellumLoop(params);
  assert.equal(noKey.reason, 'missing_api_key');
  assert.equal(noKey.vlmCalls, 0);
  assert.deepEqual(noKey.fallback_reasons, reasons);
  assert.deepEqual(noKey.timings_ms, timings);
  const failed = await runCerebellumLoop({ ...params, apiKey: 'test-vision-key' });
  assert.equal(failed.reason, 'vlm_http_error');
  assert.equal(failed.vlmCalls, 1);
  assert.deepEqual(failed.fallback_reasons, reasons);
  assert.deepEqual(failed.timings_ms, timings);
});

test('maxTier caps actual requests on a miss and returns target_not_found without Vision', async () => {
  for (const maxTier of [1, 2]) {
    const f = fixture({ replies: ['«done!"unexpected"»'] });
    const res = await f.invoke({ fastTarget: { text: label, maxTier } });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'target_not_found');
    assert.equal(res.tier, null);
    assert.equal(res.vlmCalls, 0);
    assert.equal(f.keyReads(), 0);
    assert.deepEqual(f.paths(), maxTier === 1 ? ['/uia/find'] : ['/uia/find', '/ocr']);
    assert.equal(res.stepCount, 0);
    assert.equal(f.vlm.length, 0);
  }
});

test('invalid hints, missing goals and driver mismatch cannot cause a lookup, action or VLM call', async () => {
  const f = fixture({ matches: [match] });
  for (const fastTarget of [
    null, [], label, {}, { text: ' ' }, { text: 123 }, { text: label, windowKind: true },
    { text: label, action: 'drag' }, { text: label, maxTier: 0 }, { text: label, maxTier: 4 },
    { text: label, fullScreen: 'false' }, { text: label, hwnd: '0x42' },
  ]) {
    const res = await f.invoke({ fastTarget });
    assert.equal(res.reason, 'invalid_fast_target');
  }
  assert.equal((await f.invoke({ goal: ' ', fastTarget: { text: label } })).reason, 'invalid_goal');
  assert.equal((await f.invoke({ driver: 'x11', fastTarget: { text: label } })).reason, 'driver_mismatch');
  assert.deepEqual(f.calls, []);
  assert.equal(f.vlm.length, 0);
});

test('unsafe or out-of-ROI centers never reach executeAction', async () => {
  for (const center of [null, [4], [-1, 20], [NaN, 1], [1, Infinity], [20000, 1], [50, 90]]) {
    const f = fixture();
    Object.defineProperty(f.world.driver, 'locateTarget', {
      value: async () => ({ ok: true, tier: 'uia', center }),
    });
    const res = await f.invoke({ roi: [0, 0, 50, 100], fastTarget: { text: label, maxTier: 2 } });
    assert.equal(res.reason, 'target_not_found');
    assert.deepEqual(res.fallback_reasons, ['invalid_target_center']);
    assert.equal(res.vlmCalls, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('a dispatch failure after a hit never retries a possible click via Vision', async () => {
  const f = fixture({ matches: [match], actionStatus: 500, replies: ['«click!100,80»'] });
  const res = await f.invoke({ fastTarget: { text: label } });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'action_failed');
  assert.match(res.error, /lost acknowledgement/);
  assert.equal(res.steps[0].executed, false);
  assert.equal(res.tier, 'uia');
  assert.equal(res.vlmCalls, 0);
  assert.equal(f.vlm.length, 0);
  assert.deepEqual(f.paths(), ['/uia/find', '/action']);
});

test('world.stop aborts the in-flight lookup before OCR, dispatch or Vision', async () => {
  const f = fixture({ replies: ['«done!"unexpected"»'] });
  const pending = f.world.handleAct({ goal, fastTarget: { text: label } });
  await f.world.stop();
  const res = await pending;
  assert.equal(res.reason, 'aborted');
  assert.equal(res.vlmCalls, 0);
  assert.deepEqual(f.paths(), ['/uia/find']);
  assert.equal(f.vlm.length, 0);
});

test('one UIA match preserves the distinction between preview, dispatch and a lost bridge reply', async () => {
  for (const [dryRun, actionStatus, phase, dispatched] of [
    [true, 200, 'planned', false], [false, 200, 'accepted', true], [false, 503, 'unknown', null],
  ]) {
    const f = fixture({ matches: [match], actionStatus, cfg: { dryRunDefault: dryRun } });
    const res = await f.invoke({ fastTarget: { text: label } });
    assert.equal(res.phase, phase);
    assert.equal(res.dispatched, dispatched);
    assert.equal(res.effect, 'unknown');
    assert.equal(f.paths().filter(s => s === '/action').length, dryRun ? 0 : 1);
    assert.equal(f.vlm.length, 0);
  }
});
