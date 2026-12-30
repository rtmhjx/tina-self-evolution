import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { root } from '../checks.mjs';

register();
await import('../../vendor/cortico/src/extensions/runtime.ts');
const { dryMountWorld, fakeWorldContext } = await import('../../vendor/cortico/src/extensions/dry-mount.ts');
const { deploymentWorlds, tinaWorlds } = await import('../../core/tina-bundle.ts');

test('the combined profile owns one hot-change bridge and never grants file access implicitly', async t => {
  const scratchDir = mkdtempSync(join(tmpdir(), 'sevo-combined-'));
  t.after(() => rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3 }));
  const config = { worlds: { workspace: { enabled: true, hotChange: { enabled: true } } } };
  assert.throws(() => deploymentWorlds({ worlds: { ...config.worlds, 'hot-change': { enabled: true } } }), /Choose one/);
  const entries = deploymentWorlds(config);
  assert(!entries.some(p => p.id === 'hot-change'));
  assert.equal(entries.length, 7);
  let language = 'zh';
  const combined = (await tinaWorlds(() => language, entries)).find(w => w.id === 'workspace');
  const regular = (await tinaWorlds()).find(w => w.id === 'workspace');
  assert.equal(regular.describe.tools.length, 6);
  assert.equal(combined.describe.tools.length, 7);
  const opts = { scratchDir, packageDir: join(root, 'packages/cortico-world-self-evolution'), repoRoot: scratchDir, hasWebUiClient: true, language };
  const report = await dryMountWorld(combined, opts);
  assert.deepEqual(report.failures, []);
  const ctx = fakeWorldContext(combined, opts);
  ctx.dataDir = join(scratchDir, 'state');
  mkdirSync(ctx.dataDir, { recursive: true });
  ctx.cfg = { ...combined.defaults(), enabled: true, root: scratchDir, permissions: [] };
  ctx.cfg.hotChange.registry = [{
    id: 'step45', toolNames: ['step45_brief','step45_route','step45_measure'],
    modulePath: join(root,'packages/cortico-world-step45-advisory/src/index.mjs'),
  }];
  combined.preflight(ctx);
  assert.throws(() => combined.preflight({ ...ctx, cfg: { hotChange: { enabled: true, transport: 'invalid' } } }), /transport/);
  const world = combined.create(ctx);
  const [tool] = world.tools();
  assert.deepEqual(world.tools().map(t => t.name), ['world_hot_change']);
  const ui = world.webUi('zh');
  assert.equal(ui.promptDocs[0].key, 'worlds.workspace.envPrompt');
  assert(!readFileSync(ui.promptDocs[0].path, 'utf8').includes('workspace.root'));
  assert(ui.panels.length && ui.config.every(group => group.owner === 'world:workspace' &&
    Object.keys(group.schema.properties).every(k => k.startsWith('worlds.workspace.hotChange.'))));
  for (const transport of ['first start', 'restart']) {
    await world.start({ pushEvent() {} });
    try {
      const result = JSON.parse(await tool.handler({ action: 'exec', id: 'step45', tool: 'step45_route',
        args: { events: [{ tool: 'workspace_edit', error: 'WORKSPACE_EDIT_ANCHOR_MISMATCH: sample' }] } }));
      assert.equal(result.autoUnmounted, true, transport);
      assert.equal(JSON.parse(result.output).action, 'reread-anchors');
      assert.deepEqual(JSON.parse(await tool.handler({ action: 'status' })).mounted, []);
    } finally { await world.stop(); }
  }
  ctx.cfg.permissions = ['read'];
  const readOnly = combined.create(ctx);
  try {
    assert.deepEqual(readOnly.tools().map(t => t.name).sort(), ['workspace_read','workspace_search','world_hot_change']);
    const zh = readOnly.webUi().promptDocs[0];
    language = 'en';
    const en = readOnly.webUi().promptDocs[0];
    assert.notEqual(zh.path, en.path);
    for (const doc of [zh,en]) {
      const text = readFileSync(doc.path, 'utf8');
      assert(text.includes('{{workspace.root}}') && text.includes('{{hotChange.catalog}}'));
    }
  } finally { await readOnly.stop(); }
});
