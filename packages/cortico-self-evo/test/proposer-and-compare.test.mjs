import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareCatalogs,
  formatCompareTerminal,
  formatProposalsTerminal,
  proposeImprovements,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const CLI_PATH = join(PKG_ROOT, 'bin', 'self-evo.mjs');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-proposer-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

function buildSyntheticDiagnosticsFixture(filePath) {
  const baseMs = 1_735_000_000_000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const calls = [];
  const usageRows = [];

  const pushCall = (round, tool, args, receipt, failed = false) => {
    calls.push({
      ts: iso(round * 10),
      run: 'syn-step4-run-01',
      round,
      seq: 1,
      resp: `resp-syn-${round}`,
      role: 'main',
      tool,
      args,
      receipt,
      failed,
    });
    usageRows.push({
      ts: iso(round * 10),
      run: 'syn-step4-run-01',
      round,
      model: 'deepseek-flash',
      promptTokens: 32_000 + round * 1200,
    });
  };

  // Rounds 1-6: consecutive Linux & PowerShell Shell Gravity reads (pure read/search)
  pushCall(1, 'workspace_run', { script: 'ls -la src/' }, 'RUN exit=0 (4ms, 120B)\napp.mjs');
  pushCall(2, 'workspace_run', { script: 'cat src/app.mjs | head -n 40' }, 'RUN exit=0 (5ms, 300B)\nconst a = 1;');
  pushCall(3, 'workspace_run', { script: "sed -n '1,60p' src/app.mjs" }, 'RUN exit=0 (5ms, 400B)\nconst a = 1;');
  pushCall(4, 'workspace_run', { script: 'grep -rn "route" src/' }, 'RUN exit=0 (6ms, 90B)\nsrc/router.mjs:10');
  pushCall(5, 'workspace_run', { script: 'Get-Content C:\\repo\\src\\app.mjs -TotalCount 30' }, 'RUN exit=0 (8ms, 220B)\nconst a = 1;');
  pushCall(6, 'workspace_run', { script: 'Select-String -Path C:\\repo\\src\\*.mjs -Pattern "route"' }, 'RUN exit=0 (9ms, 80B)\napp.mjs:10');

  // Rounds 7-8: heredoc failure + recovery
  pushCall(7, 'workspace_run', { script: "node - <<'EOF'\nconsole.log(missingVar)\nEOF" }, 'RUN exit=1 (12ms, 80B)\n[stdin]:2\nReferenceError', true);
  pushCall(8, 'workspace_run', { script: 'node src/check.mjs' }, 'RUN exit=0 (10ms, 12B)\nok');

  // Rounds 9-10: workspace_read WORKSPACE_NOT_FOUND + recovery
  pushCall(9, 'workspace_read', { paths: ['src/missing.mjs'] }, '[tool failed] WORKSPACE_NOT_FOUND: src/missing.mjs', true);
  pushCall(10, 'workspace_read', { paths: ['src/'] }, '1:aa|app.mjs');

  // Rounds 11-12: workspace_run long wait -> workspace_job empty tail -> workspace_job wait
  pushCall(11, 'workspace_run', { script: 'npm test', wait: 30 }, 'RUN bg id=j-syn-1 (wait=30s elapsed)');
  pushCall(12, 'workspace_job', { action: 'tail', id: 'j-syn-1' }, 'JOB j-syn-1 tail (running, 0B)');
  pushCall(13, 'workspace_job', { action: 'wait', id: 'j-syn-1', wait: 120 }, 'JOB j-syn-1 done exit=0 (18.2s)');

  // Rounds 14-18: more clean workspace_run commands (should be silenced by precision gates in 0.2.0)
  for (let r = 14; r <= 18; r++) {
    pushCall(r, 'workspace_run', { script: `echo step-${r}` }, `RUN exit=0 (2ms, 8B)\nstep-${r}`);
  }

  // Round 19: another heredoc block to trigger kit solidification candidate
  pushCall(19, 'workspace_run', { script: "python3 - <<'PY'\nprint('hello')\nPY" }, 'RUN exit=0 (9ms, 6B)\nhello');

  // Round 20: pinned redline config edit check
  pushCall(20, 'workspace_edit', { path: 'deploy/service.config.json', edits: [{ at: '1:aa', new: '{}' }] }, 'EDIT deploy/service.config.json (1 replacement)');

  const diag = {
    kind: 'cortico-diagnostics',
    version: 1,
    exportedAt: iso(250),
    run: { id: 'syn-step4-run-01', taskId: 'task-s4' },
    status: { context: { maxTokens: 128_000 } },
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

function buildUngatedBaselineCatalog(filePath) {
  const v2 = JSON.parse(readFileSync(DEFAULT_CATALOG_PATH, 'utf8'));
  const v1Like = {
    schemaVersion: 1,
    description: 'Synthetic un-gated v0.1-like baseline catalog for counterfactual tests',
    reflexes: v2.reflexes
      .filter((r) => r.id !== 'workspace-shell-gravity-nudge')
      .map((r) => {
        const clone = structuredClone(r);
        delete clone.cooldownRounds;
        clone.L3 = clone.L2 = 'A custom routine instruction. '.repeat(4);
        if (clone.triggers) delete clone.triggers.signalGate;
        return clone;
      }),
  };
  writeFileSync(filePath, JSON.stringify(v1Like, null, 2), 'utf8');
  return filePath;
}

test('proposeImprovements produces deterministic structured proposals with evidence, falsifiable predictions, and guardrails', () => {
  const diagPath = buildSyntheticDiagnosticsFixture(join(TEST_TMP, 'syn-diag.json'));
  const baselineCatalogPath = buildUngatedBaselineCatalog(join(TEST_TMP, 'baseline-catalog.json'));

  const repA = proposeImprovements({
    input: diagPath,
    catalogPath: baselineCatalogPath,
    nowMs: 1_735_001_000_000,
    respectCooldowns: false,
  });
  const repB = proposeImprovements({
    input: diagPath,
    catalogPath: baselineCatalogPath,
    nowMs: 1_735_001_000_000,
    respectCooldowns: false,
  });

  // Strict determinism across all computed diagnostics and proposals
  assert.equal(repA.generatedAt, repB.generatedAt);
  assert.equal(repA.catalogCount, repB.catalogCount);
  assert.equal(repA.proposalCount, repB.proposalCount);
  assert.deepEqual(repA.replaySummary, repB.replaySummary);
  assert.deepEqual(repA.telemetry, repB.telemetry);
  assert.deepEqual(repA.proposals, repB.proposals);
  assert.deepEqual(repA.immutableGuardrails, repB.immutableGuardrails);
  assert.ok(repA.proposalCount >= 3);

  const categories = new Set(repA.proposals.map((p) => p.category));
  assert.ok(categories.has('noisy_reflex_tightening'), 'expected noisy_reflex_tightening proposal');
  assert.equal(categories.has('shell_gravity_and_surface_overlap'), false);
  assert.ok(repA.proposals.every(p => p.guardrails.autoApplyAllowed === false));
  assert.ok(categories.has('failure_root_cause_and_kit'), 'expected failure_root_cause_and_kit proposal');

  for (const p of repA.proposals) {
    assert.ok(p.id && p.title && p.recommendedAction && p.rationale);
    assert.ok(p.evidence && typeof p.evidence === 'object');
    assert.ok(p.prediction?.metric && p.prediction?.expectedTarget && p.prediction?.acceptanceGate && p.prediction?.rollbackThreshold);
    assert.ok(p.guardrails && Array.isArray(p.guardrails.immutableBoundaries) && p.guardrails.immutableBoundaries.length >= 4);
  }

  // Ensure no raw file path or script snippet leaked into proposal evidence/rationale
  const serialized = JSON.stringify(repA.proposals);
  assert.equal(serialized.includes('missingVar'), false);
  assert.equal(serialized.includes('src/missing.mjs'), false);
  assert.equal(serialized.includes('deploy/service.config.json'), false);

  const term = formatProposalsTerminal(repA);
  assert.match(term, /Step 4 离线自发起提案报告/);
});

test('compareCatalogs performs counterfactual replay diff and verifies pre-registered acceptance gates via API and CLI', () => {
  const diagPath = buildSyntheticDiagnosticsFixture(join(TEST_TMP, 'syn-compare-diag.json'));
  const baselineCatalogPath = buildUngatedBaselineCatalog(join(TEST_TMP, 'compare-baseline.json'));

  const cmp = compareCatalogs({
    input: diagPath,
    baselineCatalogPath,
    candidateCatalogPath: DEFAULT_CATALOG_PATH,
    nowMs: 1_735_001_000_000,
    minTokenReductionPct: 50,
  });

  assert.equal(cmp.baselinePolicy, 'legacy-v0.1-uncooled');
  assert.ok(cmp.diff.estTokens.reductionPct >= 50, `expected >= 50% token drop, got ${cmp.diff.estTokens.reductionPct}%`);
  assert.equal(cmp.acceptance.salvageRecallPreserved, true);
  assert.equal(cmp.acceptance.shellGravityGatePass, null);
  assert.equal(cmp.acceptance.latencySlaPass, true);
  assert.equal(cmp.acceptance.overallPass, true);
  assert.ok(cmp.diff.shellGravity.shellGravityCalls >= 6);
  assert.equal(cmp.diff.shellGravity.nudgeCandidate, 0);

  const term = formatCompareTerminal(cmp);
  assert.match(term, /反事实回放对比/);
  assert.match(term, /最终裁决: PASS/);

  // CLI propose --json --out
  const outProposalsPath = join(TEST_TMP, 'out-proposals.json');
  const cliPropOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'propose', '--input', diagPath, '--json', '--out', outProposalsPath],
    { encoding: 'utf8' },
  );
  const cliPropJson = JSON.parse(cliPropOut);
  assert.equal(existsSync(outProposalsPath), true);
  assert.ok(cliPropJson.proposalCount >= 2);
  assert.equal(JSON.parse(readFileSync(outProposalsPath, 'utf8')).proposalCount, cliPropJson.proposalCount);

  // CLI compare --json
  const cliCmpOut = execFileSync(
    process.execPath,
    [
      CLI_PATH,
      'compare',
      '--input', diagPath,
      '--baseline-catalog', baselineCatalogPath,
      '--candidate-catalog', DEFAULT_CATALOG_PATH,
      '--min-token-reduction', '50',
      '--json',
    ],
    { encoding: 'utf8' },
  );
  const cliCmpJson = JSON.parse(cliCmpOut);
  assert.equal(cliCmpJson.acceptance.overallPass, true);
  assert.ok(cliCmpJson.diff.estTokens.reductionPct >= 50);
});
