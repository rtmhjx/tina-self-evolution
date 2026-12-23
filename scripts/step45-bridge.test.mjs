import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import hotChange from '../packages/cortico-world-hot-change/src/world.mjs';

const modulePath = fileURLToPath(new URL('../packages/cortico-world-step45-advisory/src/index.mjs', import.meta.url));

for (const transport of ['ipc', 'stdio']) {
  test(`Step 4/5 runs through the hot-change ${transport} worker and unloads`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'advisory-api6-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const bridge = hotChange.create({
      cfg: {
        ...hotChange.defaults(),
        enabled: true,
        registry: [{
          id: 'step45', modulePath, transport,
          toolNames: ['step45_brief', 'step45_route', 'step45_measure'],
        }],
      },
      botDir: root, dataDir,
    });
    t.after(async () => {
      try { await bridge.stop(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    });
    const events = [];
    await bridge.start({ pushEvent(event) { events.push(event.type); } });
    const entry = bridge.tools().find(t => t.name === 'world_hot_change');
    const op = async args => {
      const raw = await entry.handler({ id: 'step45', ...args });
      assert.equal(typeof raw, 'string', raw?.text);
      const result = JSON.parse(raw);
      assert.ok(result.ok ?? result.unmounted);
      return result;
    };
    await op({ action: 'mount' });
    assert.ok(events.includes('step45.started'));
    const call = async (tool, args) => JSON.parse((await op({ action: 'call', tool, args })).output);
    const brief = await call('step45_brief', {
      stats: { summary: { totalCalls: 100, realFailedCalls: 2 }, waste: { duplicateCalls: 5, emptyTail0bCount: 2 }, repairLoop: { callsInLoops: 3 } },
    });
    assert.equal(brief.topic, 'duplicate');
    const route = await call('step45_route', {
      events: [{ tool: 'workspace_edit', error: 'WORKSPACE_EDIT_ANCHOR_MISMATCH: PRIVATE_MARKER' }],
    });
    assert.equal(route.action, 'reread-anchors');
    assert.ok(!JSON.stringify(route).includes('PRIVATE_MARKER'));
    const decision = await call('step45_measure', {
      taskId: 'demo', digest: 'git:demo', topic: brief.topic,
      baseCalls: brief.calls, baseHits: brief.evidence[brief.topic], baseFailures: brief.evidence.failure,
      calls: 1000, hours: 24, hits: 10, failures: 10,
    });
    assert.equal(decision.phase, 'request-review');
    assert.equal(decision.requiresHumanReview, true);
    const result = await op({ action: 'unmount' });
    assert.equal(result.unmounted, true);
  });
}
