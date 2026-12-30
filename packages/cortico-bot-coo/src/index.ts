/**
 * Coo's bot definition: Cormini's with Coo's Persona class (`persona.ts`), Coo's defaults and the Worlds Coo
 * is made for. The self-descriptions a workspace starts from are in `personas.ts`.
 *
 * `COOPANION_VERSION` in the environment is the version of the app that runs the bot; `build` tags the
 * workspace with it (`snapshot` in persona.ts).
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BotDefinition, BotParts } from 'cortico/bot.ts';
import type { LoadedConfig } from 'cortico/core/config.ts';
import type { World } from 'cortico/core/types.ts';
import { cormini, type CorminiConfig } from './cormini.ts';
import { coopanionPersona, type CoopanionPersona } from './persona.ts';
import { deploymentMemory, memoryDescriptions, type MemoryConfig } from './tina-memory.ts';
import { deploymentEvolution, type EvolutionConfig } from './tina-evolution.ts';
import { workspaceDescription } from './model-text.ts';
import { key } from './review/facts.ts';
import { reviewDescription } from './review/tool.ts';
import { tinaConfigGroup } from './strings-tina.ts';

export { bindMemory, type MemoryHost } from './tina-memory.ts';
export { coopanionPersona, type CoopanionPersona } from './persona.ts';
export { AVATAR_FILE, PERSONAS, applyPersona, followLanguage, personaFile, personaOf, seedPersona, type PersonaId } from './personas.ts';

/** Coo's config: Cormini's keys, with the defaults below. */
export type CooConfig = CorminiConfig & { selfMem?: MemoryConfig; selfEvo?: EvolutionConfig };
/** What `build` returns: Cormini's parts, the Persona being Coo's. */
export interface CooParts extends BotParts<CooConfig> { persona: CoopanionPersona }

export const DISPLAY_NAME = 'Coo';
export const CONSOLE_PORT = 17788;
/** The app's version, as the Electron main process passes it; `dev` in a development run. */
const APP_VERSION = process.env.COOPANION_VERSION ?? 'dev';

const base = await cormini();
const Persona = coopanionPersona(base.Cormini);

/** A headless host supplies the shared store and role instructions. Assembly,
 * evolution, mounted World tools and shutdown stay identical to the desktop. */
export interface CooHost {
  memory: ReturnType<typeof deploymentMemory>;
  instructions: string;
}

export function buildCoo(loaded: LoadedConfig<CooConfig>, worlds: World[], host?: CooHost): CooParts {
  const cfg = loaded.config;
  const persona = new Persona({
    memoryDir: loaded.memoryDir,
    context: () => cfg.context,
    rounds: {
      soft: cfg.rounds.soft === 0 ? Infinity : cfg.rounds.soft,
      hard: cfg.rounds.hard === 0 ? Infinity : cfg.rounds.hard,
    },
    worlds,
    orientationFile: fileURLToPath(new URL('../seed/ORIENTATION.md', import.meta.url)),
    orientationOverrideFile: join(loaded.rootDir, 'prompts', 'ORIENTATION.md'),
    firstTurnDir: join(loaded.rootDir, 'prompts'),
    tickDelayMs: () => (cfg.tick.intervalMinutes === null ? null : cfg.tick.intervalMinutes * 60_000),
  });
  persona.snapshot(APP_VERSION);
  const memory = host?.memory ?? deploymentMemory(loaded.dataDir, cfg.selfMem, persona.gitAvailable());
  const evolution = deploymentEvolution(loaded.dataDir, cfg.selfEvo, memory, () => {
    const entry = cfg.providers[cfg.activeProvider];
    return key(cfg.activeProvider, entry?.kind, entry?.baseUrl, entry?.serviceTier);
  });
  persona.configureTina(memory, evolution, host?.instructions);
  return {
    persona,
    onStart: ({ core }) => {
      evolution.attach(core.llm, core.store, core.session);
      persona.startRhythm();
    },
    onStop: async () => {
      persona.stopRhythm();
      evolution.close();
      await memory.close();
    },
    webUi: {
      configGroups: (language) => [base.contextGroup(language), tinaConfigGroup(language)],
      status: () => ({
        context: { maxTokens: cfg.context.maxTokens, softRatio: cfg.context.softRatio },
        tina: { memoryEnabled: memory.enabled, evolution: evolution.status() },
      }),
    },
  };
}

const definition = {
  ...base.definition,
  id: 'coo',
  // the console, the desktop pet, and the World the app speaks to Coo through
  declares: ['console', 'desktop-pet'],
  // Cormini's tools under the same names; the memory differs by PARTNER.md and the version history
  describe: {
    tools: [...(base.definition.describe?.tools ?? []).map(workspaceDescription), ...memoryDescriptions, reviewDescription],
    memory: {
      form: {
        zh: '工作区目录里的文本文件,有 Git 时每次改动存为一个版本;CONSTITUTION.md、PARTNER.md 与文件清单进系统前缀,其余按需用文件工具读写。',
        en: 'Text files in a workspace directory, each change kept as a version where Git is available; CONSTITUTION.md, PARTNER.md and the file listing are in the system prefix, the rest is read and written with the file tools.',
      },
    },
  },
  defaults: () => ({
    ...base.definition.defaults(),
    selfMem: { enabled: true, allowSelfPatch: false },
    selfEvo: { mode: 'shadow' },
    displayName: DISPLAY_NAME,
    web: { port: CONSOLE_PORT, theme: 'mint' },
    // Only explicit round budgets add a reminder or stop a batch. Core still owns context handoff.
    rounds: { soft: 0, hard: 0 },
    context: { ...base.definition.defaults().context, maxTokens: 128_000, keepRatio: 0.25 },
  }),
  build: buildCoo,
} satisfies BotDefinition<CooConfig>;

export default definition;
