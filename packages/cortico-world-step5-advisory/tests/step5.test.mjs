import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import STEP5, {
  ablate,
  ablateTools,
  scoreEvidence,
  isFailedReceipt,
  kahanSum,
  replay,
  scoreReplayCase,
} from '../src/index.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = join(TEST_DIR, '..');

test('manifest, defaults, describe.json and ENV_PROMPT.md stay aligned', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));
  const desc = JSON.parse(readFileSync(join(PKG_DIR, 'describe.json'), 'utf8'));
  const envPrompt = readFileSync(join(PKG_DIR, 'src', 'ENV_PROMPT.md'), 'utf8');

  assert.equal(pkg.name, 'cortico-world-step5-advisory');
  assert.equal(pkg.version, '4.1.0');
  assert.equal(pkg.license, '(AGPL-3.0-only OR LicenseRef-rtmhjx-Commercial)');
  assert.equal(pkg.author, 'Coopanion Self Evolution');
  assert.deepEqual(pkg.cortico, {
    kind: 'world',
    api: 6,
    displayName: 'Step 5 Advisory',
    tags: ['diagnostics'],
    describe: 'describe.json',
  });
  assert.equal(STEP5.id, 'step5');
  assert.deepEqual(STEP5.defaults(), { enabled: false, maxToolCases: null });
  assert.deepEqual(desc.tools, STEP5.describe.tools);
  assert.deepEqual(desc.events, STEP5.describe.events);
  assert.equal(desc.prompts[0].key, 'worlds.step5.envPrompt');
  assert.equal(desc.prompts[0].content, envPrompt);
  for (const t of desc.tools) {
    assert.deepEqual(t.tags, ['read']);
  }
});

test('ablate normalizes CRLF/CR to LF, returns extended metadata, and supports numeric limit', () => {
  const lf = ['header line', '规则二：严禁回显 🧪', 'footer'];
  const crlf = ['header line\r', '规则二：严禁回显 🧪\r', 'footer\r'];

  const rLf = ablate(lf, 1);
  const rCrlf = ablate(crlf, 1, { normalizeEol: true });
  const rRaw = ablate(crlf, 1, { normalizeEol: false });

  assert.equal(rLf.removedIndex, 1);
  assert.equal(rLf.sha256, rCrlf.sha256);
  assert.notEqual(rLf.sha256, rRaw.sha256);
  assert.equal(rLf.netCharsSaved, rLf.beforeChars - rLf.afterChars);
  assert.equal(rLf.afterUtf8Bytes, Buffer.byteLength(rLf.prefix, 'utf8'));

  // Backward-compatible numeric 3rd arg as limit
  const exact = ablate(lf, 1, rLf.afterChars);
  assert.equal(exact.sha256, rLf.sha256);
  assert.throws(() => ablate(lf, 1, rLf.afterChars - 1), /prefix budget/);

  // UTF-8 byte count differs from UTF-16 length on CJK + emoji lines
  const keptUnicode = ablate(lf, 0);
  assert.ok(keptUnicode.afterUtf8Bytes > keptUnicode.afterChars);

  // Does not mutate caller array
  assert.deepEqual(lf, ['header line', '规则二：严禁回显 🧪', 'footer']);
  assert.deepEqual(crlf, ['header line\r', '规则二：严禁回显 🧪\r', 'footer\r']);

  // Rejects invalid index and options
  assert.throws(() => ablate(lf, -1), RangeError);
  assert.throws(() => ablate(lf, 3), RangeError);
  assert.throws(() => ablate(lf, 0, { limit: -1 }), TypeError);
  assert.throws(() => ablate(lf, 0, { normalizeEol: 'yes' }), TypeError);
});

test('replay rejects null tokens by default and separates coverage when allowNullTokens=true', () => {
  const cases = ['c1', 'c2', 'c3'];
  const adapters = {
    a: (id) => (id === 'c2' ? [true, null, 120, 1] : [true, 100, 80, 1]),
  };

  assert.throws(
    () => replay(cases, adapters),
    /adapter "a" on case "c2": tokens is null/,
  );

  const out = replay(cases, adapters, { allowNullTokens: true });
  assert.equal(out.a.passed, 3);
  assert.equal(out.a.tokens, 200);
  assert.equal(out.a.tokenCoveredCases, 2);
  assert.equal(out.a.missingTokenCases, 1);
  assert.equal(out.a.totalCases, 3);
  const missing = replay(['a'], {
    absent: () => ({ passed: true, inputTokens: null, outputTokens: null, ms: 1, rounds: 1 }),
    zero: () => ({ passed: true, inputTokens: 0, outputTokens: 0, ms: 1, rounds: 1 }),
  }, { allowNullTokens: true });
  for (const key of ['tokens', 'inputTokens', 'outputTokens']) {
    assert.equal(missing.absent[key], null);
    assert.equal(missing.zero[key], 0);
  }
});

test('replay aggregates optional inputTokens/outputTokens and promptCharsSaved estimate', () => {
  const out = replay(
    ['e1', 'e2'],
    {
      cand: (id) =>
        id === 'e1'
          ? { passed: true, inputTokens: 1000, outputTokens: 200, ms: 500, rounds: 2 }
          : { passed: true, inputTokens: 1500, outputTokens: 300, ms: 700, rounds: 3 },
    },
    { promptCharsSaved: 42 },
  );
  assert.equal(out.cand.tokens, 3000);
  assert.equal(out.cand.inputTokens, 2500);
  assert.equal(out.cand.outputTokens, 500);
  assert.equal(out.cand.inputTokenCoveredCases, 2);
  assert.equal(out.cand.outputTokenCoveredCases, 2);
  assert.equal(out.cand.estimatedPromptCharsSaved, 210);
});

test('replay emits context-rich TypeError with adapterName and caseId', () => {
  assert.throws(
    () => replay(['c1', 'c2'], { partial_adapter: (id) => (id === 'c1' ? [true, 10, 10, 1] : undefined) }),
    (err) => err instanceof TypeError && err.message.includes('partial_adapter') && err.message.includes('c2'),
  );
  assert.throws(
    () => replay(['c1'], { bad_adapter: () => [true, Number.NaN, 10, 1] }),
    (err) => err instanceof TypeError && err.message.includes('bad_adapter') && err.message.includes('c1'),
  );
  assert.throws(
    () => replay(['c1'], { tuple_adapter: () => [true, 10, 10] }),
    (err) => err instanceof TypeError && err.message.includes('tuple_adapter') && err.message.includes('c1'),
  );
});

test('scoreReplayCase handles workspace success headers, real failure headers, and probeExitAsPass', () => {
  assert.equal(isFailedReceipt('RUN exit=0 (12ms, 2KB)\nTraceback'), false);
  assert.equal(isFailedReceipt('RUN exit=SIGKILL (5s)'), true);
  assert.equal(isFailedReceipt('RUN steps 2/3 ok, 1 failed (1s)'), true);
  assert.equal(isFailedReceipt('JOB j1 done exit=0 (2.1s, 1KB)'), false);
  assert.equal(isFailedReceipt('JOB j1 done exit=2 (2.1s, 1KB)'), true);

  assert.equal(scoreReplayCase({ receipt: 'READ file.mjs L1-10' }), true);
  assert.equal(scoreReplayCase({ receipt: 'WRITE out.mjs (100B, created)' }), true);
  assert.equal(scoreReplayCase({ receipt: 'EDIT file.mjs (1 replacement)' }), true);
  assert.equal(scoreReplayCase({ receipt: 'SEARCH 3 hits' }), true);
  assert.equal(scoreReplayCase({ receipt: 'JOB j1 done exit=0 (3s, 2KB)' }), true);
  assert.equal(scoreReplayCase({ receipt: 'RUN exit=0 (10ms)\nSyntaxError in stdout' }), true);
  assert.equal(scoreReplayCase({ receipt: 'RUN exit=1', isProbeExit: true }), false);
  assert.equal(scoreReplayCase({ receipt: 'RUN exit=1', isProbeExit: true }, { probeExitAsPass: true }), true);
  assert.equal(scoreReplayCase({ receipt: 'RUN steps 2/3 ok, 1 failed', ok: true }), false);
});

test('Kahan summation eliminates order drift and paired matrix tracks regressions/recoveries', () => {
  const vals = [1e10, 1, -1e10, 1e-6, 1e-6, 1e-6];
  assert.equal(kahanSum(vals), kahanSum([...vals].reverse()));

  const cases = ['c1', 'c2', 'c3', 'c4', 'c5'];
  const out = replay(
    cases,
    {
      base: (id) => ({ passed: id === 'c1' || id === 'c2' || id === 'c3', tokens: 10, ms: 100, rounds: 1 / 3 }),
      cand: (id) => ({ passed: id === 'c1' || id === 'c2' || id === 'c4', tokens: 8, ms: 80, rounds: 1 / 3 }),
    },
    { baseline: 'base' },
  );
  assert.equal(out.base.paired, undefined);
  assert.deepEqual(out.cand.paired, {
    regressions: 1,
    recoveries: 1,
    bothPassed: 2,
    bothFailed: 1,
    netPassedDelta: 0,
  });
  assert.throws(() => replay(cases, { base: () => [true, 1, 1, 1] }, { baseline: 'missing' }), TypeError);
});

test('legacy maxToolCases is accepted as an explicit budget for one instance', async () => {
  const world = STEP5.create({ cfg: { ...STEP5.defaults(), maxToolCases: 500 } });
  const replayTool = world.tools().find((t) => t.name === 'step5_replay');
  const ablateTool = world.tools().find((t) => t.name === 'step5_ablate');

  const abRes = JSON.parse(await ablateTool.handler({ lines: ['a\r', 'b\r', 'c\r'], index: 1 }));
  assert.equal(abRes.prefix, 'a\nc');
  assert.equal(abRes.removedIndex, 1);

  const cases501 = Array.from({ length: 501 }, (_, i) => `c-${i}`);
  const obs501 = { a: Object.fromEntries(cases501.map((id) => [id, [true, 1, 1, 1]])) };
  await assert.rejects(
    () => replayTool.handler({ cases: cases501, observations: obs501 }),
    (err) => err instanceof RangeError && err.message.includes('500'),
  );

  assert.equal(replayTool.parameters.properties.cases.maxItems, 500);
  const unbounded = STEP5.create().tools().find(t => t.name === 'step5_replay');
  assert.equal(unbounded.parameters.properties.cases.maxItems, undefined);
  const result = JSON.parse(await unbounded.handler({ cases: cases501, observations: obs501 }));
  assert.equal(result.a.totalCases, 501);
  const cases500 = cases501.slice(0, 500);
  const obs500 = { a: Object.fromEntries(cases500.map((id) => [id, [true, 1, 1, 1]])) };
  const ok500 = JSON.parse(await replayTool.handler({ cases: cases500, observations: obs500 }));
  assert.equal(ok500.a.totalCases, 500);
});

test('synthetic fixture retains the original paired counts and cost totals', () => {
  const fixture = JSON.parse(
    readFileSync(join(TEST_DIR, 'fixtures', 'paired_episodes_30.json'), 'utf8'),
  );
  assert.equal(fixture.cases.length, 30);
  const adapters = {};
  for (const [name, table] of Object.entries(fixture.observations)) {
    adapters[name] = (id) => table[id];
  }
  const out = replay(fixture.cases, adapters, { baseline: fixture.baseline, source: fixture.source });
  assert.equal(out.candidate.sources.synthetic, 30);
  assert.equal(out.candidate.onlineVerified, false);
  assert.equal(out.baseline.inputTokenCoveredCases, 30);
  assert.equal(out.baseline.outputTokenCoveredCases, 30);
  assert.equal(out.candidate.inputTokenCoveredCases, 30);
  assert.equal(out.candidate.outputTokenCoveredCases, 30);
  assert.equal(out.candidate.missingTokenCases, 0);
  assert.equal(out.candidate.paired.regressions, 0);
  assert.equal(out.candidate.paired.recoveries, 2);
  assert.equal(out.candidate.paired.bothPassed, 27);
  assert.equal(out.candidate.paired.bothFailed, 1);
  assert.equal(out.candidate.paired.netPassedDelta, 2);
  assert.ok(out.candidate.tokens < out.baseline.tokens);
  assert.ok(out.candidate.ms < out.baseline.ms);
  assert.ok(out.candidate.rounds < out.baseline.rounds);
});

test('beta.2 fixes: envPromptVars, ConfigGroup schema, __proto__ adapter, eager maxToolCases, conservative fallback', async () => {
  const world = STEP5.create({ cfg: STEP5.defaults() });
  assert.deepEqual(world.envPromptVars(), {});
  assert.deepEqual(world.preflight(), { ok: true });

  const ui = world.webUi();
  assert.equal(ui.config.length, 1);
  assert.equal(ui.config[0].id, 'step5-limits');
  assert.equal(ui.config[0].owner, 'world:step5');
  assert.equal(ui.config[0].schema.properties['worlds.step5.maxToolCases'].type, 'integer');
  assert.equal(ui.config[0].schema.properties['worlds.step5.maxToolCases'].nullable, true);

  // P2-1: __proto__ adapter key safety
  const protoObs = JSON.parse('{"__proto__":{"c1":[true,10,20,1]},"cand":{"c1":[false,5,10,1]}}');
  const protoAdapters = Object.create(null);
  protoAdapters['__proto__'] = (id) => protoObs['__proto__'][id];
  protoAdapters.cand = (id) => protoObs.cand[id];
  const protoOut = replay(['c1'], protoAdapters, { baseline: '__proto__' });
  assert.equal(Object.getPrototypeOf(protoOut), null);
  assert.equal(protoOut['__proto__'].passed, 1);
  assert.equal(protoOut.cand.paired.regressions, 1);

  const replayTool = world.tools().find((t) => t.name === 'step5_replay');
  const toolProto = JSON.parse(await replayTool.handler({ cases: ['c1'], observations: protoObs, baseline: '__proto__' }));
  assert.equal(toolProto['__proto__'].passed, 1);
  assert.equal(toolProto.cand.paired.regressions, 1);

  // P2-2: eager maxToolCases validation
  assert.throws(() => STEP5.create({ cfg: { enabled: false, maxToolCases: 0 } }), TypeError);
  assert.throws(() => STEP5.create({ cfg: { enabled: false, maxToolCases: -5 } }), TypeError);
  assert.throws(() => STEP5.create({ cfg: { enabled: false, maxToolCases: 1.5 } }), TypeError);

  // P2-3: conservative scoreReplayCase fallback
  assert.equal(scoreReplayCase({ receipt: 'some unknown receipt line' }), false);
});
test('ablation projects schemas, keeps order and discards handlers and private state', async () => {
  const world = STEP5.create();
  const tool = world.tools().find(t => t.name === 'step5_ablate');
  const specs = world.tools().map(t => ({ ...t, localState: 'LOCAL_MARKER' }));
  const direct = ablateTools(specs, 1);
  assert.equal(direct.removedTool, 'step5_replay');
  assert.equal(direct.beforeTools, 2);
  assert.equal(direct.afterTools, 1);
  assert.equal(direct.afterUtf8Bytes, Buffer.byteLength(JSON.stringify(direct.tools)));
  assert.equal(direct.netCharsSaved, direct.beforeChars - direct.afterChars);
  assert.deepEqual(Object.keys(direct.tools[0]), ['name', 'description', 'parameters']);
  assert.ok(!JSON.stringify(direct).includes('LOCAL_MARKER'));
  direct.tools[0].parameters.type = 'changed';
  assert.equal(specs[0].parameters.type, 'object');
  const compact = JSON.parse(await tool.handler({ tools: specs, index: 1 }));
  assert.equal(compact.sha256, direct.sha256);
  assert.equal(compact.tools, undefined);
  const full = JSON.parse(await tool.handler({ tools: specs, index: 1, includeCandidate: true }));
  assert.equal(full.tools[0].name, 'step5_ablate');
  assert.equal(full.onlineVerified, false);
  assert.equal(specs.length, 2);
  assert.throws(() => ablateTools([specs[0], specs[0]], 0), /unique/);
  assert.throws(() => ablateTools(specs, 1, { limit: 1 }), /budget/);
  await assert.rejects(tool.handler({ lines: ['x'], tools: specs, index: 0 }), /exactly one/);
  await assert.rejects(tool.handler({ index: 0 }), /exactly one/);
  const lines = ['保留 🧪', 'remove'];
  assert.equal(JSON.parse(await tool.handler({ lines, index: 1 })).prefix, lines[0]);
  const summarized = JSON.parse(await tool.handler({ lines, index: 1, includeCandidate: false }));
  assert.equal(summarized.prefix, undefined);
  assert.equal(summarized.sha256, ablate(lines, 1).sha256);
  assert.equal(summarized.afterUtf8Bytes, Buffer.byteLength(lines[0]));
});

test('queued, cancelled, unknown and self-reported events have distinct evidence', () => {
  for (const receipt of ['RUN bg id=j7', 'SEARCH bg id=j8', 'JOB j7 running (timeout 0s)', '{"phase":"queued"}']) {
    const ev = scoreEvidence({ receipt, ok: true, passed: true });
    assert.equal(ev.passed, null);
    assert.equal(ev.state, 'pending');
    assert.equal(ev.onlineVerified, false);
  }
  assert.equal(scoreEvidence({ receipt: 'JOB j7 done exit=null' }).passed, null);
  assert.equal(scoreEvidence({ receipt: 'RUN exit=0', phase: 'cancelled' }).passed, null);
  assert.equal(scoreEvidence({ receipt: 'RUN exit=1', isProbeExit: true }, { probeExitAsPass: true }).basis, 'probe_policy');
  assert.equal(scoreEvidence({ tool: 'cua_act', receipt: 'RUN exit=1', isProbeExit: true }, { probeExitAsPass: true }).passed, null);
  assert.equal(scoreEvidence({ cancelled: true, isProbeExit: true }, { probeExitAsPass: true }).passed, null);
  assert.equal(scoreEvidence({ failed: false }).passed, null);
  assert.equal(scoreEvidence({ passed: null, receipt: 'RUN exit=0' }).passed, null);
  assert.equal(scoreEvidence({ ok: true }).passed, null);
  const claim = scoreEvidence({ passed: true, source: 'model' });
  assert.equal(claim.basis, 'reported');
  assert.equal(claim.source, 'model');
  assert.equal(claim.onlineVerified, false);
});

test('paired outcomes and costs use only resolved cases with matching token coverage', () => {
  const costs = { ms: 40, rounds: 3, tokens: 80 };
  const base = [[true, 100, 50, 4], [false, 50, 60, 3], [true, 60, 55, 2], [null, 2, 2, 1]];
  const testCases = ['a', 'b', 'c', 'd'];
  const candidate = [
    { ...costs, passed: true, source: 'model' },
    { ...costs, receipt: 'RUN exit=0', tokens: null },
    { ...costs, receipt: { phase: 'queued', outcome: 'pending' }, passed: true },
    { ...costs, passed: false },
  ];
  const out = replay(testCases, {
    base: id => base[testCases.indexOf(id)],
    reduced: id => candidate[testCases.indexOf(id)],
  }, { source: 'synthetic', baseline: 'base', allowNullTokens: true, promptCharsSaved: 10 });
  const r = out.reduced;
  assert.equal(r.unknownCases, 1);
  assert.equal(r.resolvedCases, 3);
  assert.equal(r.failed, 1);
  assert.deepEqual(r.paired, { regressions: 0, recoveries: 1, bothPassed: 1, bothFailed: 0, netPassedDelta: 1 });
  assert.deepEqual(r.pairedCosts, { resolvedPairs: 2, unresolvedPairs: 2, tokenPairs: 1, tokenDelta: -20, msDelta: -30, roundDelta: -1 });
  assert.deepEqual(r.bothPassedCosts, { pairs: 1, tokenPairs: 1, tokenDelta: -20, msDelta: -10, roundDelta: -1 });
  assert.deepEqual(r.pairedCoverage, { mixedSourcePairs: 1, receiptPairs: 0 });
  assert.equal(r.sources.synthetic, 3);
  assert.equal(r.sources.model, 1);
  assert.equal(r.estimatedPromptCharsSaved, 120);
  assert.equal(r.promptEstimateBasis, 'provided_chars_per_round');
  assert.equal(r.onlineVerified, false);
});

test('a cheaper failure cannot masquerade as savings on completed cases', () => {
  const result = replay(['pass', 'fail'], {
    base: () => [true, 100, 100, 2],
    candidate: id => id === 'pass' ? [true, 120, 150, 3] : [false, 1, 2, 1],
  }, { baseline: 'base' }).candidate;
  assert.equal(result.paired.regressions, 1);
  assert.equal(result.pairedCosts.tokenDelta, -79);
  assert.equal(result.bothPassedCosts.tokenDelta, 20);
  assert.equal(result.bothPassedCosts.msDelta, 50);
});

test('absent pairs have null deltas and invalid inputs never serialize as fabricated zero costs', () => {
  const out = replay(['a'], { base: () => [null, 20, 2, 1], test: () => [false, 10, 1, 1] }, { baseline: 'base' });
  assert.equal(out.test.pairedCosts.tokenDelta, null);
  assert.equal(out.test.pairedCosts.msDelta, null);
  assert.equal(out.test.pairedCosts.roundDelta, null);
  assert.throws(() => replay(['a'], {}), /adapter/);
  assert.throws(() => replay(['a'], { bad: () => ({ receipt: 'RUN exit=0', passed: 'yes' }) }), /invalid passed/);
  assert.throws(() => replay(['a', 'b'], { bad: () => [true, 1e308, 1, 1] }), /finite range/);
  assert.throws(() => replay(['a'], { bad: () => [true, 1, 1, 2] }, { promptCharsSaved: 1e308 }), /finite range/);
});

test('UI language and model language are independent and mounting is silent', async () => {
  let language = 'en';
  const world = STEP5.create({ modelLanguage: () => language });
  assert.match(world.webUi('zh').config[0].schema.description, /删减/);
  assert.match(readFileSync(world.webUi('zh').promptDocs[0].path, 'utf8'), /matching cases/);
  language = 'zh';
  assert.match(readFileSync(world.webUi('en').promptDocs[0].path, 'utf8'), /删减/);
  let options;
  await world.start({ pushEvent: async (_, opts) => { options = opts; } });
  assert.deepEqual(options, { deliver: false });
  await world.stop();
});

test('previews, running jobs and cancellations cannot improve paired results', () => {
  const records = [
    { dryRun: true, passed: true },
    { doneReason: 'action_planned', passed: true },
    { tool: 'workspace_run', receipt: { cancelled: true, text: 'RUN exit=0' } },
    { tool: 'workspace_run', receipt: { running: true, text: 'RUN exit=0' } },
    { receipt: JSON.stringify({ cancelled: true }), passed: true },
    { dryRun: true, receipt: { phase: 'completed', outcome: 'succeeded' } },
  ];
  const ids = records.map((_, i) => String(i));
  const { trial } = replay(ids, {
    base: () => [true, 100, 50, 2],
    trial: id => ({ ...records[Number(id)], tokens: 1, ms: 2, rounds: 1 }),
  }, { baseline: 'base' });
  assert.equal(trial.unknownCases, records.length);
  assert.equal(trial.passed, 0);
  assert.equal(trial.pairedCosts.resolvedPairs, 0);
  assert.equal(trial.bothPassedCosts.pairs, 0);
  assert.equal(scoreEvidence(records[2]).state, 'cancelled');
  assert.equal(scoreEvidence(records[3]).state, 'pending');
  const outer = { phase: 'completed', outcome: 'succeeded', receipt: { cancelled: true } };
  assert.equal(scoreEvidence(outer).state, 'succeeded');
});
