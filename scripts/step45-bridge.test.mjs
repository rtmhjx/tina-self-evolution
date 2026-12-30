import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import hotChange from '../packages/cortico-world-hot-change/src/world.mjs';
import step45, { scoreEvidence as analyze } from '../packages/cortico-world-step45-advisory/src/index.mjs';
import step5, { scoreEvidence as compare } from '../packages/cortico-world-step5-advisory/src/index.mjs';

const observed = { phase: 'completed', outcome: 'succeeded', kind: 'observation' };
const queued = { phase: 'queued', outcome: 'pending', kind: 'action' };
const pet = { ...observed, effect: 'unknown', screenshot: true, dispatched: false };
const petWithBody = detail => JSON.stringify(detail) + '\n本地化正文\n' + JSON.stringify(observed);

// Independent installs have no dependency on each other. These fixtures
// exercise the identical receipt contract in both published entry points.
test('advisories agree on workspace, desktop, phone and peer receipt boundaries', () => {
  for (const [tool, receipt, state] of [
    ['workspace_run', 'RUN exit=0\nSyntaxError in output', 'succeeded'],
    ['workspace_run', 'RUN bg id=j3', 'pending'],
    ['workspace_job', 'JOB j3 done exit=2', 'failed'],
    ['workspace_search', 'SEARCH bg id=j4', 'pending'],
    ['pet_cua_screen', petWithBody(pet), 'succeeded'],
    ['pet_cua_screen', petWithBody(observed), 'unknown'],
    ['pet_cua_click', petWithBody({ ...pet, kind: 'action', phase: 'blocked', outcome: 'needs_permission' }), 'blocked'],
    ['pet_cua_click', petWithBody({ ...pet, kind: 'action', phase: 'unknown', outcome: 'unknown', dispatched: null }), 'unknown'],
    ['cua_act', { ...observed, kind: 'action' }, 'unknown'],
    ['cua_act', { ok: true, doneReason: 'action_planned' }, 'pending'],
    ['cua_look', observed, 'succeeded'],
    ['coodock_use', JSON.stringify(queued), 'pending'],
    ['coodock_use', { ...observed, kind: 'action' }, 'succeeded'],
    ['coodock_use', { state: 'claimed' }, 'pending'],
    ['coodock_use', { state: 'done' }, 'unknown'],
    ['peer_report', { phase: 'accepted', outcome: 'pending', status: 'done' }, 'pending'],
    ['peer_report', { ok: true, status: 'done' }, 'unknown'],
    ['world_hot_change', { tool: 'coodock_use', ...queued, output: JSON.stringify(observed) }, 'pending'],
    ['world_hot_change', { tool: 'coodock_use', output: JSON.stringify(observed) }, 'unknown'],
    ['world_hot_change', { tool: 'pet_cua_click', ...observed, kind: 'action' }, 'unknown'],
    ['world_hot_change', { tool: 'pet_cua_look', ...observed }, 'succeeded'],
  ]) {
    const record = { tool, receipt, source: 'synthetic' };
    const result = analyze(record);
    assert.deepEqual(compare(record), result);
    assert.equal(result.state, state, JSON.stringify(record));
    assert.equal(result.onlineVerified, false);
    assert.equal(result.passed, state === 'failed' ? false : state === 'succeeded' ? true : null);
  }
});

for (const transport of ['ipc', 'stdio']) {
  test(`offline Worlds run through hot-change ${transport}, share candidate IDs and unload`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'advisory-api6-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const registry = [step45, step5].map(({ id, describe }) => ({
      id, transport, toolNames: describe.tools.map(t => t.name),
      modulePath: fileURLToPath(new URL(`../packages/cortico-world-${id}-advisory/src/index.mjs`, import.meta.url)),
    }));
    const bridge = hotChange.create({
      cfg: { ...hotChange.defaults(), enabled: true, registry }, botDir: root, dataDir,
    });
    t.after(async () => {
      try { await bridge.stop(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    });
    const events = [];
    await bridge.start({ pushEvent(event) { events.push(event.type); } });
    const entry = bridge.tools().find(t => t.name === 'world_hot_change');
    const op = async args => {
      const raw = await entry.handler(args);
      assert.equal(typeof raw, 'string', raw?.text);
      const result = JSON.parse(raw);
      assert.ok(result.ok ?? result.unmounted);
      return result;
    };
    for (const { id, toolNames } of registry) {
      const mounted = await op({ action: 'mount', id });
      assert.deepEqual(mounted.tools, toolNames);
      assert.ok(events.includes(id + '.started'));
    }
    const call = async (tool, args) => {
      const result = await op({ action: 'call', id: tool.split('_')[0], tool, args });
      // A successful call can describe an earlier failure.
      assert.equal(result.phase, 'completed');
      return JSON.parse(result.output);
    };
    const brief = await call('step45_brief', {
      stats: { summary: { totalCalls: 100, realFailedCalls: 2 }, waste: { duplicateCalls: 5, emptyTail0bCount: 2 }, repairLoop: { callsInLoops: 3 } },
    });
    assert.equal(brief.topic, 'duplicate');
    const route = await call('step45_route', {
      events: [{ tool: 'workspace_edit', error: 'WORKSPACE_EDIT_ANCHOR_MISMATCH: PRIVATE_MARKER' }],
    });
    assert.equal(route.action, 'reread-anchors');
    assert.equal(route.lastEventState, 'failed');
    assert.ok(!JSON.stringify(route).includes('PRIVATE_MARKER'));
    const prompt = await call('step5_ablate', { lines: ['one', 'one', 'two'], index: 1 });
    assert.equal(prompt.prefix, 'one\ntwo');
    const change = await call('step5_ablate', { tools: step45.describe.tools, index: 1 });
    assert.equal(change.removedTool, 'step45_route');
    assert.equal(change.afterTools, 2);
    assert.equal(change.tools, undefined);
    const replay = await call('step5_replay', {
      cases: ['a', 'b'], baseline: 'base', source: 'synthetic',
      observations: {
        base: { a: [true, 100, 200, 2], b: [false, 300, 40, 1] },
        trial: {
          a: [true, 85, 190, 2],
          b: { tool: 'coodock_use', receipt: queued, passed: true, tokens: 10, ms: 10, rounds: 1 },
        },
      },
    });
    assert.equal(replay.trial.unknownCases, 1);
    assert.equal(replay.trial.paired.recoveries, 0);
    assert.equal(replay.trial.pairedCosts.tokenPairs, 1);
    assert.equal(replay.trial.pairedCosts.tokenDelta, -15);
    const decision = await call('step45_measure', {
      taskId: 'demo', digest: change.sha256, topic: brief.topic,
      baseCalls: brief.calls, baseHits: brief.evidence[brief.topic], baseFailures: brief.evidence.failure,
      calls: 1000, hours: 24, hits: 10, failures: 10, source: 'synthetic',
    });
    assert.equal(decision.digest, change.sha256);
    assert.equal(decision.phase, 'compared');
    assert.equal(decision.requiresHumanReview, false);
    assert.equal(decision.referenceWindow.comparable, false);
    assert.equal(decision.onlineVerified, false);
    for (const { id } of registry) assert.equal((await op({ action: 'unmount', id })).unmounted, true);
    assert.deepEqual((await op({ action: 'status' })).mounted, []);
  });
}
