import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lintCatalogFile,
  lintReflexCatalog,
  loadCatalogFile,
  loadGroundTruthContracts,
  normalizeReflex,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-lint-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

test('schema-lint validates default catalog with 0 errors and 0 warnings using built-in Cortico + Step 1/2 contracts', async () => {
  const contracts = await loadGroundTruthContracts();
  assert.ok(contracts.tools.has('workspace_edit'));
  assert.ok(contracts.tools.has('workspace_run'));
  assert.ok(contracts.tools.has('peer_report'));
  assert.ok(contracts.tools.has('world_operator'));
  assert.ok(contracts.tools.has('read_file'));
  assert.ok(contracts.tools.has('edit_file'));
  assert.ok(contracts.allKnownCodes.has('WORKSPACE_CONFLICT'));
  assert.ok(contracts.allKnownCodes.has('STALE_EPOCH'));
  assert.ok(contracts.allKnownCodes.has('ERR_WORLD_NOT_MOUNTED'));

  const result = await lintCatalogFile(CATALOG_PATH);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.errorCount, 0, JSON.stringify(result.errors));
  assert.equal(result.warningCount, 0, JSON.stringify(result.warnings));
  assert.ok(result.checkedReflexes >= 10);
});

test('schema-lint supports merging toolSchemas from cortico-diagnostics JSON and extra custom catalog overlays', async () => {
  const diagPath = join(TEST_TMP, 'synthetic-diagnostics.json');
  const extraCatPath = join(TEST_TMP, 'custom-extra.json');

  writeFileSync(diagPath, JSON.stringify({
    kind: 'cortico-diagnostics',
    version: 1,
    toolSchemas: [
      {
        name: 'custom_memory_lookup',
        owner: { kind: 'world', id: 'custom-memory' },
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['query'],
          properties: {
            query: { type: 'string', minLength: 1 },
            limit: { type: 'integer' },
          },
        },
      },
    ],
  }), 'utf8');

  writeFileSync(extraCatPath, JSON.stringify({
    schemaVersion: 1,
    reflexes: [
      {
        id: 'custom-memory-lookup-guard',
        stage: 'recipe',
        worldId: 'custom-memory',
        triggers: {
          tools: ['custom_memory_lookup'],
          errorCodes: [],
        },
        L3: '查询前先调用 custom_memory_lookup({ "query": "topic", "limit": 5 })。',
        L2: '先用 custom_memory_lookup({ "query": "topic" }) 检索。',
      },
    ],
  }), 'utf8');

  const res = await lintCatalogFile(CATALOG_PATH, {
    diagnosticsPath: diagPath,
    extraCatalogPaths: [extraCatPath],
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.errorCount, 0);
  assert.equal(res.warningCount, 0);
  assert.ok(res.checkedReflexes >= 11);
  assert.match(res.source, /diagnostics/);
});

test('schema-lint catches deliberately injected tool, nested param, enum, and error-code contract drift', async () => {
  const contracts = await loadGroundTruthContracts();
  const baseCatalog = loadCatalogFile(CATALOG_PATH, contracts.schemaHash);

  const driftedCatalog = [
    ...baseCatalog,
    normalizeReflex({
      id: 'drifted-bad-card',
      stage: 'recipe',
      worldId: 'workspace-edit',
      triggers: {
        tools: ['workspace_continue', 'workspace_edit'],
        errorCodes: ['WORKSPACE_REVISION_CONFLICT', 'PHANTOM_NONEXISTENT_CODE'],
      },
      L3: '编辑可调 peer_report({ "status": "done" })、workspace_job({ "action": "bogus_action" }) 及 workspace_edit({ "path": "a.mjs", "edits": [{ "bogusField": 1 }] })。',
      L2: '注意 WORKSPACE_EXISTS 错误并传 oldString。',
      errorRx: {
        WORKSPACE_REVISION_CONFLICT: '重试',
      },
    }, contracts.schemaHash),
  ];

  const report = lintReflexCatalog(driftedCatalog, contracts);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.kind === 'UNKNOWN_TOOL' && e.tool === 'workspace_continue'));
  assert.ok(report.errors.some((e) => e.kind === 'PHANTOM_ERROR_CODE' && e.errorCode === 'WORKSPACE_REVISION_CONFLICT'));
  assert.ok(report.errors.some((e) => e.kind === 'PHANTOM_ERROR_CODE' && e.errorCode === 'PHANTOM_NONEXISTENT_CODE'));
  assert.ok(report.errors.some((e) => e.kind === 'DRIFTED_TEXT_CODE' && e.errorCode === 'WORKSPACE_EXISTS'));
  assert.ok(report.errors.some((e) => e.kind === 'INVALID_REFLEX_EXAMPLE' && e.tool === 'peer_report' && /taskId/.test(e.message)));
  assert.ok(report.errors.some((e) => e.kind === 'INVALID_REFLEX_EXAMPLE' && e.tool === 'workspace_job' && /invalid enum/.test(e.message)));
  assert.ok(report.errors.some((e) => e.kind === 'INVALID_REFLEX_EXAMPLE' && e.tool === 'workspace_edit' && /bogusField|new/.test(e.message)));
  assert.ok(report.warnings.some((w) => w.kind === 'DRIFT_ALIAS_PARAM' && w.param === 'oldString'));
});
