import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TINA_WORLDS, isBuiltinPackage } from '../core/builtin-list.ts';
import { bundledWebUiAssets } from '../core/bundled-panels.ts';
import { tinaWorlds } from '../core/tina-bundle.ts';

describe('Tina distribution', () => {
  it('loads the pinned definitions without a registry or an extension directory', async () => {
    const definitions = await tinaWorlds();
    expect(definitions.map(d => d.id)).toEqual([
      'workspace', 'peer-stream', 'hot-change', 'step45', 'step5', 'fast-cua', 'free-search', 'milkcoo-app', 'starpost', 'bloom',
    ]);
    expect(new Set(definitions.map(d => d.id)).size).toBe(definitions.length);
    for (const { name } of TINA_WORLDS) expect(isBuiltinPackage(name)).toBe(true);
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
