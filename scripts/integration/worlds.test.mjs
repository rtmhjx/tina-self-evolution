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
const { TINA_WORLDS } = await import('../../core/builtin-list.ts');
const { deploymentWorlds, tinaWorlds } = await import('../../core/tina-bundle.ts');

test('API 6 · configuration keys, tools and panels match fresh and legacy Tina Worlds', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'tina-world-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls.push(true);
    throw new Error('World constructors must be offline');
  });
  const names = new Map();
  let language = 'zh';
  const fresh = await tinaWorlds(() => language);
  assert.deepEqual(fresh.map(d => d.id), TINA_WORLDS.map(w => w.id));
  assert.equal(fresh.length, 8);
  const entries = deploymentWorlds({ worlds: { step45: { enabled: true }, step5: { enabled: true } } });
  const definitions = await tinaWorlds(() => language, entries);
  assert.equal(definitions.length, 10);
  for (const { name, id } of entries) await t.test(id, async () => {
    const def = definitions.find(d => d.id === id);
    const packageDir = join(root, 'packages', name);
    const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
    const opts = {
      scratchDir: join(scratch, id), packageDir, repoRoot: join(root, 'vendor/cortico'), language: 'zh',
      hasWebUiClient: Boolean(pkg.cortico.webUiClient), takenToolNames: names,
    };
    mkdirSync(opts.scratchDir);
    const report = await dryMountWorld(def, opts);
    assert.deepEqual(report.failures, []);
    assert.deepEqual(report.warnings, []);
    const context = fakeWorldContext(def, opts);
    const world = def.create(context);
    if (['workspace', 'peer-stream', 'hot-change', 'step45', 'step5'].includes(id)) {
      const template = () => world.webUi('zh').promptDocs.find(d => d.role === 'envPrompt').path;
      assert.match(template(), /ENV_PROMPT\.md$/);
      language = 'en';
      assert.match(template(), /ENV_PROMPT\.en\.md$/);
      context.cfg.modelLanguage = 'zh';
      assert.match(template(), /ENV_PROMPT\.md$/);
      language = 'zh';
      delete context.cfg.modelLanguage;
    }
    for (const tool of world.tools()) {
      assert.equal(names.has(tool.name), false, 'Duplicate tool ' + tool.name);
      names.set(tool.name, id);
    }
    if (pkg.cortico.webUiClient) {
      const client = (await import(new URL('../../packages/' + name + '/' + pkg.cortico.webUiClient, import.meta.url))).default;
      for (const panel of world.webUi?.().panels ?? []) {
        assert.equal(typeof client.panels[panel.id]?.mount, 'function', 'Missing client for ' + panel.id);
      }
    }
  });
  assert.deepEqual(calls, []);
});
