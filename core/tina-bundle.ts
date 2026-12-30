/** The same local World packages are linked in development and copied into the installed app. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseExtensionManifest, type ExtensionPackageJson } from 'cortico/extensions/manifest.ts';
import type { WorldDefinition, WorldSection } from 'cortico/world.ts';
import type { ModelLanguage } from './language.ts';
import { TINA_WORLDS } from './builtin-list.ts';

const modules = fileURLToPath(new URL('../node_modules/', import.meta.url));

const localized = new Set(['workspace', 'peer-stream', 'hot-change', 'step45', 'step5', 'free-search']);

export async function tinaWorlds(language?: () => ModelLanguage): Promise<WorldDefinition<WorldSection>[]> {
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
    if (!language || !localized.has(id)) return world;
    // Keep language live across prefix rebuilds without modifying a shared definition or user configuration.
    return {
      ...world,
      create(ctx) {
        const cfg = ctx.cfg as WorldSection & { modelLanguage?: ModelLanguage };
        const context = { ...ctx, modelLanguage: () => cfg.modelLanguage ?? language() };
        return world.create(context);
      },
    } satisfies WorldDefinition<WorldSection>;
  }));
}
