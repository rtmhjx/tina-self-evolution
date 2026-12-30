import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReflexRouter,
  ReflexStore,
  classifyModel,
  extractBadSmells,
  extractTargetPaths,
  loadCatalogFile,
  segmentForFts,
  stripPathSuffix,
} from '../src/index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CATALOG_PATH = join(PKG_ROOT, 'catalog', 'default-reflexes.json');

test('cross-platform path suffix stripping and target path extraction preserve Windows drive letters', () => {
  assert.equal(stripPathSuffix('C:\\repo\\src\\app.mjs:10-40'), 'C:\\repo\\src\\app.mjs');
  assert.equal(stripPathSuffix('D:/workspace/file.mjs#Class.method'), 'D:/workspace/file.mjs');
  assert.equal(stripPathSuffix('logs/app.log:-80'), 'logs/app.log');
  assert.equal(stripPathSuffix('C:\\'), 'C:\\');

  assert.deepEqual(
    extractTargetPaths('workspace_read', { paths: ['C:\\repo\\app.mjs:1-50', 'src/index.mjs#route'] }),
    ['C:\\repo\\app.mjs', 'src/index.mjs'],
  );
  assert.deepEqual(
    extractTargetPaths('move_file', { from: 'src\\a.mjs', to: 'src\\b.mjs' }),
    ['src\\a.mjs', 'src\\b.mjs'],
  );
});

test('cross-platform bad-smell extraction handles Windows roots, PowerShell glue, binary paths, and param collisions', () => {
  assert.ok(extractBadSmells('workspace_search', { path: 'C:\\' }).includes('root_wide_search'));
  assert.ok(extractBadSmells('workspace_search', { path: 'C:/Users/' }).includes('root_wide_search'));
  assert.ok(extractBadSmells('workspace_search', { path: '/Users/' }).includes('root_wide_search'));

  assert.ok(
    extractBadSmells('workspace_run', { script: 'Test-Path$targetFile' }).includes('dollar_glue'),
  );
  assert.ok(
    extractBadSmells('workspace_read', { paths: ['D:\\assets\\diagram.png'] }).includes('binary_read_attempt'),
  );
  assert.ok(
    extractBadSmells('workspace_read', { path: 'src/app.mjs' }).includes('tool_param_collision'),
  );
  assert.ok(
    extractBadSmells('workspace_write', { path: 'src/app.mjs', content: 'x' }).includes('tool_param_collision'),
  );
});

test('cross-platform router matches Windows backslash targetPaths against glob rules and normalizes model families', () => {
  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFile(CATALOG_PATH, 'xplat'));
  for (const [id, glob] of [['workspace-run-wire-fidelity', '*.ps1'], ['workspace-binary-read-guard', '*.png']]) {
    const row = store.getReflex(id);
    row.triggers.pathGlobs = [glob];
    row.triggers.signalGate = { allowPathGlob: true };
    row.levels.L3.text = row.levels.L2.text = 'Custom extension.';
    store.upsertReflex(row);
  }
  const router = new ReflexRouter(store);

  const psRoute = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    wireFormat: 'openai-json',
    userText: 'run script',
    activeTools: ['workspace_run'],
    allowedTools: ['workspace_run'],
    targetPaths: ['C:\\project\\scripts\\deploy.ps1'],
  });
  assert.ok(psRoute.selected.some((s) => s.reflex.id === 'workspace-run-wire-fidelity'));

  const imgRoute = router.route({
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    wireFormat: 'openai-json',
    userText: 'inspect image',
    activeTools: ['workspace_read'],
    allowedTools: ['workspace_read'],
    targetPaths: ['C:\\assets\\preview.png'],
  });
  assert.ok(imgRoute.selected.some((s) => s.reflex.id === 'workspace-binary-read-guard'));

  assert.equal(classifyModel('deepseek-flash', 'openai-responses-compat').modelTier, 'unknown');
  assert.equal(classifyModel('deepseek-flash', 'openai-responses-compat').wireFormat, 'openai-responses');
  assert.equal(classifyModel('claude-sonnet-4', 'anthropic').modelTier, 'unknown');
  assert.equal(classifyModel('gpt-4o-mini', 'openai').modelTier, 'unknown');

  const tokens = segmentForFts('C:\\work\\WorkspaceEdit.mjs', { forQuery: true });
  assert.ok(tokens.includes('workspace'));
  assert.ok(tokens.includes('edit'));

  store.close();
});
