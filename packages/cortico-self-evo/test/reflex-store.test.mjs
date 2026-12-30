import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReflexStore,
  isProtectedRedline,
  loadCatalogFile,
  loadCatalogFiles,
  mergeCatalogs,
  projectReflex,
  wilsonLower,
  wilsonUpper,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');
const TEST_TMP = mkdtempSync(join(tmpdir(), 'cortico-self-evo-store-'));

after(() => {
  try { rmSync(TEST_TMP, { recursive: true, force: true }); } catch {}
});

test('reflex-store persists in SQLite WAL mode across reopen and exports/imports JSON snapshots', () => {
  const dbPath = join(TEST_TMP, 'reflex-wal.sqlite');
  const store1 = new ReflexStore(dbPath);
  const modeRow = store1.db.prepare('PRAGMA journal_mode').get();
  assert.equal(String(modeRow.journal_mode).toLowerCase(), 'wal');

  const catalog = loadCatalogFile(CATALOG_PATH, 'test-schema-1');
  const seeded = store1.seedCatalog(catalog);
  assert.equal(seeded, catalog.length);

  store1.recordOutcome({
    modelFamily: 'deepseek-flash',
    reflexId: 'workspace-edit-anchor-refresh',
    channel: 'transition',
    injectedLevel: 'L3',
    tokensInjected: 78,
    rescued: true,
    nowMs: 1_700_000_000_000,
  });

  const catJson = store1.exportCatalogJson();
  const snapJson = store1.exportSnapshot();
  store1.close();
  assert.ok(existsSync(dbPath));

  const store2 = new ReflexStore(dbPath);
  const m = store2.getMastery('deepseek-flash', 'workspace-edit-anchor-refresh');
  assert.equal(m.exposures, 1);
  assert.equal(m.rescues, 1);
  assert.equal(m.tokensSpent, 78);
  store2.close();

  const store3 = new ReflexStore(':memory:');
  store3.importCatalogJson(JSON.stringify(catJson), { schemaHash: 'reimported' });
  assert.equal(store3.listReflexes().length, catalog.length);
  store3.importSnapshot(snapJson, { replace: true });
  assert.equal(store3.getMastery('deepseek-flash', 'workspace-edit-anchor-refresh').rescues, 1);
  store3.close();
});

test('reflex-store supports custom catalog merging and extendCatalog overlays', () => {
  const extraPath = join(TEST_TMP, 'extra-catalog.json');
  writeFileSync(extraPath, JSON.stringify({
    schemaVersion: 1,
    reflexes: [
      {
        id: 'custom-operator-guard',
        stage: 'caution',
        worldId: 'world-operator',
        triggers: { tools: ['world_operator'], errorCodes: ['ERR_UNKNOWN_WORLD'] },
        L3: '先 catalog 再 mount',
        L2: '先 catalog',
      },
      {
        id: 'workspace-binary-read-guard',
        stage: 'caution',
        worldId: 'workspace-edit',
        triggers: { tools: ['workspace_read'], errorCodes: ['WORKSPACE_BINARY_FILE'] },
        L3: '定制版二进制读取守卫',
        L2: '定制版二进制守卫',
      },
    ],
  }), 'utf8');

  const merged = loadCatalogFiles([CATALOG_PATH, extraPath], 'merged-schema');
  assert.equal(merged.some((r) => r.id === 'custom-operator-guard'), true);
  const overridden = merged.find((r) => r.id === 'workspace-binary-read-guard');
  assert.equal(overridden.levels.L2.text, '定制版二进制守卫');

  const baseOnly = mergeCatalogs([loadCatalogFile(CATALOG_PATH)], 'base');
  const store = new ReflexStore(':memory:');
  store.seedCatalog(baseOnly);
  store.extendCatalog(extraPath, { schemaHash: 'overlay' });
  assert.equal(store.listReflexes().length, baseOnly.length + 1);
  assert.equal(store.getReflex('custom-operator-guard').worldId, 'world-operator');
  store.close();
});

test('reflex-store projects L3/L2/L1/L0, performs Wilson ablation downgrades, and protects pinned/noAblate redlines', () => {
  const store = new ReflexStore(':memory:');
  const catalog = loadCatalogFile(CATALOG_PATH, 'test-schema');
  store.seedCatalog(catalog);

  store.upsertReflex({ id: 'user-lock', pinned: true, L3: 'Explicit user policy.' });
  const editReflex = store.getReflex('workspace-edit-anchor-refresh');
  editReflex.levels.L2.text = 'Example.';
  editReflex.levels.L3.text = 'A longer user-authored text for explicit thickness selection.';
  const l3 = projectReflex(editReflex, 'L3');
  const l2 = projectReflex(editReflex, 'L2');
  const l1Silent = projectReflex(editReflex, 'L1');
  const l1Rx = projectReflex(editReflex, 'L1', 'WORKSPACE_CONFLICT');
  assert.ok(l3.tokens > l2.tokens && l3.tokens <= 280);
  assert.ok(l2.tokens > 0 && l2.tokens <= 70);
  assert.equal(l1Silent.tokens, 0);
  assert.equal(l1Silent.text, '');
  assert.ok(l1Rx.tokens > 0 && l1Rx.text.includes('WORKSPACE_CONFLICT'));

  assert.ok(wilsonUpper(0, 20) < 0.12);
  assert.ok(wilsonLower(20, 20) > 0.88);

  for (let i = 0; i < 20; i++) {
    store.recordOutcome({
      modelFamily: 'medium-brain',
      reflexId: 'workspace-edit-anchor-refresh',
      injectedLevel: 'L2',
      wasProbe: true,
      tokensInjected: l2.tokens,
      violation: false,
      defaultLevel: 'L3',
    });
  }
  assert.equal(store.getMastery('medium-brain', 'workspace-edit-anchor-refresh').activeLevel, 'L2');

  for (let i = 0; i < 20; i++) {
    store.recordOutcome({
      modelFamily: 'medium-brain',
      reflexId: 'workspace-edit-anchor-refresh',
      injectedLevel: 'L1',
      wasProbe: true,
      tokensInjected: 0,
      violation: false,
      defaultLevel: 'L2',
    });
  }
  assert.equal(store.getMastery('medium-brain', 'workspace-edit-anchor-refresh').activeLevel, 'L1');

  store.recordOutcome({
    modelFamily: 'medium-brain',
    reflexId: 'workspace-edit-anchor-refresh',
    injectedLevel: 'L1',
    wasProbe: true,
    tokensInjected: 0,
    violation: true,
  });
  assert.equal(store.getMastery('medium-brain', 'workspace-edit-anchor-refresh').activeLevel, 'L3');

  const redline = store.getReflex('user-lock');
  assert.equal(isProtectedRedline(redline), true);
  assert.equal(redline.pinned, true);
  assert.equal(redline.noAblate, true);
  assert.equal(redline.ablatable, false);

  for (let i = 0; i < 35; i++) {
    store.recordOutcome({
      modelFamily: 'gpt-4.1',
      reflexId: 'user-lock',
      injectedLevel: 'L3',
      wasProbe: i < 25,
      tokensInjected: i < 25 ? 0 : 60,
      violation: false,
      rescued: false,
      defaultLevel: 'L3',
    });
  }
  const redStats = store.getMastery('gpt-4.1', 'user-lock');
  assert.equal(redStats.activeLevel, 'L3');
  assert.equal(redStats.recommendation, 'keep');

  for (let i = 0; i < 16; i++) {
    store.recordOutcome({
      modelFamily: 'deepseek-flash',
      reflexId: 'workspace-job-wait-discipline',
      injectedLevel: 'L3',
      tokensInjected: 85,
      rescued: i < 6,
      defaultLevel: 'L3',
    });
  }
  assert.equal(store.getMastery('deepseek-flash', 'workspace-job-wait-discipline').recommendation, 'compile_to_kit');

  const promoted = store.consolidateToKit('workspace-job-wait-discipline', {
    verb: 'job-wait',
    cli: 'kit job-wait',
    flags: ['--id', '--wait'],
    smokeTest: 'test/job-wait.test.mjs',
  });
  assert.equal(promoted.stage, 'kit');
  const l0 = projectReflex(promoted, 'L0');
  assert.ok(l0.tokens > 0 && l0.text.includes('kit job-wait'));
  assert.equal(store.getMastery('deepseek-flash', 'workspace-job-wait-discipline').activeLevel, 'L0');

  for (let i = 0; i < 20; i++) {
    store.recordOutcome({
      modelFamily: 'claude-sonnet-4',
      reflexId: 'world-operator-mount-discipline',
      injectedLevel: 'L1',
      tokensInjected: 0,
      rescued: false,
      violation: false,
      defaultLevel: 'L2',
      nowMs: 1_700_000_000_000 + i * 60_000,
    });
  }
  for (let i = 0; i < 32; i++) {
    store.recordOutcome({
      modelFamily: 'claude-sonnet-4',
      reflexId: 'world-operator-mount-discipline',
      injectedLevel: 'L2',
      tokensInjected: 40,
      rescued: false,
      violation: false,
      defaultLevel: 'L2',
      nowMs: 1_700_001_000_000 + i * 60_000,
    });
  }
  assert.equal(store.getMastery('claude-sonnet-4', 'world-operator-mount-discipline').recommendation, 'retire');

  store.close();
});
