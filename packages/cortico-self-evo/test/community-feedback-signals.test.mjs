import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isToolCallFailed,
  isBusinessAssertionFailure,
  detectCrossWorkspaceWriteMismatches,
  runAuditReport,
  formatAuditMarkdown,
  runShadowReplay,
} from '../src/index.mjs';

test('isToolCallFailed supports structured failure fields and line-start bracket receipts', () => {
  assert.equal(isToolCallFailed({ ok: false, receipt: 'WRITE ok' }), true);
  for (const status of ['failed', 'error', 'denied', 'rejected', 'FAILED']) {
    assert.equal(isToolCallFailed({ status, receipt: 'ok' }), true, status);
  }
  assert.equal(isToolCallFailed({ failed: true, receipt: 'whatever' }), true);
  for (const receipt of ['[not found] guide.md', '[DENIED] no access', '[rejected] bad', '[error] boom', '[Failed] x', '[forbidden]', '[blocked]', '   [not found] guide.md']) {
    assert.equal(isToolCallFailed({ receipt }), true, receipt);
  }
  assert.equal(isToolCallFailed({ ok: true, status: 'success', receipt: 'WRITE x' }), false);
});

test('isToolCallFailed strict boundary: body/quote RUN exit=1 and embedded JSON are not tool failures', () => {
  assert.equal(isToolCallFailed({ receipt: 'note: quoted output\nRUN exit=1\nbody' }), false);
  assert.equal(isToolCallFailed({ receipt: 'text says "RUN exit=1" in prose' }), false);
  assert.equal(isToolCallFailed({ receipt: 'Run log:\n{"ok": false, "note": "quoted"}' }), false);
  assert.equal(isToolCallFailed({ receipt: '[[{"i":0,"ok":false},{"i":1,"ok":true}]]' }), false);
  assert.equal(isToolCallFailed({ receipt: 'note: [not found] is only mentioned here later' }), false);
  assert.equal(isToolCallFailed({ receipt: 'RUN exit=0 (1ms)\n[not found] nested' }), false);
});

test('business assertion failures keep isToolCallFailed=false and are detected separately', () => {
  const cases = [
    'RUN exit=0 (0ms)\nAssertionError: expected 2 got 1',
    'RUN exit=0 (0ms)\nFAIL tests/unit',
    'RUN exit=0 (0ms)\nok=false at check',
    'RUN exit=0 (0ms)\n{"checks":[{"i":0,"ok": false}]}',
    '[[{"i":0,"ok":false}]]',
  ];
  for (const receipt of cases) {
    const rec = { tool: 'workspace_run', receipt };
    assert.equal(isToolCallFailed(rec), false, receipt);
    assert.equal(isBusinessAssertionFailure(rec), true, receipt);
  }
  assert.equal(isBusinessAssertionFailure({ tool: 'workspace_run', receipt: 'RUN exit=0\nall ok' }), false);
  assert.equal(isBusinessAssertionFailure({ tool: 'workspace_read', receipt: '[not found] guide.md' }), false);
  assert.equal(isBusinessAssertionFailure({ ok: false, receipt: '{"ok": false}' }), false);
});

test('cross-workspace write_file -> workspace_* mismatch detected on assertion/failure/unchanged, with negatives', () => {
  const write = { tool: 'write_file', args: { path: 'solution.js', content: 'function solve() {\n  return NEW_MARKER_123;\n}' }, receipt: '[written] solution.js' };
  const runFail = detectCrossWorkspaceWriteMismatches([write, { tool: 'workspace_run', args: { script: 'check' }, receipt: '[[{"i":0,"ok":false}]]' }]);
  assert.equal(runFail.detected, true);
  assert.equal(runFail.signal, 'cross_workspace_write_mismatch');
  assert.equal(runFail.count, 1);
  assert.equal(runFail.events[0].reason, 'assertion_failed');
  assert.doesNotMatch(runFail.hint, /workspace_write/);
  assert.match(runFail.hint, /different file roots/);
  const readUnchanged = detectCrossWorkspaceWriteMismatches([write, { tool: 'workspace_read', args: { paths: ['solution.js'] }, receipt: 'READ solution.js\n1:aa|function old() {}' }]);
  assert.equal(readUnchanged.detected, true);
  assert.equal(readUnchanged.events[0].reason, 'verify_unchanged');
  const editConflict = detectCrossWorkspaceWriteMismatches([write, { tool: 'workspace_edit', args: { path: 'solution.js' }, receipt: '[tool failed] WORKSPACE_CONFLICT: changed since read' }]);
  assert.equal(editConflict.detected, true);
  assert.equal(editConflict.events[0].reason, 'verify_failed');
  assert.equal(detectCrossWorkspaceWriteMismatches([{ tool: 'workspace_write', args: { path: 'solution.js', text: 'x' }, receipt: 'WRITE ok' }, { tool: 'workspace_run', receipt: 'RUN exit=1' }]).detected, false);
  assert.equal(detectCrossWorkspaceWriteMismatches([write, { tool: 'workspace_read', args: { paths: ['solution.js'] }, receipt: 'READ solution.js\nNEW_MARKER_123' }]).detected, false);
  assert.equal(detectCrossWorkspaceWriteMismatches([write, { tool: 'console_send', receipt: 'sent' }]).detected, false);
});

function writeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'self-evo-feedback-'));
  mkdirSync(dir, { recursive: true });
  const records = [
    { ts: new Date().toISOString(), run: 'fixture-run', round: 1, resp: 'r1', tool: 'write_file', args: { path: 'solution.js', content: 'UNIQUE_NEW_LINE_123' }, receipt: '[written] solution.js' },
    { ts: new Date().toISOString(), run: 'fixture-run', round: 2, resp: 'r2', tool: 'workspace_run', args: { script: 'check' }, receipt: 'RUN exit=0 (1ms)\n{"ok": false}' },
    { ts: new Date().toISOString(), run: 'fixture-run', round: 3, resp: 'r3', tool: 'workspace_run', args: { script: 'check' }, receipt: 'RUN exit=0 (1ms)\nFAIL business assertion' },
    { ts: new Date().toISOString(), run: 'fixture-run', round: 4, resp: 'r4', tool: 'read_file', args: { path: 'guide.md' }, receipt: '[not found] guide.md' },
  ];
  writeFileSync(join(dir, 'toolcalls.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return { dir, path: join(dir, 'toolcalls.jsonl') };
}

test('audit report layers tool failures vs business assertions and surfaces cross-workspace signal', () => {
  const { dir, path } = writeFixture();
  try {
    const report = runAuditReport({ input: path });
    assert.equal(report.overview.toolFailuresObserved, 1);
    assert.equal(report.overview.failedCallsObserved, 1);
    assert.equal(report.overview.assertionFailures, 2);
    assert.equal(report.overview.businessCheckFailures, 2);
    assert.equal(report.overview.failureLayers.toolFailures, 1);
    assert.equal(report.overview.failureLayers.assertionFailures, 2);
    assert.equal(report.assertionFailures, 2);
    assert.equal(report.failureLayers.businessCheckFailures, 2);
    assert.equal(report.crossWorkspaceWrite.detected, true);
    assert.equal(report.crossWorkspaceWrite.signal, 'cross_workspace_write_mismatch');
    assert.equal(report.crossWorkspaceWrite.count, 1);
    assert.ok(report.topFailingTools.some((t) => t.tool === 'read_file' && t.failures === 1));
    assert.equal(report.topFailingTools.some((t) => t.tool === 'workspace_run' && t.failures > 0), false);
    const ws = report.toolBreakdown.find((t) => t.tool === 'workspace_run');
    assert.equal(ws.failures, 0);
    assert.equal(ws.assertionFailures, 2);
    const md = formatAuditMarkdown(report);
    assert.match(md, /Failure Layers/);
    assert.match(md, /assertionFailures=2/);
    assert.match(md, /cross_workspace_write_mismatch/);
    assert.match(md, /workspace_write/);
    const replay = runShadowReplay({ input: path });
    assert.equal(replay.summary.failedCallsObserved, 1);
    assert.equal(replay.summary.assertionFailuresObserved, 2);
    assert.equal(replay.summary.failureLayers.toolFailures, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
