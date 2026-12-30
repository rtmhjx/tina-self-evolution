/** The same local World packages are linked in development and copied into the installed app. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseExtensionManifest, type ExtensionPackageJson } from 'cortico/extensions/manifest.ts';
import type { WorldDefinition, WorldSection } from 'cortico/world.ts';
import type { ModelLanguage } from './language.ts';
import { LEGACY_ADVISORIES, TINA_WORLDS, type BuiltinPackage } from './builtin-list.ts';

const modules = fileURLToPath(new URL('../node_modules/', import.meta.url));

const localized = new Set(['workspace', 'peer-stream', 'hot-change', 'step45', 'step5', 'free-search']);

/** Select legacy definitions before importing their packages. Only an explicit opt-in survives a restart. */
export function deploymentWorlds(config: {
  worlds?: Record<string, { enabled?: unknown; hotChange?: { enabled?: unknown } }>;
}): readonly BuiltinPackage[] {
  const { worlds } = config;
  const combined = worlds?.workspace?.hotChange?.enabled === true;
  if (combined && worlds?.['hot-change']?.enabled === true) {
    throw new Error('Choose one of worlds.workspace.hotChange.enabled and worlds.hot-change.enabled.');
  }
  const regular = combined ? TINA_WORLDS.filter(({ id }) => id !== 'hot-change') : TINA_WORLDS;
  return [...regular, ...LEGACY_ADVISORIES.filter(({ id }) => worlds?.[id]?.enabled === true)];
}

type Definition = WorldDefinition<WorldSection>;
async function readWorld({ name, id }: BuiltinPackage): Promise<Definition> {
  const pkg = JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')) as ExtensionPackageJson;
  const parsed = parseExtensionManifest(pkg);
  if (!parsed.ok || parsed.manifest.kind !== 'world' || parsed.manifest.api !== 6) {
    throw new Error('Expected a Cortico API 6 World in ' + name);
  }
  const world = (await import(name)).default as WorldDefinition<WorldSection>;
  if (world?.id !== id || typeof world.create !== 'function' || typeof world.defaults !== 'function') {
    throw new Error('Invalid World ' + id + ' from ' + name);
  }
  return world;
}

export async function tinaWorlds(
  language?: () => ModelLanguage, entries: readonly BuiltinPackage[] = TINA_WORLDS,
): Promise<WorldDefinition<WorldSection>[]> {
  const ids = new Set<string>();
  return Promise.all(entries.map(async entry => {
    const { id } = entry;
    if (ids.has(id)) throw new Error('Duplicate World ' + id);
    ids.add(id);
    let world = await readWorld(entry);
    if (id === 'workspace' && !entries.some(item => item.id === 'hot-change')) {
      const bridge = TINA_WORLDS.find(item => item.id === 'hot-change')!;
      const workspace = world as Definition & { withHotChange(bridge: Definition): Definition };
      world = workspace.withHotChange(await readWorld(bridge));
    }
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
