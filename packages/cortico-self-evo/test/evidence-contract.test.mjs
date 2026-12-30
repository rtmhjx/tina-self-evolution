import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  EvoLedger, ReflexStore, buildLiveObservabilityReport, buildObservabilityReport,
  buildRequestTailOverlay, canonicalCatalogHash, classifyModel, compareCatalogs,
  createSelfEvoHook, normalizeSwapProfile, proposeImprovements, runAblationAudit,
  runAuditReport, runModelSwapMatrix, runShadowReplay,
} from '../src/index.mjs';

const tool = 'world_hot_change';
const rule = 'world-operator-mount-discipline';
const args = { action: 'call', id: 'fixture', tool: 'inspect', args: { n: 1 } };
const receipt = '{"errorCode":"ERR_WORLD_NOT_MOUNTED","ok":false}';
const failure = { tool, args, receipt };
const success = { tool, args, receipt: '{"ok":true}' };
const outbound = [{ version: 2, item: { type: 'function_call_output', output: receipt, call_id: 'call1' } }];
const frame = { sessionId: 'local', modelFamily: 'scope', activeTools: [tool], outbound };

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t, opts = {}) {
  const hook = createSelfEvoHook({ mode: 'active', ...opts });
  t.after(() => hook.close());
  return hook;
}

function mount(hook, extra = {}) {
  hook.beforeRequest({ ...frame, ...extra, turnId: 'first' });
  hook.afterTool({ ...failure, ...extra, sessionId: extra.sessionId ?? frame.sessionId, turnId: 'first' });
  const res = hook.beforeRequest({ ...frame, ...extra, turnId: 'retry' });
  assert.equal(res.error, null);
  assert.equal(res.mutated, true);
  assert.match(res.tailText, /ERR_WORLD_NOT_MOUNTED/);
  assert.doesNotMatch(res.tailText, /world_operator|must|should|先|必须/);
  assert.equal(outbound[0].item.output, receipt);
  return res;
}

test('fresh catalog stays silent for keywords, pressure, shell patterns, peer snapshots and new models', t => {
  const hook = setup(t);
  for (const modelFamily of ['local-mini-7b', 'new/pro', 'frontier', 'unknown']) {
    const classified = classifyModel(modelFamily);
    assert.equal(classified.modelTier, 'unknown');
    assert.equal(classified.contextWindow, null);
    assert.equal(normalizeSwapProfile(modelFamily).modelFamily, modelFamily);
    const res = hook.beforeRequest({
      ...frame, modelFamily, role: 'worker', activeTools: ['peer_report', 'workspace_run', tool],
      userText: 'world_hot_change peer_report self_memory_patch WORKSPACE_CONFLICT',
      signals: ['shell_gravity_streak', 'long_wait'], lastTool: 'workspace_run',
      shellGravityStreak: 100, ctxRatio: 1, dupStreak: 5, peerSnapshot: { taskId: 'assigned' },
    });
    assert.equal(res.error, null);
    assert.equal(res.outbound, outbound);
    assert.equal(res.route.modelTier, 'unknown');
    assert.equal(res.tailText, '');
  }
  assert.equal(hook.getStore().listReflexes().some(r => r.pinned), false);
  assert.equal(hook.getStore().listEvents().length, 0);
});

test('an invalid tail, disabled tool or changed model never charges or trains a rule', t => {
  for (const override of [
    { outbound: [] }, { outbound: [{ role: 'system', content: 'unchanged' }] },
    { outbound: [{ version: 2, item: { type: 'message', role: 'assistant', content: [] } }] },
    { activeTools: [] }, { activeTools: ['world_operator'] },
    { modelFamily: 'other' }, { allowedTools: [] }, { role: 'worker', taskId: 'other-task' },
  ]) {
    const hook = setup(t);
    hook.beforeRequest({ ...frame, taskId: 'task-1' });
    hook.afterTool({ sessionId: 'local', ...failure });
    const next = hook.beforeRequest({ ...frame, ...override });
    assert.equal(next.mutated, false);
    assert.equal(hook.getStats().activeInjected, 0);
    hook.afterTool({ sessionId: 'local', ...success });
    assert.equal(hook.getStore().listEvents().length, 0);
    assert.equal(hook.beforeRequest(frame).mutated, false);
  }
  const invalid = [{ version: 2, item: { type: 'function_call_output', output: null } }];
  assert.equal(buildRequestTailOverlay(invalid, { tailText: 'hello' }).mutated, false);
});

test('active attachment is paid once, unrelated successes and denied or empty peer reports give zero evidence', t => {
  const hook = setup(t);
  mount(hook);
  const store = hook.getStore();
  for (const call of [
    { tool: 'mem_note', receipt: '{"ok":true}' },
    { tool: 'end_turn', receipt: 'ok' },
    { tool: 'peer_report', args: { summary: '没有使用工具' }, receipt: '{"ok":true}' },
    { tool: 'peer_report', args: { summary: '' }, receipt: '{"ok":true}' },
    { ...success, args: { ...args, id: 'other' } },
    { ...success, args: { ...args, args: { n: 2 } } },
    { ...success, turnId: 'stale' },
  ]) hook.afterTool({ sessionId: 'local', turnId: 'retry', ...call });
  const m = store.getMastery('scope', rule);
  assert.equal(m.injectedTurns, 1);
  assert.equal(m.exposures, 0);
  assert.equal(m.rescues, 0);
  assert.equal(store.listEvents()[0].mode, 'attachment');
  const id = { sessionId: 'local', turnId: 'retry', callId: 'one' };
  hook.afterTool({ ...success, ...id });
  assert.equal(hook.afterTool({ ...success, ...id }).ignored, true);
  const settled = store.getMastery('scope', rule);
  assert.equal(settled.injectedTurns, 1);
  assert.equal(settled.rescues, 1);
  assert.equal(settled.tokensSavedEst, 0);
  assert.equal(settled.tokensSpent, m.tokensSpent);
  assert.equal(store.listEvents().reduce((n, row) => n + row.tokens_injected, 0), m.tokensSpent);
  assert.equal(buildObservabilityReport(store).measuredBenefit, null);
});

test('same target requires explicit success and no contradictory evidence', t => {
  for (const receipt of ['', 'ok', '{"ok":true,"phase":"queued"}', '{"ok":true,"dryRun":true}',
    '{"ok":true,"status":"accepted"}', '{"ok":true}\nAssertionError', '{"ok":true,"outcome":"unknown"}']) {
    const hook = setup(t);
    mount(hook);
    hook.afterTool({ ...success, sessionId: 'local', receipt });
    assert.equal(hook.getStore().getMastery('scope', rule).exposures, 0);
  }
  const hook = setup(t);
  mount(hook);
  hook.afterTool({ sessionId: 'local', ...failure });
  const row = hook.getStore().getMastery('scope', rule);
  assert.equal(row.injectedViolations, 1);
  assert.equal(row.rescues, 0);
});

test('shadow and mode switches isolate pending requests, cooldown and evidence', t => {
  const hook = setup(t, { mode: undefined });
  assert.equal(hook.mode, 'shadow');
  hook.beforeRequest(frame);
  hook.afterTool({ sessionId: 'local', ...failure });
  const event = hook.beforeRequest({ ...frame, requestId: 'id' });
  assert.ok(event.route.selected.length);
  assert.equal(event.outbound, frame.outbound);
  const store = hook.getStore();
  assert.equal(store.listEvents()[0].tokens_injected, 0);
  hook.setMode('active');
  hook.afterTool({ ...success, sessionId: 'local' });
  assert.equal(hook.beforeRequest(frame).mutated, false);
  mount(hook);
  hook.setMode('off');
  hook.setMode('active');
  hook.afterTool({ ...success, sessionId: 'local' });
  const m = store.getMastery('scope', rule);
  assert.equal(m.exposures, 0);
  assert.equal(m.shadowTriggers, 1);
  assert.equal(m.injectedTurns, 1);
  assert.equal(hook.getStats().failOpenErrors, 0);
});

test('assignment changes across workers and process restarts remain one sample per task', t => {
  const dbPath = join(temp(t), 'tasks.sqlite');
  for (const assignmentRev of [1, 2, 3]) {
    const hook = setup(t, { dbPath });
    const sessionId = `worker-${assignmentRev}`;
    mount(hook, { taskId: 'stable-task', assignmentRev, sessionId });
    hook.afterTool({ ...success, sessionId, turnId: 'retry', callId: 'local' });
    const m = hook.getStore().getMastery('scope', rule);
    assert.equal(m.injectedTurns, assignmentRev);
    assert.equal(m.exposures, 1);
    assert.equal(m.rescues, 1);
    assert.equal(hook.getStats().independentSamples, assignmentRev === 1 ? 1 : 0);
    assert.equal(hook.getStats().failOpenErrors, 0);
    hook.close();
  }
});

test('devices use the first machine-readable line, never dispatch, planned input or prose as effect evidence', t => {
  const hook = setup(t);
  const rows = [
    ['cua_act', 'planned', 'pending'], ['cua_act', 'accepted', 'pending'],
    ['cua_act', 'completed', 'succeeded'], ['pet_cua_click', 'blocked', 'needs_permission'],
    ['pet_cua_type', 'failed', 'failed'], ['coodock_use', 'blocked', 'rejected'],
    ['pet_cua_click', 'accepted', 'pending'], ['coodock_use', 'queued', 'pending'], ['coodock_use', 'claimed', 'pending'],
    ['milkcoo_app_device_request', 'running', 'pending'], ['coodock_use', 'blocked', 'unavailable'],
    ['coodock_use', 'unknown', 'unknown'], ['cua_status', 'completed', 'succeeded', 'observation'],
    ['other_tool', 'blocked', 'rejected'],
  ].map(([name, phase, outcome, kind]) => ({
    tool: name, receipt: JSON.stringify({ phase, outcome, kind }) + '\n{"phase":"completed","outcome":"succeeded"}',
  }));
  rows.forEach(row => hook.afterTool(row));
  const counts = { planned: 1, pending: 5, unknown: 2, needs_permission: 1, failed: 1,
    rejected: 1, unavailable: 1, observed: 1 };
  assert.deepEqual(hook.getStats().deviceResults, counts);
  const input = join(temp(t), 'devices.jsonl');
  writeFileSync(input, rows.map(r => JSON.stringify(r)).join('\n'));
  const replay = runShadowReplay({ input });
  assert.deepEqual(replay.summary.deviceResults, counts);
  assert.equal(replay.summary.failedCallsObserved, 4);
  const proposed = proposeImprovements({ input });
  assert.deepEqual(proposed.telemetry.deviceResults, counts);
  assert.ok(proposed.proposals.every(p => p.recommendedAction === 'inspect_failed_receipts'));
});

function fixture(t) {
  const dir = temp(t);
  const input = join(dir, 'events.json');
  const file = join(dir, 'catalog.json');
  const calls = [];
  for (const [stream, taskId, assignmentRev] of [['A', 'a', 1], ['A', 'a', 2], ['B', 'b', 1]]) {
    const scope = { stream, taskId, assignmentRev, run: `${stream}${assignmentRev}` };
    calls.push({ ...scope, round: 1, ...failure }, { ...scope, round: 2, ...success });
  }
  const catalog = JSON.parse(readFileSync(new URL('../catalog/default-reflexes.json', import.meta.url)));
  writeFileSync(input, JSON.stringify({ toolSchemas: [{ name: tool }], toolcalls: calls }));
  writeFileSync(file, JSON.stringify(catalog));
  return { dir, input, file, catalog };
}

test('explicit input respects stream and task identity everywhere, including CLI-facing reports', t => {
  const { input, file } = fixture(t);
  const replay = runShadowReplay({ input, stream: 'A' });
  assert.equal(replay.summary.totalCallsScanned, 4);
  assert.equal(replay.summary.independentTasks, 1);
  assert.equal(replay.summary.observedSameTargetRetries, 2);
  assert.equal(replay.summary.matchedErrorFacts, 1);
  assert.equal(replay.summary.errorChannelRecoveries, 0);
  assert.equal(replay.measuredBenefit, null);
  const missing = { input, stream: 'absent' };
  assert.deepEqual(proposeImprovements(missing).proposals, []);
  const matrix = runModelSwapMatrix(missing);
  assert.equal(matrix.swapSurvivalPass, false);
  assert.equal(matrix.callsScanned, 0);
  assert.ok(matrix.matrix.every(r => r.realSalvage === 0));
  const cmp = compareCatalogs({ ...missing, baselineCatalogPath: file, candidateCatalogPath: file, minTokenReductionPct: 0 });
  assert.equal(cmp.acceptance.overallPass, false);
  assert.equal(cmp.acceptance.sufficientEvidence, false);
  const ablation = runAblationAudit(missing);
  assert.equal(ablation.textThinningReport.salvagePreservedPct, null);
  assert.equal(ablation.textThinningReport.allSalvagePreserved, false);
  const audit = runAuditReport(missing);
  assert.equal(audit.overview.independentTasks, 0);
  assert.equal(audit.overview.proposalCount, 0);
  assert.equal(audit.overview.swapSurvivalPass, false);
  assert.equal(audit.overview.latencySlaPass, false);
});

test('empty schemas and external stores never provide implicit mounts or overwrite locks', t => {
  const { input, dir } = fixture(t);
  const dbPath = join(dir, 'store.sqlite');
  const store = new ReflexStore(dbPath);
  t.after(() => store.close());
  store.upsertReflex({ id: rule, pinned: true, L3: 'user-owned' });
  runShadowReplay({ input, store, persistShadowToStore: true });
  assert.equal(store.getReflex(rule).levels.L3.text, 'user-owned');
  assert.equal(store.getReflex(rule).pinned, true);
  const scoped = buildLiveObservabilityReport({ dbPath, input, stream: 'missing' });
  assert.equal(scoped.summary.totalShadowTriggers, 0);
  for (const toolSchemas of [[], undefined]) {
    writeFileSync(input, JSON.stringify({ toolSchemas, toolcalls: [failure, success] }));
    assert.equal(runShadowReplay({ input }).summary.shadowTriggeredRounds, 0);
  }
});

test('ledger checks registered stream, missing samples, reissued tasks and unsupported outcome claims', t => {
  const { input, catalog } = fixture(t);
  const ledger = new EvoLedger();
  t.after(() => ledger.close());
  const candidateCatalog = structuredClone(catalog);
  candidateCatalog.reflexes.find(r => r.id === rule).errorRx.ERR_WORLD_NOT_MOUNTED = 'Unmounted.';
  for (const [stream, minIndependentTasks, metric] of [
    ['A', 2, 'total_est_tokens'], ['missing', 1, 'total_est_tokens'], ['A', 1, 'business_outcome'],
  ]) {
    const trial = ledger.registerTrial({ stream, baselineCatalog: catalog, candidateCatalog,
      prediction: { metric, acceptanceGate: { minIndependentTasks } } });
    assert.throws(() => ledger.evaluateTrial({ trialId: trial.trialId, inputPath: input, stream: 'all' }), /stream/);
    const result = ledger.evaluateTrial({ trialId: trial.trialId, inputPath: input });
    assert.equal(result.status, 'rolled_back');
    assert.equal(result.rollbackEvidence.applied, false);
    assert.equal(result.rollbackEvidence.verifiedHashMatch, false);
    assert.equal(result.deploymentAccepted, false);
    assert.ok(result.decisionReasons.some(r => /insufficient_evidence|unsupported_metric/.test(r)));
    assert.equal(result.measuredBenefit, null);
  }
  assert.equal(ledger.store.listReflexes().length, 0);
});

test('explicit local trial can be undone after acceptance without overwriting external changes', t => {
  const { input, catalog, file } = fixture(t);
  const ledger = new EvoLedger();
  t.after(() => ledger.close());
  const candidate = structuredClone(catalog);
  candidate.reflexes.find(r => r.id === rule).errorRx.ERR_WORLD_NOT_MOUNTED = 'Unmounted.';
  const opts = { baselineCatalog: catalog, candidateCatalog: candidate, targetCatalogPath: file, syncStore: true };
  const { trialId } = ledger.registerTrial(opts);
  const result = ledger.evaluateTrial({ trialId, inputPath: input });
  assert.equal(result.status, 'accepted');
  assert.equal(result.deploymentAccepted, false);
  assert.equal(result.measuredDelta.measuredBenefit, null);
  const restored = ledger.rollbackTrial({ trialId });
  assert.equal(restored.rollbackEvidence.verifiedHashMatch, true);
  assert.equal(canonicalCatalogHash(ledger.store.listReflexes()), restored.baselineHash);
  const second = ledger.registerTrial(opts);
  const changed = structuredClone(candidate);
  changed.reflexes[0].pinned = true;
  writeFileSync(file, JSON.stringify(changed));
  assert.throws(() => ledger.rollbackTrial({ trialId: second.trialId }), /changed outside/);
  assert.equal(JSON.parse(readFileSync(file)).reflexes[0].pinned, true);
  assert.equal(ledger.getTrial(second.trialId).status, 'registered');
});

test('changing active mode does not enable retired rules and another writer can revoke a rule', t => {
  const dbPath = join(temp(t), 'revoke.sqlite');
  const hook = setup(t, { dbPath });
  mount(hook);
  const editor = new ReflexStore(dbPath);
  t.after(() => editor.close());
  editor.upsertReflex({ ...editor.getReflex(rule), status: 'retired' });
  hook.afterTool({ sessionId: frame.sessionId, ...failure });
  assert.equal(hook.beforeRequest(frame).mutated, false);
  hook.setMode('shadow');
  hook.setMode('active');
  hook.afterTool({ sessionId: frame.sessionId, ...failure });
  assert.equal(hook.beforeRequest(frame).mutated, false);
  const report = buildObservabilityReport(editor);
  assert.equal(report.reflexes.find(r => r.reflexId === rule).ruleStatus, 'retired');
  assert.equal(hook.getStats().activeInjected, 1);
});

test('undeclared and removed tool references, including custom examples, cannot reach the prompt', t => {
  const store = new ReflexStore();
  t.after(() => store.close());
  const hook = setup(t, { store, catalogPath: null });
  for (const text of ['self_memory_patch', 'world_operator', 'my_retired_tool({})']) {
    store.upsertReflex({
      id: 'stale', triggers: { tools: [tool], errorCodes: ['ERR_WORLD_NOT_MOUNTED'] },
      errorRx: { ERR_WORLD_NOT_MOUNTED: text },
    });
    hook.afterTool({ sessionId: frame.sessionId, ...failure });
    assert.equal(hook.beforeRequest(frame).mutated, false);
  }
  assert.equal(hook.getStats().failOpenErrors, 0);
  assert.equal(store.listEvents().length, 0);
});

test('a successful tool quoting another failure does not fabricate an error', t => {
  const hook = setup(t);
  const call = { sessionId: frame.sessionId, ...success, receipt: `{"ok":true}\n${receipt}` };
  assert.equal(hook.afterTool(call).errCode, null);
  assert.equal(hook.beforeRequest(frame).mutated, false);
});

test('one error cannot replace a different error in a candidate with equal coverage counts', t => {
  const { dir, input, catalog } = fixture(t);
  const a = structuredClone(catalog);
  const b = structuredClone(catalog);
  const otherCode = 'ERR_UNKNOWN_WORLD';
  for (const [doc, code] of [[a, 'ERR_WORLD_NOT_MOUNTED'], [b, otherCode]]) {
    const entry = doc.reflexes.find(row => row.id === rule);
    entry.triggers.errorCodes = [code];
    entry.errorRx = { [code]: 'Error reported.' };
  }
  const baselineCatalogPath = join(dir, 'base.json');
  const candidateCatalogPath = join(dir, 'candidate.json');
  writeFileSync(baselineCatalogPath, JSON.stringify(a));
  writeFileSync(candidateCatalogPath, JSON.stringify(b));
  writeFileSync(input, JSON.stringify({ toolSchemas: [tool], run: { taskId: 'case' },
    toolcalls: [failure, success, { ...failure, receipt: receipt.replace('ERR_WORLD_NOT_MOUNTED', otherCode) }, success] }));
  const result = compareCatalogs({ input, baselineCatalogPath, candidateCatalogPath, minTokenReductionPct: 0 });
  assert.equal(result.diff.salvageSignals.baselineErrorFacts, 1);
  assert.equal(result.diff.salvageSignals.candidateErrorFacts, 1);
  assert.equal(result.diff.salvageSignals.lostErrorFacts, 1);
  assert.equal(result.acceptance.overallPass, false);
});

test('duplicate sample keys survive export and never expose plaintext task IDs', t => {
  const original = new ReflexStore();
  const copy = new ReflexStore();
  t.after(() => { original.close(); copy.close(); });
  original.upsertReflex({ id: 'user-rule' });
  const data = { modelFamily: 'local', reflexId: 'user-rule', taskId: 'private-task-key', tokensInjected: 5 };
  original.recordOutcome(data);
  const exported = original.exportSnapshot();
  assert.ok(!JSON.stringify(exported).includes(data.taskId));
  copy.importSnapshot(exported, { replace: true });
  assert.equal(copy.recordOutcome(data).duplicate, true);
  assert.equal(copy.getMastery('local', 'user-rule').exposures, 1);
});

test('empty templates never produce or charge a header-only attachment', t => {
  const store = new ReflexStore();
  t.after(() => store.close());
  store.upsertReflex({ id: 'empty', triggers: { tools: [tool], errorCodes: ['ERR_WORLD_NOT_MOUNTED'] },
    errorRx: { ERR_WORLD_NOT_MOUNTED: '  ' } });
  const hook = setup(t, { store, catalogPath: null });
  hook.afterTool({ sessionId: frame.sessionId, ...failure });
  assert.equal(hook.beforeRequest(frame).mutated, false);
  assert.equal(hook.beforeRequest({ ...frame, modelTier: 'weak' }).mutated, false);
  assert.equal(hook.getStats().activeInjected, 0);
  assert.equal(hook.getStats().failOpenErrors, 0);
});

test('replaying one policy cannot extend an existing store or update another policy with the same ID', t => {
  const { input } = fixture(t);
  const store = new ReflexStore();
  t.after(() => store.close());
  store.upsertReflex({ id: rule, pinned: true, L2: 'User edition' });
  const report = runShadowReplay({ input, store, persistShadowToStore: true });
  assert.ok(report.summary.shadowTriggeredRounds > 0);
  assert.equal(store.listReflexes().length, 1);
  assert.equal(store.listEvents().length, 0);
});

test('a local file edit outside catalog fields is preserved during attempted rollback', t => {
  const { file, catalog } = fixture(t);
  const ledger = new EvoLedger();
  t.after(() => ledger.close());
  const candidateCatalog = structuredClone(catalog);
  candidateCatalog.reflexes[0].cooldownRounds++;
  const trial = ledger.registerTrial({ baselineCatalog: catalog, candidateCatalog, targetCatalogPath: file });
  candidateCatalog.description = 'Operator note';
  writeFileSync(file, JSON.stringify(candidateCatalog));
  assert.throws(() => ledger.rollbackTrial({ trialId: trial.trialId }), /changed outside/);
  assert.equal(JSON.parse(readFileSync(file)).description, 'Operator note');
});

test('host taskId null keeps receipt observations and paid hints separate from mastery', t => {
  const hook = setup(t);
  const input = { ...frame, taskId: null, args: { taskId: 'untrusted' } };
  const injected = { ...args, taskId: 'untrusted', input: { taskId: 'another' } };
  for (const [n, result] of [success, failure].entries()) {
    const call = { sessionId: frame.sessionId, args: injected, taskId: null };
    hook.beforeRequest({ ...input, turnId: `initial-${n}` });
    hook.afterTool({ ...failure, ...call, turnId: `initial-${n}` });
    const next = hook.beforeRequest({ ...input, turnId: `retry-${n}` });
    assert.equal(next.mutated, true);
    hook.afterTool({ ...result, ...call, turnId: `retry-${n}` });
  }
  const stats = hook.getStats();
  assert.equal(stats.activeInjected, 2);
  assert.equal(stats.observedRetries, 1);
  assert.equal(stats.repeatedErrors, 1);
  assert.equal(stats.unassignedObservations, 2);
  assert.equal(stats.independentSamples, 0);
  assert.equal(stats.failOpenErrors, 0);
  const store = hook.getStore();
  const row = store.getMastery('scope', rule);
  assert.equal(row.injectedTurns, 2);
  assert.ok(row.tokensSpent > 0);
  for (const key of ['exposures', 'effectiveSamples', 'rescues', 'tokensSavedEst', 'injectedViolations', 'consecutiveClean']) {
    assert.equal(row[key], 0, key);
  }
  assert.equal(store.listEvents().length, 2);
  assert.equal(store.listEvents({ mode: 'active' }).length, 0);
  assert.equal(store.exportSnapshot().sampleKeys.length, 0);
});

test('a single explicit null is authoritative for the session, omitted taskId keeps legacy feedback', t => {
  for (const origin of ['before', 'after', 'omitted']) {
    const hook = setup(t);
    const assignedByArgument = { ...args, taskId: 'legacy' };
    hook.beforeRequest({ ...frame, ...(origin === 'before' ? { taskId: null } : {}) });
    hook.afterTool({ ...failure, sessionId: frame.sessionId, args: assignedByArgument,
      ...(origin === 'after' ? { taskId: null } : {}) });
    assert.ok(hook.beforeRequest(frame).mutated);
    hook.afterTool({ ...success, args: assignedByArgument, sessionId: frame.sessionId });
    const row = hook.getStore().getMastery('scope', rule);
    assert.equal(row.injectedTurns, 1);
    assert.equal(row.effectiveSamples, origin === 'omitted' ? 1 : 0);
    assert.equal(hook.getStats().independentSamples, origin === 'omitted' ? 1 : 0);
  }
});

test('explicit null overrides diagnostic metadata and direct store calls', t => {
  const { input } = fixture(t);
  const calls = [failure, success].map(rec => ({ ...rec,
    taskId: null, meta: { taskId: 'legacy-meta' }, args: { ...args, taskId: 'legacy' } }));
  writeFileSync(input, JSON.stringify({ run: { taskId: 'legacy-run' }, toolcalls: calls, toolSchemas: [tool] }));
  const replay = runShadowReplay({ input });
  assert.equal(replay.summary.independentTasks, 0);
  assert.equal(replay.summary.independentTriggeredTasks, 0);
  assert.equal(replay.summary.observedSameTargetRetries, 1);
  assert.equal(proposeImprovements({ input }).telemetry.tools[0].independentFailedTasks, 0);
  const store = new ReflexStore();
  t.after(() => store.close());
  store.upsertReflex({ id: 'test' });
  const row = store.recordOutcome({ taskId: null, modelFamily: 'scope', reflexId: 'test',
    tokensInjected: 15, rescued: true, tokensSavedEst: 100 });
  assert.equal(row.tokensSpent, 15);
  assert.equal(row.tokensSavedEst, 0);
  assert.equal(row.effectiveSamples, 0);
  assert.equal(row.rescues, 0);
  assert.equal(row.unassigned, true);
});
