import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  deviceResult, interpretReceipt, isToolCallFailed, receiptState, verifiedRetry,
} from 'cortico-self-evo/telemetry-signals.mjs';
import { createSelfEvoHook, interpretReceipt as exported, proposeImprovements, runShadowReplay } from 'cortico-self-evo';

const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const completed = { phase: 'completed', outcome: 'succeeded' };
const unknown = { phase: 'unknown', outcome: 'unknown', ok: false };
const planned = { phase: 'planned', outcome: 'pending', ok: true };

function check(rec, surface, result, failed) {
  const fact = interpretReceipt(rec.tool, rec.receipt, rec.failed, rec.args);
  assert.equal(fact.surface, surface);
  assert.equal(fact.result, result);
  assert.equal(isToolCallFailed(rec), failed);
  assert.equal(verifiedRetry(rec), false);
  if (['mobile', 'desktop', 'pet'].includes(surface)) assert.equal(deviceResult(rec), result);
  else assert.equal(deviceResult(rec), null);
  return fact;
}

test('a minimized preview with a structured plan never dispatched its command', () => {
  const packet = { ...planned, ok: false, reason: 'window_minimized_dry_run' };
  check({ tool: 'cua_act', receipt: JSON.stringify(packet), failed: true }, 'desktop', 'planned', false);
  assert.equal(receiptState({ phase: 'failed', dryRun: true }, true), 'failed');
});

test('shared mobile frames, captures and result lookups describe observations only', () => {
  assert.equal(exported, interpretReceipt);
  const info = { ...completed, world_id: 'milkcoo-app', device_id: 'fixture',
    operation_id: 'operation', path: '/native/capture' };
  const fact = check({ tool: 'coodock_use', receipt: JSON.stringify(info) }, 'mobile', 'observed', false);
  assert.equal(fact.operation, key('native', 'milkcoo-app', 'fixture', 'operation', '/native/capture'));
  const shared = check({ tool: 'coodock_use', receipt: JSON.stringify({ ...info, frame_origin: 'shared' }) },
    'mobile', 'observed', false);
  assert.equal(shared.operation, undefined);
  const lookup = check({ tool: 'coodock_use', args: { action: 'device_result' },
    receipt: JSON.stringify({ ...info, phase: 'queued', outcome: 'pending' }) }, 'mobile', 'observed', false);
  assert.equal(lookup.operation, undefined);
  check({ tool: 'coodock_use', args: { action: 'screen' }, failed: true,
    receipt: '{"phase":"blocked","outcome":"needs_permission","ok":false}' }, 'mobile', 'needs_permission', true);
});

test('direct devices and matched one-hop envelopes use the same first-line states', () => {
  for (const [name, surface] of [['pet_cua_click', 'pet'], ['cua_act', 'desktop']]) {
    for (const [data, result, failed] of [
      [planned, 'planned', false], [unknown, 'unknown', false], [completed, 'unknown', false],
      [{ ...completed, kind: 'observation' }, 'observed', false],
      [{ phase: 'accepted', outcome: 'pending' }, 'pending', false],
      [{ phase: 'blocked' }, 'rejected', true],
    ]) {
      const transport = data === unknown || failed;
      check({ tool: name, receipt: JSON.stringify(data) + '\n{"phase":"failed"}', failed: transport },
        surface, result, failed);
      for (const [tool, action] of [['world_hot_change', 'exec'], ['world_operator', 'call']]) {
        const args = { action, id: 'demo', tool: name, args: {} };
        const row = { worldId: args.id, tool: args.tool, ...data, output: { text: JSON.stringify(completed) } };
        check({ tool, args, receipt: JSON.stringify(row), failed: transport }, surface, result, failed);
      }
    }
  }
});

test('proxy facts require the requested world and child, and never inspect nested output', () => {
  const args = { action: 'call', tool: 'cua_act', id: 'actual-world' };
  const top = { worldId: args.id, tool: args.tool, output: { text: JSON.stringify(completed) } };
  for (const override of [{ worldId: 'other-world' }, { tool: 'pet_cua_click' }]) {
    const receipt = JSON.stringify({ ...top, ...override, ...completed });
    check({ tool: 'world_hot_change', args, receipt }, 'tool', 'returned', false);
  }
  check({ tool: 'world_hot_change', args, receipt: JSON.stringify(top) }, 'desktop', 'unknown', false);
  assert.equal(deviceResult({ tool: 'cua_unrelated', receipt: JSON.stringify(completed) }), null);
  assert.equal(deviceResult({ tool: 'workspace_read', receipt: JSON.stringify(unknown) }), null);
  assert.equal(interpretReceipt('workspace_read', JSON.stringify(completed)).result, 'returned');
});

test('workspace_run reports failed steps, exit status and a pending job separately', () => {
  const tool = 'workspace_run';
  for (const receipt of ['RUN steps 1/2 ok, 1 failed (80ms)\n=== first (exit=0) ===\nOK',
    'RUN session=one exit=7 (8ms)', 'RUN exit=7', 'RUN blocked by runtime']) {
    check({ tool, receipt }, 'workspace', 'failed', true);
  }
  const detail = 'RUN bg id=job-1 pid=222 outcome=pending';
  assert.equal(check({ tool, receipt: detail }, 'workspace', 'pending', false).operation, key('workspace.job', 'job-1'));
  assert.equal(receiptState({ phase: 'failed', outcome: 'failed' }), 'failed');
  assert.equal(receiptState(unknown, true), 'unknown');
  assert.equal(isToolCallFailed({ tool, receipt: 'RUN steps 2/2 ok (80ms)\nRUN steps 1/2 ok, 1 failed' }), false);
  assert.equal(isToolCallFailed({ tool: 'read_file', receipt: 'RUN steps 1/2 ok, 1 failed' }), false);
  assert.equal(interpretReceipt('read_file', '[tool failed] quoted', false, { path: 'story' }).result, 'returned');
  assert.equal(interpretReceipt('read_file', '[not found] story', false, { path: 'story' }).result, 'failed');
  assert.equal(interpretReceipt('mem_note', '{"ok":false}').result, 'failed');
  assert.equal(interpretReceipt('peer_report', '{"phase":"accepted"}').result, 'pending');
});

test('unknown transport, observed frames and step failures agree in hook, replay and proposals', t => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-'));
  const input = join(dir, 'events.jsonl');
  const hook = createSelfEvoHook();
  t.after(() => { hook.close(); rmSync(dir, { recursive: true, force: true }); });
  const calls = [
    { tool: 'cua_act', failed: true, receipt: JSON.stringify(unknown) },
    { tool: 'world_hot_change', failed: true, args: { action: 'exec', id: 'host', tool: 'cua_act' },
      receipt: JSON.stringify({ ...unknown, worldId: 'host', tool: 'cua_act' }) },
    { tool: 'coodock_use', receipt: JSON.stringify({ ...completed, frame_origin: 'shared' }) },
    { tool: 'workspace_run', receipt: 'RUN steps 1/2 ok, 1 failed (25ms)' },
  ];
  for (const call of calls) assert.equal(hook.afterTool(call).ok, true);
  writeFileSync(input, calls.map(c => JSON.stringify(c)).join('\n'));
  const counts = { unknown: 2, observed: 1 };
  const replay = runShadowReplay({ input });
  const proposals = proposeImprovements({ input });
  assert.deepEqual(hook.getStats().deviceResults, counts);
  assert.deepEqual(replay.summary.deviceResults, counts);
  assert.equal(hook.getStats().transportFailures, 2);
  assert.equal(replay.summary.transportFailures, 2);
  assert.equal(proposals.telemetry.transportFailures, 2);
  assert.equal(replay.summary.failedCallsObserved, 1);
  assert.equal(replay.summary.businessCheckFailuresObserved, 0);
  assert.deepEqual(proposals.telemetry.deviceResults, counts);
  assert.equal(proposals.telemetry.totalFailed, 1);
  assert.deepEqual(proposals.proposals.map(p => p.target.tool), ['workspace_run']);
});
