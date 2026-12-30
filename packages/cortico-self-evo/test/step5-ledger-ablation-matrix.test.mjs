import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SWAP_PROFILES,
  EvoLedger,
  ReflexStore,
  buildCandidateFromProposal,
  canonicalCatalogHash,
  evaluateTrial,
  exportLedgerJson,
  getTrial,
  listTrials,
  proposeImprovements,
  registerTrial,
  runAblationAudit,
  runModelSwapMatrix,
} from '../src/index.mjs';
import { EvoLedger as SubLedger } from 'cortico-self-evo/ledger';
import { runAblationAudit as subAblate } from 'cortico-self-evo/ablation';
import { runModelSwapMatrix as subMatrix } from 'cortico-self-evo/matrix';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const CLI_PATH = join(PKG_ROOT, 'bin', 'self-evo.mjs');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-step5-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

function buildStep5DiagnosticsFixture(filePath, { includeFoggyStrong = false } = {}) {
  const baseMs = 1_736_000_000_000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const calls = [];
  const usageRows = [];

  const pushCall = (round, tool, args, receipt, failed = false, promptTokens = 32_000 + round * 1000) => {
    calls.push({
      ts: iso(round * 10),
      run: 'syn-step5-run-01',
      round,
      seq: 1,
      resp: `resp-s5-${round}`,
      role: 'main',
      tool,
      args,
      receipt,
      failed,
    });
    usageRows.push({
      ts: iso(round * 10),
      run: 'syn-step5-run-01',
      round,
      model: 'deepseek-flash',
      promptTokens,
    });
  };

  // Rounds 1-38: repeated Shell Gravity read streaks to trigger workspace-shell-gravity-nudge >= 6 times (>= 360 tok)
  for (let r = 1; r <= 38; r++) {
    if (r % 10 === 0) {
      pushCall(r, 'workspace_edit', { path: 'src/mod-1.mjs', edits: [{ at: '1:aa', new: `const v = ${r};` }] }, 'EDIT src/mod-1.mjs (1 replacement)');
    } else if (r % 3 === 0) {
      pushCall(r, 'workspace_run', { script: `grep -rn "route" src/part-${r}.mjs` }, 'RUN exit=0 (5ms, 90B)\nsrc/part.mjs:3');
    } else {
      pushCall(r, 'workspace_run', { script: `head -n ${(r % 5 + 1) * 10} src/mod-${r}.mjs` }, 'RUN exit=0 (4ms, 120B)\nconst ok = 1;');
    }
  }

  // Rounds 39-42: workspace_run wire smell + long wait -> background job empty tail -> wait recovery
  pushCall(39, 'workspace_run', { script: 'systemctl --user is-active$u.service' }, 'RUN exit=1 (8ms, 20B)\nfailed', true);
  pushCall(40, 'workspace_run', { script: 'npm test', wait: 30 }, 'RUN bg id=j-s5-1 (wait=30s elapsed)');
  pushCall(41, 'workspace_job', { action: 'tail', id: 'j-s5-1' }, 'JOB j-s5-1 tail (running, 0B)');
  pushCall(42, 'workspace_job', { action: 'wait', id: 'j-s5-1', wait: 120 }, 'JOB j-s5-1 done exit=0 (12s)');

  // Rounds 43-44: WORKSPACE_NOT_FOUND + directory listing recovery
  pushCall(43, 'workspace_read', { paths: ['src/absent.mjs'] }, '[tool failed] WORKSPACE_NOT_FOUND: src/absent.mjs', true);
  pushCall(44, 'workspace_read', { paths: ['src/'] }, '1:aa|app.mjs');

  if (includeFoggyStrong) {
    pushCall(45, 'workspace_edit', { path: 'src/mod-1.mjs', edits: [{ at: '2:bb', new: 'const ok = 3;' }] }, 'EDIT src/mod-1.mjs (1 replacement)', false, 330_000);
  }

  const diag = {
    kind: 'cortico-diagnostics',
    version: 1,
    exportedAt: iso(300),
    run: { id: 'syn-step5-run-01', taskId: 'case-step5' },
    status: { context: { maxTokens: 350_000 } },
    endpoint: { kind: 'openai-responses-compat', spec: { model: 'deepseek-flash' } },
    toolSchemas: [
      { name: 'read_file', owner: { kind: 'persona' }, parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'grep_files', owner: { kind: 'persona' }, parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
      { name: 'workspace_read', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { paths: { type: 'array' } } } },
      { name: 'workspace_search', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
      { name: 'workspace_edit', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { path: { type: 'string' }, edits: { type: 'array' } } } },
      { name: 'workspace_run', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { script: { type: 'string' } } } },
      { name: 'workspace_job', owner: { kind: 'world', id: 'workspace' }, parameters: { type: 'object', properties: { action: { type: 'string' }, id: { type: 'string' } } } },
    ],
    usage: { rows: usageRows },
    toolcalls: calls,
  };

  writeFileSync(filePath, JSON.stringify(diag, null, 2), 'utf8');
  return filePath;
}

test('subpath exports ./ledger, ./ablation, ./matrix resolve cleanly', () => {
  assert.equal(SubLedger, EvoLedger);
  assert.equal(subAblate, runAblationAudit);
  assert.equal(subMatrix, runModelSwapMatrix);
});

// Uncooled user extension for the proposal, ablation, and rollback paths.
// The bundled catalog has no proactive cards to trim and no preinstalled lock.
const trialCatalog = join(TEST_TMP, 'trial-fixture.json');
const custom = JSON.parse(readFileSync(DEFAULT_CATALOG_PATH, 'utf8'));
custom.reflexes.push({
  id: 'local-read-note', worldId: 'workspace-shell', cooldownRounds: 0,
  triggers: { tools: ['workspace_run'] }, L3: 'Example read note.', L2: 'Read note.',
}, { id: 'local-lock', pinned: true, L3: 'An explicit operator setting.' });
writeFileSync(trialCatalog, JSON.stringify(custom));

test('EvoLedger pre-registers trials, accepts valid proposals, and executes real verified rollback on regression', () => {
  const diagPath = buildStep5DiagnosticsFixture(join(TEST_TMP, 'ledger-diag.json'));
  const dbPath = join(TEST_TMP, 'step5-ledger.sqlite');
  const activeCatalogPath = join(TEST_TMP, 'active-catalog.json');
  const baseObj = JSON.parse(readFileSync(trialCatalog, 'utf8'));
  writeFileSync(activeCatalogPath, JSON.stringify(baseObj, null, 2), 'utf8');

  // 1) Propose -> buildCandidateFromProposal -> registerTrial -> evaluateTrial => ACCEPTED
  const propReport = proposeImprovements({ input: diagPath, catalogPath: trialCatalog });
  const autoProp = propReport.proposals.find((p) => p.guardrails?.offlineTrialAllowed && p.suggestedPatch?.reflexId);
  assert.ok(autoProp, 'expected an offline-only proposal');

  const candidateObj = buildCandidateFromProposal(trialCatalog, autoProp);
  const candidatePath = join(TEST_TMP, 'accepted-candidate.json');
  writeFileSync(candidatePath, JSON.stringify(candidateObj, null, 2), 'utf8');

  const ledger = new EvoLedger(dbPath);
  const walRow = ledger.db.prepare('PRAGMA journal_mode').get();
  assert.equal(String(walRow.journal_mode).toLowerCase(), 'wal');

  const reg = ledger.registerTrial({
    proposal: { id: 'manual-evaluation', target: autoProp.target, recommendedAction: autoProp.recommendedAction },
    baselineCatalogPath: trialCatalog,
    candidateCatalogPath: candidatePath,
    targetCatalogPath: activeCatalogPath,
    prediction: autoProp.prediction,
    rollbackThresholds: autoProp.prediction.rollbackThreshold,
  });
  assert.equal(reg.status, 'registered');
  assert.equal(reg.baselineHash, canonicalCatalogHash(baseObj));
  assert.equal(reg.candidateHash, canonicalCatalogHash(candidateObj));
  assert.notEqual(reg.baselineHash, reg.candidateHash);

  const accepted = ledger.evaluateTrial({ trialId: reg.trialId, inputPath: diagPath });
  assert.equal(accepted.status, 'accepted');
  assert.ok(accepted.measuredDelta.netTokensSaved > 0, `expected net token savings > 0, got ${accepted.measuredDelta.netTokensSaved}`);
  assert.ok(accepted.measuredDelta.salvageDelta >= 0);
  assert.equal(accepted.rollbackEvidence, null);

  // Verify active catalog on disk reflects accepted candidate
  assert.equal(canonicalCatalogHash(JSON.parse(readFileSync(activeCatalogPath, 'utf8'))), reg.candidateHash);

  // 2) Deliberate salvage regression -> REAL SNAPSHOT ROLLBACK to baseline
  const brokenBaselinePath = join(TEST_TMP, 'broken-baseline.json');
  writeFileSync(brokenBaselinePath, JSON.stringify(baseObj, null, 2), 'utf8');
  writeFileSync(activeCatalogPath, JSON.stringify(baseObj, null, 2), 'utf8');

  const aggressiveCandidate = structuredClone(baseObj);
  aggressiveCandidate.reflexes = aggressiveCandidate.reflexes.filter(
    (r) => r.id !== 'builtin-vs-workspace-read-guard' && r.id !== 'workspace-run-wire-fidelity',
  );
  const aggressivePath = join(TEST_TMP, 'aggressive-candidate.json');
  writeFileSync(aggressivePath, JSON.stringify(aggressiveCandidate, null, 2), 'utf8');

  const badReg = ledger.registerTrial({
    proposal: {
      id: 'prop-aggressive-broken-ablation',
      category: 'ablation_experiment',
      recommendedAction: 'retire_candidate',
      target: { reflexId: 'workspace-run-wire-fidelity' },
    },
    syncStore: true,
    baselineCatalogPath: brokenBaselinePath,
    candidateCatalogPath: aggressivePath,
    targetCatalogPath: activeCatalogPath,
    prediction: {
      metric: 'total_est_tokens',
      expectedDeltaPct: -20,
      acceptanceGate: { minTokenReductionPct: 5, maxSalvageDrop: 0, maxGateMissIncrease: 0 },
    },
    rollbackThresholds: { maxSalvageDrop: 0, maxGateMissIncrease: 0, maxLatencyP95Ms: 2.0 },
  });
  assert.equal(badReg.status, 'registered');
  // Confirm activeCatalogPath was staged to candidate before evaluation
  assert.equal(canonicalCatalogHash(JSON.parse(readFileSync(activeCatalogPath, 'utf8'))), badReg.candidateHash);

  const rolledBack = ledger.evaluateTrial({ trialId: badReg.trialId, inputPath: diagPath });
  assert.equal(rolledBack.status, 'rolled_back');
  assert.ok(rolledBack.decisionReasons.some((r) => /salvage_regression/i.test(r)));
  assert.ok(rolledBack.rollbackEvidence);
  assert.equal(rolledBack.rollbackEvidence.verifiedHashMatch, true);
  assert.equal(rolledBack.rollbackEvidence.restoredCatalogHash, badReg.baselineHash);

  // Confirm BOTH target file on disk AND SQLite reflex_items rolled back to exact baseline hash
  assert.equal(canonicalCatalogHash(JSON.parse(readFileSync(activeCatalogPath, 'utf8'))), badReg.baselineHash);
  const storeAfterRollback = new ReflexStore(ledger.db);
  assert.equal(canonicalCatalogHash(storeAfterRollback.listReflexes({ status: null })), badReg.baselineHash);

  // 3) Broken prediction with token bloat + tight latency threshold -> ROLLED BACK
  const bloatedCandidate = structuredClone(baseObj);
  const targetCard = bloatedCandidate.reflexes.find((r) => r.id === 'local-read-note');
  targetCard.cooldownRounds = 0;
  targetCard.L2 = `${targetCard.L2} 请务必牢记详细操作规范并避免重复执行低效命令以保证可观测指标稳定。`;
  const bloatedPath = join(TEST_TMP, 'bloated-candidate.json');
  writeFileSync(bloatedPath, JSON.stringify(bloatedCandidate, null, 2), 'utf8');

  const bloatReg = ledger.registerTrial({
    proposal: {
      id: 'prop-broken-prediction',
      category: 'noisy_reflex_tightening',
      recommendedAction: 'increase_cooldown_or_thin_to_L2',
      target: { reflexId: 'local-read-note' },
    },
    baselineCatalogPath: trialCatalog,
    candidateCatalogPath: bloatedPath,
    prediction: {
      metric: 'reflex_est_tokens',
      expectedDeltaPct: -30,
      acceptanceGate: { minTokenReductionPct: 20, maxSalvageDrop: 0 },
    },
    rollbackThresholds: { maxAddedSessionTokens: 0, maxLatencyP95Ms: 2.0 },
  });
  const bloatEval = ledger.evaluateTrial({ trialId: bloatReg.trialId, inputPath: diagPath });
  assert.equal(bloatEval.status, 'rolled_back');
  assert.ok(bloatEval.decisionReasons.some((r) => /added_tokens_exceeded|target_reflex_reduction_unmet|global_tokens_regressed/i.test(r)));

  const list = ledger.listTrials();
  assert.equal(list.length, 3);
  assert.equal(ledger.getTrial(reg.trialId).status, 'accepted');
  const exported = ledger.exportLedgerJson();
  assert.equal(exported.summary.totalTrials, 3);
  assert.equal(exported.summary.acceptedCount, 1);
  assert.equal(exported.summary.rolledBackCount, 2);
  assert.ok(exported.summary.totalNetTokensSaved > 0);
  ledger.close();

  // Also test standalone functional ledger API against existing DB
  assert.equal(listTrials({ dbPath }).length, 3);
  assert.equal(getTrial(reg.trialId, { dbPath }).status, 'accepted');
  assert.equal(exportLedgerJson({ dbPath }).summary.rolledBackCount, 2);

  const standReg = registerTrial({
    dbPath,
    proposal: { id: 'prop-standalone', recommendedAction: 'thin_to_L1', target: { reflexId: 'workspace-edit-anchor-refresh' } },
    baselineCatalogPath: trialCatalog,
    candidateCatalog: buildCandidateFromProposal(trialCatalog, {
      id: 'prop-standalone',
      recommendedAction: 'thin_to_L1',
      target: { reflexId: 'workspace-edit-anchor-refresh' },
    }),
    prediction: { metric: 'total_est_tokens', acceptanceGate: { minTokenReductionPct: 0, maxSalvageDrop: 0 } },
    rollbackThresholds: { maxLatencyP95Ms: 0.0001 }, // intentional tight threshold to test standalone rollback
  });
  const standEval = evaluateTrial({ dbPath, trialId: standReg.trialId, inputPath: diagPath });
  assert.equal(standEval.status, 'rolled_back');
  assert.ok(standEval.decisionReasons.some((r) => /latency_sla_exceeded/i.test(r)));
});

test('EvoLedger and buildCandidateFromProposal reject auto-ablation or mutation of pinned/noAblate redlines', () => {
  const baseObj = JSON.parse(readFileSync(trialCatalog, 'utf8'));

  assert.throws(
    () => buildCandidateFromProposal(trialCatalog, {
      id: 'prop-redline-attack',
      recommendedAction: 'thin_to_L2',
      target: { reflexId: 'local-lock' },
    }),
    /Redline protection|pinned|noAblate/i,
  );

  assert.throws(
    () => buildCandidateFromProposal(trialCatalog, {
      id: 'prop-redline-guard',
      recommendedAction: 'retire_candidate',
      guardrails: { protectedRedline: true },
      target: { reflexId: 'workspace-edit-anchor-refresh' },
    }),
    /Redline protection/i,
  );

  // Removing or mutating local-lock directly in candidate catalog must be rejected by registerTrial
  const strippedRedline = structuredClone(baseObj);
  strippedRedline.reflexes = strippedRedline.reflexes.filter((r) => r.id !== 'local-lock');
  const ledger = new EvoLedger(':memory:');
  assert.throws(
    () => ledger.registerTrial({
      proposal: { id: 'prop-remove-redline', recommendedAction: 'retire_candidate' },
      baselineCatalog: baseObj,
      candidateCatalog: strippedRedline,
    }),
    /Redline protection/i,
  );

  const alteredRedline = structuredClone(baseObj);
  alteredRedline.reflexes.find((r) => r.id === 'local-lock').L3 = 'weakened';
  assert.throws(
    () => ledger.registerTrial({
      proposal: { id: 'prop-weaken-redline', recommendedAction: 'thin_to_L2' },
      baselineCatalog: baseObj,
      candidateCatalog: alteredRedline,
    }),
    /Redline protection/i,
  );
  ledger.close();
});

test('runAblationAudit computes marginal utility and emits all 5 verdicts with 100% salvage retention', () => {
  const baseMs = 1_736_100_000_000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();

  // Construct synthetic fixture + catalog exercising keep, thin_to_L2, thin_to_L1, retire_candidate, protected_redline
  const customCatalogPath = join(TEST_TMP, 'ablation-catalog.json');
  const customCatalog = {
    schemaVersion: 2,
    reflexes: [
      {
        id: 'card-keep-rescue',
        stage: 'caution',
        worldId: 'workspace-edit',
        cooldownRounds: 1,
        triggers: {
          tools: ['workspace_read'],
          errorCodes: ['WORKSPACE_NOT_FOUND'],
          intentKeywords: ['workspace_read'],
        },
        L3: '读前先确认目录路径是否存在；若报 WORKSPACE_NOT_FOUND 先调用 workspace_read({ "paths": ["."] })。',
        L2: '先确认目录再 workspace_read({ "paths": ["."] })。',
        errorRx: { WORKSPACE_NOT_FOUND: '先列目录核对路径。' },
        avgWasteTokens: 800,
        baseFailPrior: 0.45,
      },
      {
        id: 'card-thin-l2-salvage',
        stage: 'recipe',
        worldId: 'workspace-shell',
        cooldownRounds: 1,
        triggers: {
          tools: ['workspace_job'],
          errorCodes: ['WORKSPACE_JOB_NOT_FOUND'],
          intentKeywords: ['workspace_job'],
          signalGate: { anyOfTools: ['workspace_job'], allowError: true, allowLexical: false },
        },
        L3: '后台作业命令超默认等待时间会自动转入后台执行，请勿频繁循环调用 tail 空轮询造成额外开销，应改用 wait 等待终态返回完整输出摘要并分段读取日志。',
        L2: '后台作业用 wait 等终态，禁循环空 tail。',
        errorRx: { WORKSPACE_JOB_NOT_FOUND: 'Job was not found.' },
        avgWasteTokens: 850,
        baseFailPrior: 0.45,
      },
      {
        id: 'card-thin-l1-noisy',
        stage: 'caution',
        worldId: 'workspace-edit',
        cooldownRounds: 1,
        triggers: {
          tools: ['workspace_edit'],
          errorCodes: ['WORKSPACE_CONFLICT'],
          intentKeywords: ['workspace_edit'],
        },
        L3: '每次编辑前务必仔细核对文件版本以及全段行锚点信息避免任何行号漂移冲突。',
        L2: '编辑前核对行锚点避免冲突。',
        errorRx: { WORKSPACE_CONFLICT: '重读最新锚点后再改。' },
        avgWasteTokens: 780,
        baseFailPrior: 0.40,
      },
      {
        id: 'card-retire-deadweight',
        stage: 'caution',
        worldId: 'workspace-shell',
        cooldownRounds: 1,
        triggers: {
          tools: ['workspace_run'],
          intentKeywords: ['workspace_run'],
        },
        L3: '执行命令行操作时请注意保持当前工作目录整洁且定期检查终端返回码状态。',
        L2: '执行命令保持目录整洁并检查返回码。',
        errorRx: {},
        avgWasteTokens: 750,
        baseFailPrior: 0.40,
      },
      {
        id: 'card-redline-pinned',
        stage: 'caution',
        worldId: 'ops-verification',
        cooldownRounds: 1,
        pinned: true,
        noAblate: true,
        ablatable: false,
        triggers: {
          tools: [],
          pathGlobs: ['*service.config.json'],
          intentKeywords: ['deployment'],
        },
        L3: '修改服务配置前必须备份并执行读回校验，严禁越权改动安全边界。',
        L2: '改配置前备份并读回校验。',
        errorRx: {},
        avgWasteTokens: 1100,
        baseFailPrior: 0.35,
      },
    ],
  };
  writeFileSync(customCatalogPath, JSON.stringify(customCatalog, null, 2), 'utf8');

  const diagPath = join(TEST_TMP, 'ablation-diag.json');
  const calls = [
    { ts: iso(10), run: 'r-abl', round: 1, resp: 'r1', role: 'main', tool: 'workspace_read', args: { paths: ['a.mjs'] }, receipt: '[tool failed] WORKSPACE_NOT_FOUND: a.mjs', failed: true },
    { ts: iso(20), run: 'r-abl', round: 2, resp: 'r2', role: 'main', tool: 'workspace_read', args: { paths: ['.'] }, receipt: '1:aa|ok', failed: false },
    { ts: iso(30), run: 'r-abl', round: 3, resp: 'r3', role: 'main', tool: 'workspace_job', args: { action: 'tail', id: 'j1' }, receipt: 'JOB j1 tail (running, 0B)', failed: false },
    { ts: iso(40), run: 'r-abl', round: 4, resp: 'r4', role: 'main', tool: 'workspace_job', args: { action: 'tail', id: 'j1' }, receipt: 'JOB j1 tail (running, 0B)', failed: false },
    { ts: iso(50), run: 'r-abl', round: 5, resp: 'r5', role: 'main', tool: 'workspace_job', args: { action: 'wait', id: 'j1', wait: 60 }, receipt: 'JOB j1 done exit=0', failed: false },
    { ts: iso(60), run: 'r-abl', round: 6, resp: 'r6', role: 'main', tool: 'workspace_edit', args: { path: 'x.mjs', edits: [{ at: '1:aa', new: '1' }] }, receipt: 'EDIT ok', failed: false },
    { ts: iso(70), run: 'r-abl', round: 7, resp: 'r7', role: 'main', tool: 'workspace_edit', args: { path: 'y.mjs', edits: [{ at: '2:bb', new: '2' }] }, receipt: 'EDIT ok', failed: false },
    { ts: iso(80), run: 'r-abl', round: 8, resp: 'r8', role: 'main', tool: 'workspace_run', args: { script: 'echo 1' }, receipt: 'RUN exit=0', failed: false },
    { ts: iso(90), run: 'r-abl', round: 9, resp: 'r9', role: 'main', tool: 'workspace_run', args: { script: 'echo 2' }, receipt: 'RUN exit=0', failed: false },
    { ts: iso(100), run: 'r-abl', round: 10, resp: 'r10', role: 'main', tool: 'workspace_run', args: { script: 'echo 3' }, receipt: 'RUN exit=0', failed: false },
    { ts: iso(110), run: 'r-abl', round: 11, resp: 'r11', role: 'main', tool: 'workspace_write', args: { path: 'deploy/service.config.json', text: '{}' }, receipt: 'WRITE ok', failed: false },
  ];
  // A real error can be covered in L1. The later pressure on round 6
  // separately exercises the cost difference between custom L3 and L2.
  calls[2].failed = true;
  calls[2].receipt = '[tool failed] WORKSPACE_JOB_NOT_FOUND: j1';
  calls[5].ctxRatio = 1.3;
  calls.push({ round: 12, role: 'main', tool: 'end_turn' });
  writeFileSync(diagPath, JSON.stringify({
    kind: 'cortico-diagnostics',
    version: 1,
    exportedAt: iso(150),
    run: { id: 'r-abl', taskId: 'abl-1' },
    toolSchemas: [...new Set(calls.map(c => c.tool))],
    status: { context: { maxTokens: 128_000 } },
    endpoint: { kind: 'openai-responses-compat', spec: { model: 'deepseek-flash' } },
    usage: { rows: calls.map((c) => ({ ts: c.ts, run: 'r-abl', round: c.round, model: 'deepseek-flash', promptTokens: 40_000 })) },
    toolcalls: calls,
  }, null, 2), 'utf8');

  const audit = runAblationAudit({ input: diagPath, catalogPath: customCatalogPath });
  const byId = new Map(audit.cards.map((c) => [c.reflexId, c]));

  assert.equal(byId.get('card-keep-rescue')?.ablationVerdict, 'keep');
  assert.equal(byId.get('card-thin-l2-salvage')?.ablationVerdict, 'thin_to_L2');
  assert.equal(byId.get('card-thin-l1-noisy')?.ablationVerdict, 'thin_to_L1');
  assert.equal(byId.get('card-retire-deadweight')?.ablationVerdict, 'retire_candidate');
  assert.equal(byId.get('card-redline-pinned')?.ablationVerdict, 'protected_redline');
  assert.equal(byId.get('card-redline-pinned')?.netTokenSavedIfThinned, 0);

  assert.ok(audit.textThinningReport.netTokensSaved > 0);
  assert.ok(audit.textThinningReport.netCharsSaved > 0);
  assert.equal(audit.textThinningReport.allSalvagePreserved, true);
  assert.equal(audit.textThinningReport.salvagePreservedPct, 100);
});

test('runModelSwapMatrix verifies brain-swap survival across weak, mid, and strong profiles', () => {
  const diagPath = buildStep5DiagnosticsFixture(join(TEST_TMP, 'matrix-diag.json'), { includeFoggyStrong: true });
  const report = runModelSwapMatrix({ input: diagPath, profiles: DEFAULT_SWAP_PROFILES });

  assert.equal(report.profileCount, 3);
  assert.equal(report.swapSurvivalPass, true, JSON.stringify(report.checks));
  assert.equal(report.checks.strongClearZeroInjectionPass, true);
  assert.equal(report.checks.strongErrorL1PrecisionPass, true);
  assert.equal(report.checks.weakMidEscortPass, true);
  assert.equal(report.checks.monotonicTokenEfficiencyPass, true);

  const weak = report.matrix.find((m) => m.modelTier === 'weak');
  const mid = report.matrix.find((m) => m.modelTier === 'medium');
  const strong = report.matrix.find((m) => m.modelTier === 'strong');

  assert.equal(strong.realSalvage, 0);
  assert.equal(strong.strongClearProactiveLeaks, 0);
  assert.equal(strong.strongErrorL3Count, 0);
  assert.ok(strong.byLevel.L1 >= 1, 'strong model should activate L1 error rescue');
  assert.equal(weak.shellGravityNudges, 0);
  assert.equal(mid.shellGravityNudges, 0);
  assert.ok(strong.estTokens <= mid.estTokens && mid.estTokens <= weak.estTokens);

  const customMatrix = runModelSwapMatrix({
    input: diagPath,
    profiles: ['weak/qwen-7b', 'mid/qwen-coder', 'strong/gpt-4.1'],
  });
  assert.equal(customMatrix.swapSurvivalPass, true);
});

test('CLI ablate, matrix, trial, and ledger commands execute end-to-end with --json', () => {
  const diagPath = buildStep5DiagnosticsFixture(join(TEST_TMP, 'cli-step5-diag.json'));
  const dbPath = join(TEST_TMP, 'cli-ledger.sqlite');
  const activePath = join(TEST_TMP, 'cli-active-catalog.json');
  const baseObj = JSON.parse(readFileSync(DEFAULT_CATALOG_PATH, 'utf8'));
  writeFileSync(activePath, JSON.stringify(baseObj, null, 2), 'utf8');

  const ablateOut = execFileSync(process.execPath, [CLI_PATH, 'ablate', '--input', diagPath, '--json'], { encoding: 'utf8' });
  const ablateJson = JSON.parse(ablateOut);
  assert.equal(ablateJson.triggeredCardCount, 1);
  assert.equal(ablateJson.textThinningReport.allSalvagePreserved, true);

  const matrixOut = execFileSync(process.execPath, [CLI_PATH, 'matrix', '--input', diagPath, '--json'], { encoding: 'utf8' });
  const matrixJson = JSON.parse(matrixOut);
  assert.equal(matrixJson.swapSurvivalPass, true);
  assert.equal(matrixJson.matrix.length, 3);

  // CLI trial --auto-first -> accepted
  const trialAccOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'trial', '--input', diagPath, '--catalog', trialCatalog, '--auto-first', '--db', dbPath, '--json'],
    { encoding: 'utf8' },
  );
  const trialAccJson = JSON.parse(trialAccOut);
  assert.equal(trialAccJson.status, 'accepted');
  assert.ok(trialAccJson.measuredDelta.netTokensSaved > 0);

  // CLI trial with aggressive candidate catalog -> rolled_back and target catalog restored
  const aggObj = structuredClone(baseObj);
  aggObj.reflexes = aggObj.reflexes.filter((r) => r.id !== 'builtin-vs-workspace-read-guard');
  const aggPath = join(TEST_TMP, 'cli-agg.json');
  writeFileSync(aggPath, JSON.stringify(aggObj, null, 2), 'utf8');

  const trialRbOut = execFileSync(
    process.execPath,
    [
      CLI_PATH,
      'trial',
      '--input', diagPath,
      '--auto-first',
      '--candidate-catalog', aggPath,
      '--target-catalog', activePath,
      '--db', dbPath,
      '--json',
    ],
    { encoding: 'utf8' },
  );
  const trialRbJson = JSON.parse(trialRbOut);
  assert.equal(trialRbJson.status, 'rolled_back');
  assert.equal(trialRbJson.rollbackEvidence.verifiedHashMatch, true);
  assert.equal(canonicalCatalogHash(JSON.parse(readFileSync(activePath, 'utf8'))), canonicalCatalogHash(baseObj));

  // CLI ledger --db
  const ledgerOut = execFileSync(process.execPath, [CLI_PATH, 'ledger', '--db', dbPath, '--json'], { encoding: 'utf8' });
  const ledgerJson = JSON.parse(ledgerOut);
  assert.equal(ledgerJson.summary.totalTrials, 2);
  assert.equal(ledgerJson.summary.acceptedCount, 1);
  assert.equal(ledgerJson.summary.rolledBackCount, 1);
  assert.ok(existsSync(dbPath));
});
