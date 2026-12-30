import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_COOLDOWN_BY_STAGE,
  ReflexRouter,
  ReflexStore,
  createSelfEvoHook,
  loadCatalogFile,
  normalizeReflex,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-precision-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

test('reflex-store normalizes stage default cooldownRounds and persists explicit cooldowns in SQLite', () => {
  const defaultCaution = normalizeReflex({
    id: 'syn-caution',
    stage: 'caution',
    triggers: { tools: ['workspace_edit'] },
    L3: 'caution l3',
    L2: 'caution l2',
  });
  const defaultRecipe = normalizeReflex({
    id: 'syn-recipe',
    stage: 'recipe',
    triggers: { tools: ['workspace_edit'] },
    L3: 'recipe l3',
    L2: 'recipe l2',
  });
  assert.equal(defaultCaution.cooldownRounds, DEFAULT_COOLDOWN_BY_STAGE.caution);
  assert.ok(defaultCaution.cooldownRounds >= 4 && defaultCaution.cooldownRounds <= 6);
  assert.equal(defaultRecipe.cooldownRounds, DEFAULT_COOLDOWN_BY_STAGE.recipe);
  assert.ok(defaultRecipe.cooldownRounds >= 3 && defaultRecipe.cooldownRounds <= 5);

  const dbPath = join(TEST_TMP, 'cooldown.sqlite');
  const store1 = new ReflexStore(dbPath);
  store1.upsertReflex({ ...defaultCaution, cooldownRounds: 6 });
  store1.upsertReflex({ ...defaultRecipe, cooldownRounds: 0 });
  store1.close();

  const store2 = new ReflexStore(dbPath);
  assert.equal(store2.getReflex('syn-caution').cooldownRounds, 6);
  assert.equal(store2.getReflex('syn-recipe').cooldownRounds, 0);
  store2.close();
});

// Explicit extensions retain proactive signal routing. Bundled entries are
// exercised separately and only respond to a real error.
function customCatalog(store) {
  for (const row of loadCatalogFile(CATALOG_PATH, 'user')) {
    const gates = {
      'workspace-job-wait-discipline': ['long_wait'],
      'workspace-run-wire-fidelity': ['wire_dollar_glue', 'wire_escaped_percent',
        'wire_heredoc_or_quote_risk', 'wire_ps_concat', 'script_after_write'],
    };
    row.triggers.signalGate = gates[row.id] ? { anyOfSignals: gates[row.id] } : null;
    row.levels.L3.text = row.levels.L2.text = 'User-authored note. '.repeat(8);
    store.upsertReflex(row);
  }
}

test('reflex-router enforces cooldownRounds while allowing error L1 self-healing to bypass cooldown', () => {
  const store = new ReflexStore(':memory:');
  customCatalog(store);
  const router = new ReflexRouter(store);

  const baseFrame = {
    sessionId: 'sess-cd-1',
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    wireFormat: 'openai-json',
    userText: '修改 src/app.mjs',
    lastTool: 'workspace_edit',
    activeTools: ['workspace_edit', 'workspace_read'],
    allowedTools: ['workspace_edit', 'workspace_read'],
    ctxRatio: 0.4,
    includeGauge: false,
  };

  // Round 1: workspace-edit-anchor-refresh (cooldownRounds=4) fires
  const r1 = router.route({ ...baseFrame, round: 1 });
  assert.ok(r1.selected.some((s) => s.reflex.id === 'workspace-edit-anchor-refresh'));

  // Rounds 2..3: suppressed by cooldown-active
  for (const round of [2, 3]) {
    const rk = router.route({ ...baseFrame, round });
    assert.equal(
      rk.selected.some((s) => s.reflex.id === 'workspace-edit-anchor-refresh'),
      false,
      `round ${round} should be in cooldown`,
    );
    assert.ok(
      rk.suppressed.some((s) => s.id === 'workspace-edit-anchor-refresh' && s.reason === 'cooldown-active'),
      `round ${round} should log cooldown-active suppression`,
    );
  }

  // Round 4 (still inside cooldown 1+4=5) with real error: error L1 rescue bypasses cooldown immediately
  const rErr = router.route({
    ...baseFrame,
    round: 4,
    lastErrorCode: 'WORKSPACE_EDIT_ANCHOR_MISMATCH',
  });
  const errSel = rErr.selected.find((s) => s.reflex.id === 'workspace-edit-anchor-refresh');
  assert.ok(errSel, 'error channel should bypass active cooldown');
  assert.equal(errSel.level, 'L1');
  assert.equal(errSel.channel, 'error');
  assert.equal(errSel.bypassedCooldown, true);

  // Round 5 (still inside refreshed cooldown 4+4=8): clean call is suppressed again
  const r5 = router.route({ ...baseFrame, round: 5 });
  assert.equal(r5.selected.some((s) => s.reflex.id === 'workspace-edit-anchor-refresh'), false);
  assert.ok(r5.suppressed.some((s) => s.id === 'workspace-edit-anchor-refresh' && s.reason === 'cooldown-active'));

  // Round 9 (> 8): cooldown expired, card fires again
  const r9 = router.route({ ...baseFrame, round: 9 });
  assert.ok(r9.selected.some((s) => s.reflex.id === 'workspace-edit-anchor-refresh'));

  store.close();
});

test('reflex-router enforces maxCardsPerRound and maxTokensPerSession hard budgets', () => {
  const store = new ReflexStore(':memory:');
  customCatalog(store);
  const router = new ReflexRouter(store, {
    maxCardsPerRound: 1,
    maxTokensPerSession: 95,
  });

  // Round 1: maxCardsPerRound=1 limits selection to 1 card even when multiple match
  const r1 = router.route({
    sessionId: 'sess-budget-1',
    round: 1,
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    userText: '编辑 src/app.mjs',
    lastTool: 'workspace_edit',
    activeTools: ['workspace_edit', 'workspace_read', 'read_file'],
    allowedTools: ['workspace_edit', 'workspace_read', 'read_file'],
    ctxRatio: 0.7,
    includeGauge: false,
  });
  assert.equal(r1.selected.length, 1);
  assert.ok(r1.reflexTokens <= 95);
  assert.ok(r1.suppressed.some((s) => s.reason === 'round-card-budget-exhausted'));

  // Round 2: remaining session budget is too small for another full card -> suppressed cleanly
  const r2 = router.route({
    sessionId: 'sess-budget-1',
    round: 2,
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    userText: 'mount optional tool',
    lastTool: 'world_operator',
    activeTools: ['world_operator'],
    allowedTools: ['world_operator'],
    ctxRatio: 0.7,
    includeGauge: false,
  });
  assert.equal(r2.selected.length, 0);
  assert.ok(r2.sessionTokensUsed <= 95);
  assert.ok(r2.suppressed.some((s) => s.reason === 'session-token-budget-exhausted'));

  store.close();
});

test('precision gates silence workspace-job-wait-discipline and workspace-run-wire-fidelity on clean commands and fire on true signals', () => {
  const store = new ReflexStore(':memory:');
  customCatalog(store);
  const router = new ReflexRouter(store);

  // 1) Ordinary clean workspace_run -> NEITHER card should fire
  const cleanRun = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    userText: 'run status check',
    lastTool: 'workspace_run',
    activeTools: ['workspace_run'],
    allowedTools: ['workspace_run', 'workspace_read', 'workspace_job'],
    ctxRatio: 0.45,
    includeGauge: false,
  });
  assert.equal(cleanRun.selected.some((s) => s.reflex.id === 'workspace-job-wait-discipline'), false);
  assert.equal(cleanRun.selected.some((s) => s.reflex.id === 'workspace-run-wire-fidelity'), false);
  assert.ok(cleanRun.suppressed.some((s) => s.id === 'workspace-job-wait-discipline' && s.reason === 'precision-gate-unmet'));
  assert.ok(cleanRun.suppressed.some((s) => s.id === 'workspace-run-wire-fidelity' && s.reason === 'precision-gate-unmet'));

  // 2) Long wait (>=20s) / bg job -> workspace-job-wait-discipline fires
  const longWaitRun = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    userText: 'wait for build',
    lastTool: 'workspace_run',
    activeTools: ['workspace_run'],
    allowedTools: ['workspace_run', 'workspace_job'],
    signals: ['long_wait'],
    ctxRatio: 0.45,
    includeGauge: false,
  });
  assert.ok(longWaitRun.selected.some((s) => s.reflex.id === 'workspace-job-wait-discipline'));

  // 3) Wire smell / heredoc / script_after_write -> workspace-run-wire-fidelity fires
  for (const sig of ['wire_dollar_glue', 'wire_escaped_percent', 'wire_heredoc_or_quote_risk', 'wire_ps_concat', 'script_after_write']) {
    const sigRes = router.route({
      modelFamily: 'deepseek-flash',
      modelTier: 'weak',
      userText: 'execute command',
      lastTool: 'workspace_run',
      activeTools: ['workspace_run'],
      allowedTools: ['workspace_run'],
      signals: [sig],
      ctxRatio: 0.45,
      includeGauge: false,
    });
    assert.ok(
      sigRes.selected.some((s) => s.reflex.id === 'workspace-run-wire-fidelity'),
      `expected workspace-run-wire-fidelity to fire on signal "${sig}"`,
    );
  }

  // 4) Live hook preserves session cooldowns & detects script_after_write
  const hook = createSelfEvoHook({ mode: 'shadow', store });
  hook.afterTool({
    sessionId: 'hook-sess-1',
    tool: 'workspace_write',
    args: { path: 'scripts/run.sh', text: '#!/bin/sh\necho hi\n' },
    receipt: 'WRITE scripts/run.sh (2 lines)',
    failed: false,
  });
  const afterWritePre = hook.beforeRequest({
    sessionId: 'hook-sess-1',
    outbound: [{ role: 'user', content: 'run it' }],
    spec: { model: 'deepseek-flash', contextWindow: 128_000 },
    activeTools: ['workspace_run'],
  });
  assert.ok(afterWritePre.route.selected.some((s) => s.reflex.id === 'workspace-run-wire-fidelity'));
  hook.close();

  store.close();
});
