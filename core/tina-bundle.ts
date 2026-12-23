/** The same local World packages are linked in development and copied into the installed app. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseExtensionManifest, type ExtensionPackageJson } from 'cortico/extensions/manifest.ts';
import type { WorldDefinition, WorldSection } from 'cortico/world.ts';
import { TINA_WORLDS } from './builtin-list.ts';

const modules = fileURLToPath(new URL('../node_modules/', import.meta.url));

export async function tinaWorlds(): Promise<WorldDefinition<WorldSection>[]> {
  const ids = new Set<string>();
  return Promise.all(TINA_WORLDS.map(async ({ name, id }) => {
    const pkg = JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')) as ExtensionPackageJson;
    const parsed = parseExtensionManifest(pkg);
    if (!parsed.ok || parsed.manifest.kind !== 'world' || parsed.manifest.api !== 6) {
      throw new Error('Expected a Cortico API 6 World in ' + name);
    }
    const world = (await import(name)).default as WorldDefinition<WorldSection>;
    if (world?.id !== id || typeof world.create !== 'function' || typeof world.defaults !== 'function' || ids.has(id)) {
      throw new Error('Invalid or duplicate World ' + id + ' from ' + name);
    }
    ids.add(id);
    return world;
  }));
}
