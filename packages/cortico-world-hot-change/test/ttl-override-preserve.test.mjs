import assert from 'node:assert/strict';
import test from 'node:test';
import { DynamicWorldManager } from '../src/manager.mjs';

function createSampleWorldFactory(id = 'ttl-override-world', { ttlMs = 30_000, startDelayMs = 0 } = {}) {
  return {
    id,
    label: `Sample ${id}`,
    summary: 'Dynamic world fixture for TTL override preservation tests.',
    toolNames: ['sample_ping'],
    ttlMs,
    defaults: () => ({ startDelayMs }),
    create({ cfg }) {
      return {
        id,
        envPromptVars: () => ({}),
        tools: () => [
          {
            name: 'sample_ping',
            description: 'Return ping payload.',
            parameters: {
              type: 'object',
              properties: { value: { type: 'string' } },
            },
            handler: async (args) => JSON.stringify({ ok: true, value: args.value ?? 'ok' }),
          },
        ],
        async start() {
          if (cfg.startDelayMs) await new Promise((r) => setTimeout(r, cfg.startDelayMs));
        },
        async stop() {},
      };
    },
  };
}

test('regression: callTool() preserves explicit mount ttlMs override and sweepExpired() reclaims on explicit TTL', async (t) => {
  let nowMs = 10_000;
  const mgr = new DynamicWorldManager({
    defaultTtlMs: 60_000,
    now: () => nowMs,
  });
  t.after(() => mgr.dispose());
  mgr.register(createSampleWorldFactory('ttl-call-world', { ttlMs: 30_000 }));

  // Mount with explicit short ttlMs (120ms vs factory 30_000ms / manager 60_000ms)
  await mgr.mount('ttl-call-world', { ttlMs: 120 });
  assert.equal(mgr.listMounted()[0].ttlMs, 120);
  assert.equal(mgr.listMounted()[0].expiresAt, 10_120);

  // Advance clock and invoke callTool() without per-call ttlMs
  nowMs = 10_050;
  const directOut = JSON.parse(await mgr.callTool('sample_ping', { value: 'direct' }, { worldId: 'ttl-call-world' }));
  assert.equal(directOut.ok, true);
  assert.equal(mgr.listMounted()[0].ttlMs, 120, 'callTool must not reset explicit mount ttlMs back to factory/default TTL');
  assert.equal(mgr.listMounted()[0].expiresAt, 10_170);

  // Also invoke via world_hot_change bridge tool
  const op = mgr.createOperatorBridgeTool();
  nowMs = 10_100;
  const bridgeOut = JSON.parse(await op.handler({
    action: 'call',
    id: 'ttl-call-world',
    tool: 'sample_ping',
    args: { value: 'bridge' },
  }));
  assert.equal(bridgeOut.ok, true);
  assert.equal(mgr.listMounted()[0].ttlMs, 120);
  assert.equal(mgr.listMounted()[0].expiresAt, 10_220);

  // Before explicit TTL deadline -> not reclaimed
  nowMs = 10_200;
  const earlySweep = await mgr.sweepExpired();
  assert.equal(earlySweep.length, 0);
  assert.equal(mgr.isMounted('ttl-call-world'), true);

  // Past explicit TTL deadline (yet far below 30_000ms default) -> reclaimed cleanly
  nowMs = 10_225;
  const swept = await mgr.sweepExpired();
  assert.equal(swept.some((r) => r.id === 'ttl-call-world' && r.unmounted === true), true);
  assert.equal(mgr.isMounted('ttl-call-world'), false);
  assert.equal(mgr.getMetrics().ttlReclaimedCount, 1);
});

test('regression: concurrent mount burst and per-call ttlMs override keep explicit ttlMs intact', async (t) => {
  let nowMs = 20_000;
  const mgr = new DynamicWorldManager({
    defaultTtlMs: 60_000,
    now: () => nowMs,
  });
  t.after(() => mgr.dispose());
  mgr.register(createSampleWorldFactory('ttl-burst-world', { ttlMs: 30_000, startDelayMs: 25 }));

  // Secondary queued burst mount omits ttlMs; applyBurstExtras must preserve primary explicit ttlMs=100
  const [m1, m2] = await Promise.all([
    mgr.mount('ttl-burst-world', { ttlMs: 100 }),
    mgr.mount('ttl-burst-world'),
  ]);
  assert.equal(m1.id, 'ttl-burst-world');
  assert.equal(m2.reused, true);
  assert.equal(mgr.listMounted()[0].ttlMs, 100);

  // Per-call ttlMs override (80ms) persists across subsequent calls without ttlMs
  nowMs = 20_040;
  await mgr.callTool('sample_ping', { value: 'override' }, { worldId: 'ttl-burst-world', ttlMs: 80 });
  assert.equal(mgr.listMounted()[0].ttlMs, 80);
  assert.equal(mgr.listMounted()[0].expiresAt, 20_120);

  nowMs = 20_060;
  await mgr.callTool('sample_ping', { value: 'follow' }, { worldId: 'ttl-burst-world' });
  assert.equal(mgr.listMounted()[0].ttlMs, 80);
  assert.equal(mgr.listMounted()[0].expiresAt, 20_140);

  nowMs = 20_145;
  const swept = await mgr.sweepExpired();
  assert.equal(swept.some((r) => r.id === 'ttl-burst-world' && r.unmounted === true), true);
  assert.equal(mgr.isMounted('ttl-burst-world'), false);
  assert.equal(mgr.getMetrics().ttlReclaimedCount, 1);
});
