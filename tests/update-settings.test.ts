import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createBot, type Bot, type BotDefinition } from 'cortico/bot.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { withWorlds, type WorldDefinition } from 'cortico/world.ts';
import { CONSOLE } from 'cortico/worlds/console/definition.ts';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { CorminiConfig } from '../vendor/cortico/bots/cormini/index.ts';
import { serviceDefaults, serviceProperties, services, watchService, type UpdateConfig } from '../core/update-settings.ts';

type Config = CorminiConfig & UpdateConfig;
const CORTICO = resolve(import.meta.dirname, '../vendor/cortico');
let dir: string;
let bot: Bot<Config>;
let definition: BotDefinition<Config>;
let base: string;
const options = {
  COOPANION_SELF_UPDATE: '1',
  TINA_OTA_ORIGIN: 'https://updates.example',
  TINA_OTA_FINGERPRINT: 'f'.repeat(64),
  TINA_TELEMETRY_ORIGIN: 'http://127.0.0.1:8790',
};
const targets = services(options);

it('requires each product to opt in even with the same host and the same signing key', () => {
  const editions = (['tina-self-evolution', 'tina-learning', 'tina-personal'] as const)
    .map(slug => services(options, slug));
  expect(new Set(editions.map(e => e.telemetry?.key)).size).toBe(3);
  expect(new Set(editions.map(e => e.autoUpdate?.key)).size).toBe(3);
  for (const target of editions) {
    expect(target.autoUpdate?.fingerprint).toBe(options.TINA_OTA_FINGERPRINT);
    expect(Object.values(serviceDefaults(target))).toEqual([false, false]);
  }
});
const updates = targets.autoUpdate!;
const usage = targets.telemetry!;
const updateKey = 'companion.' + updates.key;
const usageKey = 'companion.' + usage.key;
const changes: boolean[] = [];
const usageChanges: boolean[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coo-update-settings-'));
  mkdirSync(join(dir, 'providers', 'fixture'), { recursive: true });
  writeFileSync(join(dir, 'providers', 'fixture', 'config.json'), JSON.stringify({ kind: 'openai-responses-compat', baseUrl: 'http://127.0.0.1:9/v1', spec: { model: 'test-model', thinking: false } }));
  // Legacy flags have no recipient or publisher.
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ activeProvider: 'fixture', companion: { telemetry: true, autoUpdate: true } }));
  const cormini = (await import(join(CORTICO, 'bots', 'cormini', 'index.ts'))).default as BotDefinition<CorminiConfig>;
  definition = withWorlds<Config>({
    ...cormini,
    defaults: () => ({ ...cormini.defaults(), companion: serviceDefaults(targets) }),
    build: (loaded, worlds) => {
      const parts = cormini.build(loaded, worlds);
      const group: ConfigGroup = { id: 'companion', owner: 'persona', schema: { type: 'object', title: 'Coopanion', properties: serviceProperties(targets, 'en') } };
      return { ...parts, webUi: { ...parts.webUi, configGroups: [group] } };
    },
  }, [CONSOLE] as WorldDefinition[]);
  const loaded = loadDeployment(definition, dir, CORTICO);
  loaded.config.web.port = 0;
  watchService(loaded.config, updates, (enabled) => changes.push(enabled));
  watchService(loaded.config, usage, (enabled) => usageChanges.push(enabled));
  bot = createBot(loaded, definition);
  bot.core.bus.setPaused(true);
  base = `http://127.0.0.1:${(await bot.start()).port}`;
});

afterAll(async () => {
  await bot?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function group() {
  const result = await (await fetch(`${base}/api/config`)).json() as { groups: { group: ConfigGroup; values: Record<string, unknown> }[] };
  return result.groups.find((g) => g.group.id === 'companion')!;
}

async function save(key: string, enabled: boolean): Promise<void> {
  const response = await fetch(`${base}/api/config`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: 'companion', values: { [key]: enabled } }),
  });
  expect(response.status).toBe(200);
}

describe('per-destination consent', () => {
  it('offers only the configured targets, ignores unscoped flags and toggles one recipient at a time', async () => {
    const initial = await group();
    expect(initial.values).toEqual({ [updateKey]: false, [usageKey]: false });
    expect(initial.group.schema.properties[updateKey]?.description).toContain(updates.origin);
    expect(initial.group.schema.properties[updateKey]?.description).toContain(options.TINA_OTA_FINGERPRINT);
    expect(initial.group.schema.properties[usageKey]?.description).toContain(usage.origin + usage.reportPath);
    expect(changes).toEqual([false]);
    expect(usageChanges).toEqual([false]);
    await save(usageKey, true);
    await save(updateKey, true);
    await save(usageKey, false);
    expect(changes).toEqual([false, true]);
    expect(usageChanges).toEqual([false, true, false]);
    expect((await group()).values).toEqual({ [updateKey]: true, [usageKey]: false });
    const persisted = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(persisted.companion).toMatchObject({ [updates.key]: true, [usage.key]: false });
    const loaded = loadDeployment(definition, dir, CORTICO);
    const afterReload: boolean[] = [];
    watchService(loaded.config, updates, (enabled) => afterReload.push(enabled));
    expect(afterReload).toEqual([true]);
    await save(updateKey, false);
    expect(changes).toEqual([false, true, false]);
  });

  it('requires a fresh grant for a different receiver, origin or signing key', () => {
    expect(services({ ...options, TINA_TELEMETRY_ORIGIN: 'https://stats.example' }).telemetry?.key).not.toBe(usage.key);
    expect(services({ ...options, TINA_OTA_ORIGIN: 'https://other.example' }).autoUpdate?.key).not.toBe(updates.key);
    expect(services({ ...options, TINA_OTA_FINGERPRINT: 'a'.repeat(64) }).autoUpdate?.key).not.toBe(updates.key);
    expect(services({ ...options, TINA_TELEMETRY_ORIGIN: usage.origin + '/' }).telemetry).toEqual(usage);
  });

  it('omits services with no destination, old URLs, unsupported builds or a missing trust anchor', () => {
    expect(serviceProperties(services({}), 'en')).toEqual({});
    expect(serviceDefaults(services({ COOPANION_TELEMETRY_URL: usage.origin }))).toEqual({});
    expect(services({ ...options, COOPANION_SELF_UPDATE: '0' }).autoUpdate).toBeUndefined();
    expect(services({ ...options, TINA_OTA_FINGERPRINT: '' }).autoUpdate).toBeUndefined();
    for (const invalid of ['http://example.org', 'https://key@example.org', 'https://a.example/path', 'https://a.example?q=1', 'file:///tmp']) {
      expect(services({ TINA_TELEMETRY_ORIGIN: invalid }).telemetry).toBeUndefined();
    }
  });
});
