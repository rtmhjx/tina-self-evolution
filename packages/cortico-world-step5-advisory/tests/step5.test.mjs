import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import STEP5, {
  ablate,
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
  assert.equal(pkg.version, '0.1.0-beta.2.tina.0');
  assert.equal(pkg.license, '(AGPL-3.0-only OR LicenseRef-rtmhjx-Commercial)');
  assert.equal(pkg.author, 'Coopanion Self Evolution');
  assert.deepEqual(pkg.cortico, {
    kind: 'world',
    api: 6,
    displayName: 'Step 5 Advisory',
    tags: [],
    describe: 'describe.json',
  });
  assert.equal(STEP5.id, 'step5');
  assert.deepEqual(STEP5.defaults(), { enabled: false, maxToolCases: 500 });
  assert.deepEqual(desc.tools, STEP5.describe.tools);
  assert.deepEqual(desc.events, STEP5.describe.events);
  assert.equal(desc.prompts[0].key, 'worlds.step5.envPrompt');
  assert.equal(desc.prompts[0].content, envPrompt);
  for (const t of desc.tools) {
    assert.deepEqual(t.tags, ['read']);
  }
});

test('Gap 4: ablate normalizes CRLF/CR to LF, returns extended metadata, and supports numeric limit', () => {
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

test('Gap 1: replay rejects null tokens by default and separates coverage when allowNullTokens=true', () => {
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
});

test('Gap 2: replay aggregates optional inputTokens/outputTokens and promptCharsSaved estimate', () => {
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

test('Gap 3: replay emits context-rich TypeError with adapterName and caseId', () => {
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

test('Gap 5: scoreReplayCase handles workspace success headers, real failure headers, and probeExitAsPass', () => {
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

test('Gap 6: Kahan summation eliminates order drift and paired matrix tracks regressions/recoveries', () => {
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

test('Gap 7: step5_replay tool handler enforces maxToolCases (default 500) and guides bulk runs to ESM import', async () => {
  const world = STEP5.create({ cfg: STEP5.defaults() });
  const replayTool = world.tools().find((t) => t.name === 'step5_replay');
  const ablateTool = world.tools().find((t) => t.name === 'step5_ablate');

  const abRes = JSON.parse(await ablateTool.handler({ lines: ['a\r', 'b\r', 'c\r'], index: 1 }));
  assert.equal(abRes.prefix, 'a\nc');
  assert.equal(abRes.removedIndex, 1);

  const cases501 = Array.from({ length: 501 }, (_, i) => `c-${i}`);
  const obs501 = { a: Object.fromEntries(cases501.map((id) => [id, [true, 1, 1, 1]])) };
  await assert.rejects(
    () => replayTool.handler({ cases: cases501, observations: obs501 }),
    (err) => err instanceof RangeError && err.message.includes('500') && err.message.includes("import { replay } from 'cortico-world-step5-advisory'"),
  );

  const cases500 = cases501.slice(0, 500);
  const obs500 = { a: Object.fromEntries(cases500.map((id) => [id, [true, 1, 1, 1]])) };
  const ok500 = JSON.parse(await replayTool.handler({ cases: cases500, observations: obs500 }));
  assert.equal(ok500.a.totalCases, 500);
});

test('Frozen paired fixture (30 multi-turn episodes): regressions === 0 gate', () => {
  const fixture = JSON.parse(
    readFileSync(join(TEST_DIR, 'fixtures', 'paired_episodes_30.json'), 'utf8'),
  );
  assert.ok(fixture.cases.length >= 25);
  const adapters = {};
  for (const [name, table] of Object.entries(fixture.observations)) {
    adapters[name] = (id) => table[id];
  }
  const out = replay(fixture.cases, adapters, { baseline: fixture.baseline });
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