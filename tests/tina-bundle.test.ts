import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TINA_WORLDS, isBuiltinPackage } from '../core/builtin-list.ts';
import { bundledWebUiAssets } from '../core/bundled-panels.ts';
import { deploymentWorlds, tinaWorlds } from '../core/tina-bundle.ts';

describe('Tina distribution', () => {
  it('loads the pinned definitions without a registry or an extension directory', async () => {
    const definitions = await tinaWorlds();
    expect(definitions.map(d => d.id)).toEqual([
      'workspace', 'peer-stream', 'hot-change', 'fast-cua', 'free-search', 'milkcoo-app', 'starpost', 'bloom',
    ]);
    expect(new Set(definitions.map(d => d.id)).size).toBe(definitions.length);
    for (const { name } of TINA_WORLDS) expect(isBuiltinPackage(name)).toBe(true);
  });
  it('loads only explicitly enabled legacy Worlds and keeps their package names reserved', async () => {
    expect(deploymentWorlds({})).toEqual(TINA_WORLDS);
    expect(deploymentWorlds({ worlds: { step45: { enabled: false }, step5: { enabled: 'true' } } })).toEqual(TINA_WORLDS);
    for (const id of ['step45', 'step5']) {
      const entries = deploymentWorlds({ worlds: { [id]: { enabled: true } } });
      const definitions = await tinaWorlds(undefined, entries);
      expect(definitions.map(d => d.id)).toEqual([...TINA_WORLDS.map(w => w.id), id]);
      expect(isBuiltinPackage('cortico-world-' + id + '-advisory')).toBe(true);
    }
  });
  it('reserves a single hot-change tool owner when a deployment opts into the workspace panel', () => {
    const workspace = { enabled: true, hotChange: { enabled: true } };
    expect(deploymentWorlds({ worlds: { workspace } })).toEqual(TINA_WORLDS.filter(w => w.id !== 'hot-change'));
    expect(() => deploymentWorlds({ worlds: { workspace, 'hot-change': { enabled: true } } }))
      .toThrow('worlds.workspace.hotChange.enabled');
    expect(deploymentWorlds({ worlds: { 'hot-change': { enabled: true } } })).toEqual(TINA_WORLDS);
  });
  it('serves exactly the UI assets advertised by each included World', () => {
    const entries = TINA_WORLDS.map(({ id, name }) => ({ kind: 'world' as const, id, packageName: name }));
    const panels = bundledWebUiAssets(entries);
    const expected: string[] = [];
    for (const p of entries) {
      const folder = join(process.cwd(), 'packages', p.packageName);
      const { cortico } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
      if (!cortico.webUiClient) continue;
      const id = 'world:' + p.id;
      expected.push(id);
      const panel = panels.find(x => x.pageId === id);
      expect(panel, id).toBeDefined();
      expect(panel!.jsBytes.equals(readFileSync(join(folder, cortico.webUiClient)))).toBe(true);
      if (cortico.webUiStyle) expect(panel!.cssBytes?.equals(readFileSync(join(folder, cortico.webUiStyle)))).toBe(true);
    }
    expect(panels.map(x => x.pageId)).toEqual(expected);
    expect(expected).toEqual(expect.arrayContaining(['world:hot-change', 'world:starpost', 'world:bloom']));
  });
});
