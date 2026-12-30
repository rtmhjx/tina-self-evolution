import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import STEP45, {
  STEP45_DEFAULTS,
  Step45World,
  buildBriefFromStats,
  classifyReceipt,
  evaluateMeasure,
  routeAdvice,
} from '../src/index.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('package manifest and describe.json match Cortico 0.3.0 world api=6', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, '(AGPL-3.0-only OR LicenseRef-rtmhjx-Commercial)');
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);
  assert.ok(pkg.keywords.includes('cortico-world'));

  const desc = JSON.parse(readFileSync(join(ROOT, 'describe.json'), 'utf8'));
  const toolList = desc['tools'];
  const eventList = desc['events'];
  assert.deepEqual(
    toolList.map((item) => item['name']),
    ['step45_brief', 'step45_route', 'step45_measure'],
  );
  assert.equal(eventList[0].type, 'step45.started');
  assert.equal(desc.prompts[0].key, 'worlds.step45.envPrompt');
  assert.deepEqual(toolList, STEP45.describe.tools);
  assert.deepEqual(eventList, STEP45.describe.events);
  assert.equal(desc.prompts[0].content, readFileSync(join(ROOT, 'src', 'ENV_PROMPT.md'), 'utf8'));
  const world = STEP45.create({ modelLanguage: () => 'en' });
  assert.match(readFileSync(world.webUi('zh').promptDocs[0].path, 'utf8'), /effective calls/);
});

test('WorldDefinition shape and lifecycle event work cleanly', async () => {
  assert.equal(STEP45['id'], 'step45');
  assert.equal(typeof STEP45.label, 'string');
  assert.equal(typeof STEP45.defaults, 'function');
  assert.equal(typeof STEP45.create, 'function');
  assert.equal(STEP45_DEFAULTS.enabled, false);
  const d1 = STEP45.defaults();
  const d2 = STEP45.defaults();
  assert.deepEqual(d1, { enabled: false, minCalls: null, minHours: null, minFloor: null, policy: 'either' });
  assert.notEqual(d1, d2);

  const world = STEP45.create({ cfg: d1 });
  assert.ok(world instanceof Step45World);
  const pushed = [];
  await world.start({ pushEvent: async (ev) => pushed.push(ev) });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].type, 'step45.started');
  assert.equal(pushed[0].origin, 'internal');
  await world.stop();
});

test('brief returns null on empty window, picks top topic, rejects invalid values', () => {
  const empty = {
    summary: { totalCalls: 0, realFailedCalls: 0 },
    repairLoop: { callsInLoops: 0 },
    waste: { duplicateCalls: 0, emptyTail0bCount: 0 },
  };
  assert.equal(buildBriefFromStats(empty), null);

  const pos = {
    summary: { totalCalls: 100.5, realFailedCalls: 2 },
    repairLoop: { callsInLoops: 7.5 },
    waste: { duplicateCalls: 3, emptyTail0bCount: 1 },
  };
  const brief = buildBriefFromStats(pos);
  assert.equal(brief.topic, 'repair');
  assert.equal(brief.calls, 100.5);
  assert.deepEqual(brief.evidence, { repair: 7.5, duplicate: 3, empty: 1, failure: 2 });
  assert.deepEqual(brief.candidates.map(row => row.topic), ['repair', 'duplicate', 'failure', 'empty']);
  assert.equal(brief.candidates[0].rate, 7.5 / 100.5);
  assert.equal(brief.onlineVerified, false);
  const legacy = buildBriefFromStats({ ...pos, repairLoop: { callsInLoops: 200 } });
  assert.equal(legacy.candidates[0].count, 200);
  assert.equal(legacy.candidates[0].rate, null);

  for (const bad of [-1, true, false, 'bad', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() =>
      buildBriefFromStats({
        summary: { totalCalls: 10, realFailedCalls: bad },
        repairLoop: { callsInLoops: 1 },
        waste: { duplicateCalls: 0, emptyTail0bCount: 0 },
      }),
    );
  }
});

test('classifyReceipt never echoes raw receipt content', () => {
  const secret = 'SENTINEL_PRIVATE_TEXT';
  assert.equal(classifyReceipt(`INVALID_URL_TOKEN ${secret}`), 'precheck');
  assert.equal(classifyReceipt(`SyntaxError: ${secret}`), 'syntax');
  assert.equal(classifyReceipt(`ModuleNotFoundError: ${secret}`), 'dependency');
  assert.equal(classifyReceipt(`ENOENT: ${secret}`), 'cwd');
  assert.equal(classifyReceipt(`request timed out ${secret}`), 'timeout');
  assert.equal(classifyReceipt(`Traceback (most recent call last) ${secret}`), 'python');
  assert.equal(classifyReceipt(`Permission denied ${secret}`), 'hard-error');
  assert.equal(classifyReceipt(`ok ${secret}`), 'other');
});

test('routeAdvice stays advisoryOnly and non-blocking', () => {
  assert.deepEqual(routeAdvice([]), {
    action: 'idle',
    advisoryOnly: true,
    blocking: false,
    streak: 0,
    category: null, lastEventState: 'unknown', offline: true, onlineVerified: false,
  });
  const cancelled = routeAdvice([{ tool: 'workspace_run', cancelled: true }]);
  assert.equal(cancelled.action, 'cancelled');
  assert.equal(cancelled.blocking, false);

  const streak = routeAdvice([
    { tool: 'workspace_run', receipt: 'SyntaxError: a' },
    { tool: 'workspace_run', receipt: 'SyntaxError: b' },
    { tool: 'workspace_run', receipt: 'SyntaxError: c' },
  ]);
  assert.equal(streak.action, 'check-source');
  assert.equal(streak.streak, 3);
  assert.equal(streak.category, 'syntax');
  assert.equal(streak.blocking, false);

  assert.equal(routeAdvice([{ tool: 'workspace_job', empty: true, running: true }]).action, 'wait');
  assert.equal(routeAdvice([{ tool: 'workspace_write', duplicate: true }]).action, 'verify-postimage');
  assert.equal(routeAdvice([{ tool: 'workspace_read', duplicate: true, sameVersion: true }]).action, 'reuse');
  assert.equal(routeAdvice([{ tool: 'workspace_run', error: 'timeout' }]).action, 'query-job');
});

test('evaluateMeasure reports rates independently of action or approval', () => {
  const pass = evaluateMeasure({
    taskId: 'Sample_Task.1',
    digest: 'git:abc1234',
    topic: 'repair',
    baseCalls: 100.0,
    baseHits: 10.0,
    baseFailures: 5.0,
    calls: 200.0,
    hours: 12.0,
    hits: 8.0,
    failures: 8.0,
    minCalls: 100.0,
    minHours: 24.0,
  });
  assert.equal(pass.phase, 'compared');
  assert.equal(pass.requiresHumanReview, false);
  assert.equal(pass.improved, true);
  assert.equal(pass['safe'], true);

  const insuff = evaluateMeasure({
    taskId: 'Sample_Task.2',
    digest: 'sha256:short',
    topic: 'repair',
    baseCalls: 100,
    baseHits: 10,
    baseFailures: 5,
    calls: 50,
    hours: 2,
    hits: 1,
    failures: 0,
  });
  assert.equal(insuff.phase, 'compared');
  assert.equal(insuff.decision, 'descriptive_only');
  assert.equal(insuff.requiresHumanReview, false);

  const badRate = evaluateMeasure({
    taskId: 'Sample_Task.3',
    digest: 'git:def5678',
    topic: 'repair',
    baseCalls: 100,
    baseHits: 10,
    baseFailures: 5,
    calls: 200,
    hours: 24,
    hits: 5,
    failures: 11,
  });
  assert.equal(badRate.phase, 'compared');
  assert.equal(badRate['safe'], false);
  assert.equal(badRate.requiresHumanReview, false);

  const base = {
    taskId: 'Sample_Bad',
    digest: 'git:111',
    topic: 'repair',
    baseCalls: 100,
    baseHits: 10,
    baseFailures: 5,
    calls: 200,
    hours: 24,
    hits: 5,
    failures: 5,
    minCalls: 100,
  };
  for (const patch of [
    { digest: '   ' },
    { taskId: '' },
    { hits: true },
    { calls: -1 },
    { hits: 201 },
    { baseFailures: 101 },
  ]) {
    assert.throws(() => evaluateMeasure({ ...base, ...patch }));
  }
});

test('World tool handlers return valid JSON without leaking raw receipts', async () => {
  const world = STEP45.create({ cfg: STEP45.defaults() });
  const toolMap = Object.fromEntries(world['tools']().map((item) => [item['name'], item]));
  const briefOut = await toolMap.step45_brief.handler({
    stats: {
      summary: { totalCalls: 0, realFailedCalls: 0 },
      repairLoop: { callsInLoops: 0 },
      waste: { duplicateCalls: 0, emptyTail0bCount: 0 },
    },
  });
  assert.equal(JSON.parse(briefOut), null);

  const routeOut = await toolMap.step45_route.handler({
    events: [{ tool: 'workspace_run', receipt: 'SyntaxError: HIDDEN_MARKER' }],
  });
  assert.ok(!routeOut.includes('HIDDEN_MARKER'));
  assert.equal(JSON.parse(routeOut).action, 'check-source');
  assert.equal(JSON.parse(routeOut).blocking, false);

  const measOut = await toolMap.step45_measure.handler({
    taskId: 'T-1',
    digest: 'git:000',
    topic: 'repair',
    baseCalls: 100,
    baseHits: 10,
    baseFailures: 5,
    calls: 200,
    hours: 24,
    hits: 8,
    failures: 8,
    minCalls: 100,
  });
  assert.equal(JSON.parse(measOut).phase, 'compared');
});

test('classifies current workspace receipts without exposing caller-supplied text', async () => {
  for (const [tool, error, category, action] of [
    ['workspace_edit', 'WORKSPACE_EDIT_NOT_FOUND', 'edit-mismatch', 'reread-anchors'],
    ['workspace_edit', 'WORKSPACE_EDIT_ANCHOR_MISMATCH', 'edit-mismatch', 'reread-anchors'],
    ['workspace_write', 'text must be a string', 'arg-error', 'check-schema'],
    ['workspace_read', 'WORKSPACE_NOT_FOUND', 'cwd', 'check-directory'],
    ['workspace_run', 'pass either script or command', 'arg-error', 'check-schema'],
    ['workspace_run', 'WORKSPACE_INPUT_REWRITTEN', 'precheck', 'revise-input'],
    ['workspace_run', 'arbitrary text', 'other', 'inspect-failure'],
    ['workspace_run', 'constructor', 'other', 'inspect-failure'],
  ]) {
    const out = routeAdvice([{ tool, error: error + ': PRIVATE_SENTINEL' }]);
    assert.equal(out.category, category);
    assert.equal(out.action, action);
    assert.ok(!JSON.stringify(out).includes('PRIVATE_SENTINEL'));
  }
  assert.equal(routeAdvice([{ tool: 'workspace_run', error: 'toString' }]).action, 'inspect-failure');
});

test('success clears the streak even when the output quotes an old error', () => {
  const fail = { tool: 'workspace_run', error: 'timeout' };
  const success = { tool: fail.tool, receipt: 'RUN exit=0\nSyntaxError in a log', failed: false };
  const result = routeAdvice([fail, fail, fail, success]);
  assert.equal(result.action, 'continue');
  assert.equal(result.category, null);
  assert.equal(result.streak, 0);
  assert.equal(routeAdvice([fail, fail, { tool: fail.tool, receipt: 'RUN exit=0' }, fail]).streak, 1);
});

test('empty baseline waits for evidence; large finite counters do not overflow', () => {
  const input = {
    taskId: 'trial', digest: 'git:test', topic: 'repair',
    baseCalls: 0, baseHits: 0, baseFailures: 0,
    calls: 1000, hours: 24, hits: 0, failures: 0,
  };
  assert.equal(evaluateMeasure(input).phase, 'observe');
  const huge = {
    ...input, baseCalls: 1e180, calls: 1e180, baseHits: 1e179,
    hits: 1e178, baseFailures: 1e178, failures: 1e178,
  };
  assert.equal(evaluateMeasure(huge).phase, 'compared');
  assert.equal(evaluateMeasure({ ...huge, failures: 1e179 }).safe, false);
});

test('mounting sends no wake-up request to the host', async () => {
  let options;
  const world = STEP45.create();
  await world.start({ pushEvent: async (_, opts) => { options = opts; } });
  assert.deepEqual(options, { deliver: false });
  await world.stop();
});

test('low volume observations cannot promote a candidate and confirmed success clears a stale error', () => {
  const base = { taskId: 'fixture', digest: 'rev', topic: 'edit', baseCalls: 40, baseHits: 4,
    baseFailures: 2, calls: 29, hours: 200, hits: 0, failures: 0, minCalls: 1 };
  assert.equal(evaluateMeasure(base).phase, 'compared');
  assert.equal(evaluateMeasure({ ...base, calls: 30, baseCalls: 29 }).phase, 'compared');
  assert.equal(evaluateMeasure({ ...base, calls: 30 }).phase, 'compared');
  const advice = routeAdvice([{ tool: 'workspace_run', receipt: 'RUN exit=2\nSyntaxError' },
    { tool: 'workspace_run', receipt: 'RUN exit=0\nexample SyntaxError' }]);
  assert.equal(advice.lastFailureCategory, 'syntax');
  assert.equal(advice.category, null);
  assert.equal(advice.streak, 0);
});

const identity = { stream: 'peer-A', model: 'local-A', unit: 'effective_call' };
const windowInput = {
  taskId: 'trial', topic: 'repair', digest: 'git:trial',
  baseCalls: 1000, baseHits: 25, baseFailures: 10, calls: 90, hours: 23.96, hits: 1, failures: 0,
  source: 'trace', overlap: false,
  scope: { ...identity, baseBuild: 'base', build: 'trial' },
  baseScope: { ...identity, build: 'base' }, sampleScope: { ...identity, build: 'trial' },
};

test('the reference uses exact hours OR volume, never certifies live improvement', () => {
  for (const [hours, calls, comparable] of [
    [23.96, 90, false], [23.9999999, 999, false], [24, 1, true], [1, 1000, true],
  ]) {
    const result = evaluateMeasure({ ...windowInput, hours, calls, hits: 0 });
    assert.equal(result.referenceWindow.comparable, comparable);
    assert.equal(result.referenceWindow.thresholdsMet, comparable);
    assert.equal(result.decision, 'descriptive_only');
    assert.equal(result.requiresHumanReview, false);
    assert.equal(result.onlineVerified, false);
    assert.equal(result.window.met, null);
  }
});

test('a different stream, model, build or unit cannot fill the target window', () => {
  for (const mismatch of [{ stream: 'main' }, { model: 'local-B' }, { build: 'stale' }, { unit: 'event' }]) {
    const sampleScope = { ...windowInput.sampleScope, ...mismatch };
    const out = evaluateMeasure({ ...windowInput, sampleScope, calls: 2000, hours: 72 });
    assert.equal(out.referenceWindow.thresholdsMet, true);
    assert.equal(out.referenceWindow.comparable, false);
    assert.equal(out.decision, 'incomparable_scope');
    assert.equal(out.improved, null);
    assert.equal(out.safe, null);
  }
  const noBaseline = evaluateMeasure({ ...windowInput, baseScope: undefined, hours: 48 });
  assert.equal(noBaseline.scopeStatus, 'incomplete');
  assert.equal(noBaseline.referenceWindow.comparable, false);
  for (const patch of [{ calls: 0, hits: 0 }, { baseCalls: 0, baseHits: 0, baseFailures: 0 }]) {
    const out = evaluateMeasure({ ...windowInput, ...patch, hours: 30 });
    assert.equal(out.phase, 'observe');
    assert.equal(out.referenceWindow.comparable, false);
    assert.ok(out.referenceWindow.limitations.includes('empty_window'));
  }
});

test('unknown provenance, overlapping changes and approximate counts stay descriptive', () => {
  for (const patch of [
    { source: 'synthetic' }, { source: 'model' }, { source: 'estimate' }, { source: undefined },
    { overlap: true }, { overlap: undefined }, { calls: 90.5 },
  ]) {
    const result = evaluateMeasure({ ...windowInput, hours: 24, ...patch });
    assert.equal(result.phase, 'compared');
    assert.equal(result.referenceWindow.comparable, false);
    assert.equal(result.referenceWindow.thresholdsMet, true);
    assert.ok(result.referenceWindow.limitations.length);
    assert.equal(result.onlineVerified, false);
  }
});

test('explicit local markers remain separate from reference comparability and action choice', async () => {
  const cfg = { minCalls: 1000, minHours: 24, minFloor: 30, policy: 'both' };
  const measure = STEP45.create({ cfg }).tools().find(t => t.name === 'step45_measure');
  const args = { ...windowInput, hours: 24 };
  for (const [patch, met] of [[{}, false], [{ policy: 'either' }, true], [{ calls: 20, policy: 'either' }, false]]) {
    const out = JSON.parse(await measure.handler({ ...args, ...patch }));
    assert.equal(out.window.met, met);
    assert.equal(out.referenceWindow.comparable, true);
    assert.equal(out.phase, 'compared');
  }
  assert.throws(() => STEP45.preflight({ cfg: { minFloor: -1 } }), /threshold/);
  assert.throws(() => STEP45.create({ cfg: { policy: 'force' } }), /policy/);
});

test('status of the latest event survives stale failure or cancellation without blocking', () => {
  const result = routeAdvice([
    { tool: 'workspace_run', cancelled: true },
    { tool: 'workspace_run', receipt: 'RUN exit=1\nSyntaxError' },
    { tool: 'workspace_run', receipt: 'RUN bg id=42', ok: true },
  ]);
  assert.equal(result.action, 'pending');
  assert.equal(result.lastEventState, 'pending');
  assert.equal(result.lastFailureCategory, 'syntax');
  assert.equal(result.streak, 0);
  assert.equal(result.blocking, false);
  const unknown = routeAdvice([{ tool: 'coodock_use', receipt: '{"outcome":"unknown"}', failed: false }]);
  assert.equal(unknown.lastEventState, 'unknown');
});
