import assert from 'node:assert/strict';
import test from 'node:test';
import { FastCuaWorld } from '../index.mjs';
import { createX11Driver } from '../src/x11_driver.mjs';

function fixture(replies, overrides = {}) {
  const cfg = { enabled: true, display: ':98', dryRunDefault: true, maxSteps: 0,
    model: 'fixture', baseUrl: 'https://model.test', ...overrides.cfg };
  const inputs = [], prompts = [];
  const driver = {
    probeCapabilities: async () => ({ ok: true, missing: [], tools: {} }),
    findWindowGeometry: async () => ({ id: 'fixture', title: 'Sample', x: 0, y: 0, width: 800, height: 600 }),
    captureFrame: async () => ({ base64: 'AQ==', sha256: 'static', imageWidth: 800, imageHeight: 600, cropWidth: 800, cropHeight: 600 }),
    async executeAction(action, { dryRun }) {
      if (!dryRun) inputs.push(action);
      return { ok: true, executed: !dryRun };
    },
    ...overrides.driver,
  };
  const world = new FastCuaWorld({ cfg, driver, apiKey: 'fixture', fetchImpl: async (_, { body }) => {
    prompts.push(JSON.parse(body).messages);
    const content = replies.shift();
    if (!content) throw new Error('unexpected model request');
    overrides.onReply?.();
    return Response.json({ choices: [{ message: { content } }] });
  } });
  const tools = () => Object.fromEntries(world.tools().map(t => [t.name, t]));
  const call = async (name, args, ctx) => {
    const raw = await tools()[name].handler(args, ctx);
    return JSON.parse(raw.text ?? raw);
  };
  const act = (args, signal) => call('cua_act', { goal: 'mark point', ...args }, { signal });
  return { world, cfg, driver, inputs, prompts, tools, call, act };
}

test('both actions use the same effective mode, schema, prompt and status after live changes', async () => {
  const f = fixture(Array.from({ length: 3 }, () => ['«click!4,6»', '«done!"sent"»']).flat());
  for (const dryRun of [true, false]) {
    f.cfg.dryRunDefault = dryRun;
    const status = await f.call('cua_status', {});
    assert.equal(status.dryRunDefault, dryRun);
    assert.equal(status.phase, 'completed');
    assert.equal(status.kind, 'observation');
    assert.ok(f.world.environmentPrompt().includes(`dryRun=${dryRun}`));
    for (const name of ['cua_act', 'cua_qq_send_sticker']) {
      assert.equal(f.tools()[name].parameters.properties.dryRun.default, dryRun);
    }
    const result = await f.act();
    assert.equal(result.phase, dryRun ? 'planned' : 'accepted');
    assert.equal(result.outcome, 'pending');
    assert.equal(result.effect, 'unknown');
    assert.equal(result.dispatched, !dryRun);
  }
  const sticker = await f.call('cua_qq_send_sticker', { stickerHint: 'happy', dryRun: true });
  assert.equal(sticker.phase, 'planned');
  assert.equal(sticker.dispatched, false);
  assert.equal(f.inputs.length, 1);
  assert.equal((await f.act({ dryRun: null })).outcome, 'rejected');
  f.cfg.display = ':99';
  assert.equal((await f.act()).outcome, 'unavailable');
  assert.equal(f.inputs.length, 1);
});

test('repeated clicks, alternating actions and long paths reach the actuator unchanged without a step budget', async () => {
  const path = Array.from({ length: 75 }, (_, i) => `${i},10`).join(',');
  const clicks = ['«click!1,1»', '«click!1,1»', '«click!1,1»', ...Array(8).fill(['«click!2,2»', '«click!64,64»']).flat()];
  const f = fixture([...clicks, `«path!${path}»`, '«done!"finished"»']);
  const res = await f.act({ dryRun: false });
  assert.equal(res.phase, 'accepted');
  assert.equal(f.inputs.length, 20);
  assert.equal(f.inputs.at(-1).points.length, 75);
  assert.deepEqual(f.inputs.slice(0, 3), Array(3).fill({ type: 'click', x: 1, y: 1 }));
  assert.doesNotMatch(JSON.stringify(f.prompts), /Do NOT repeat|change strategy|A-B-A oscillation|Step: 1\/0/);
});

test('bounded history preserves earlier input even if the last 128 steps are all waits', async () => {
  const f = fixture(['«click!1,1»', ...Array(130).fill('«wait!0»'), '«done!"finished"»']);
  const result = await f.act({ dryRun: false });
  assert.equal(result.stepCount, 132);
  assert.equal(result.dispatched, true);
  assert.equal(result.truncated, true);
  assert.equal(result.phase, 'accepted');
  assert.ok(result.steps.length <= 128);
});

test('terminal claims and waits alone provide no input or completion evidence', async () => {
  const f = fixture(['«wait!1»', '«done!"sent"»']);
  const res = await f.act({ dryRun: false });
  assert.equal(res.phase, 'unknown');
  assert.equal(res.dispatched, false);
});

test('model cancellation and loss of driver acknowledgement have distinct outcomes', async () => {
  const abort = new AbortController();
  const f = fixture(['«click!1,1»'], { onReply: () => abort.abort() });
  const res = await f.act({ dryRun: false }, abort.signal);
  assert.equal(res.reason, 'aborted');
  assert.equal(res.dispatched, false);
  assert.deepEqual(f.inputs, []);
  const failed = fixture(['«click!1,1»'], { driver: { executeAction: async () => ({ ok: false, executed: false }) } });
  const rejected = await failed.act({ dryRun: false });
  assert.equal(rejected.phase, 'failed');
  assert.equal(rejected.dispatched, false);
  const lost = fixture(['«click!1,1»'], { driver: { executeAction: async () => { throw new Error('lost'); } } });
  const uncertain = await lost.act({ dryRun: false });
  assert.equal(uncertain.dispatched, null);
  assert.equal(uncertain.phase, 'unknown');
});

test('a clipboard handoff respects cancellation before the paste', async () => {
  const abort = new AbortController();
  const calls = [];
  const driver = createX11Driver({
    clipboardWriter: async () => abort.abort(),
    execFileImpl: async (...args) => { calls.push(args); },
  });
  await assert.rejects(driver.executeAction({ type: 'type', text: '例' }, { signal: abort.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, []);
});
