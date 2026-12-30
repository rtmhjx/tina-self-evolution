import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewStep4 } from 'cortico-self-evo/review';
import legacy from '../../cortico-world-step45-advisory/src/index.mjs';

const old = {
  taskId: 'trial', digest: 'B', topic: 'repair',
  baseCalls: 1000, baseHits: 80, baseFailures: 20,
  calls: 1000, hours: 1, hits: 60, failures: 20,
};
const common = { stream: 'worker', model: 'engine', unit: 'effective_call' };
const metrics = {
  ...old, source: 'trace', overlap: false,
  scope: { ...common, baseBuild: 'A', build: 'B' },
  baseScope: { ...common, build: 'A' },
  sampleScope: { ...common, build: 'B' },
};
const strict = { requireScope: true };
const measure = delta => reviewStep4({ op: 'measure', metrics: { ...metrics, ...delta } }, strict);

test('synchronous scoped review accepts only comparable measurements', () => {
  const request = { op: 'measure', metrics: old };
  assert.equal(reviewStep4(request).legacy, true);
  assert.equal(reviewStep4(request, strict).decision, 'incomparable_scope');
  assert.equal(measure({}).phase, 'request-review');
  assert.equal(measure({ failures: 21 }).phase, 'withdraw');
  for (const change of [
    { calls: 999, hours: 23.99999 }, { sampleScope: { ...metrics.sampleScope, stream: 'other' } },
    { overlap: true }, { source: 'synthetic' }, { source: undefined },
    { baseScope: { ...metrics.baseScope, build: 'other' } },
  ]) {
    const result = measure(change);
    assert.equal(result.phase, 'observe');
    assert.equal(result.improved, null);
    assert.equal(result.referenceWindow.comparable, false);
  }
  assert.throws(() => measure({ requireScope: false }), /unsupported metrics/);
  assert.throws(() => reviewStep4({ op: 'replay' }), /unsupported op/);
  assert.throws(() => reviewStep4({ op: 'ablate' }), /unsupported op/);
});

test('legacy tools retain descriptive comparisons and their original routing', async () => {
  const tools = legacy.create().tools();
  const prior = async (name, args) => JSON.parse(await tools.find(t => t.name === name).handler(args));
  const stats = {
    summary: { totalCalls: 12, realFailedCalls: 1 },
    repairLoop: { callsInLoops: 4 }, waste: { duplicateCalls: 3, emptyTail0bCount: 1 },
  };
  const brief = reviewStep4({ op: 'brief', stats });
  assert.deepEqual(brief.candidates, (await prior('step45_brief', { stats })).candidates);
  const events = Array(3).fill({ tool: 'workspace_run', receipt: 'RUN exit=1' });
  assert.equal((await prior('step45_route', { events })).action, 'inspect-failure');
  assert.equal(reviewStep4({ op: 'route', events }).action, 'stop-and-diagnose');
  for (const row of [metrics, { ...metrics, hours: 23.96, calls: 999 }, { ...metrics, source: 'synthetic' }]) {
    const before = await prior('step45_measure', row);
    const now = measure(row);
    assert.equal(before.phase, 'compared');
    assert.equal(before.decision, 'descriptive_only');
    assert.deepEqual(now.referenceWindow, before.referenceWindow);
    assert.equal(now.phase, now.referenceWindow.comparable ? 'request-review' : 'observe');
  }
});

test('review CLI takes a file or stdin, ignores replay defaults and creates no artifacts', t => {
  const root = mkdtempSync(join(tmpdir(), 'review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL('../bin/self-evo.mjs', import.meta.url));
  const request = { op: 'measure', metrics: old };
  const input = JSON.stringify(request);
  const file = join(root, 'request.json');
  writeFileSync(file, input);
  const run = (args, stdin = input) => spawnSync(process.execPath, [entry, 'review', '--json', ...args], {
    cwd: root, env: { ...process.env, SELF_EVO_INPUT: file }, input: stdin, encoding: 'utf8',
  });
  for (const path of [file, '-']) {
    const result = run(['--input', path, '--require-scope']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), reviewStep4(request, strict));
  }
  for (const args of [[], ['--input', '-', '--require-scop'], ['--input', '-', '--out', 'unused'], ['-i', '-', '-i', '-']]) {
    assert.equal(run(args).status, 2);
  }
  const invalid = run(['-i', '-'], '{"hidden_value":');
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /hidden_value/);
  assert.deepEqual(readdirSync(root), ['request.json']);
});
