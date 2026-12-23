import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Core } from 'cortico/core/core.ts';
import { type ResponseClient, unknownMeters } from 'cortico/core/generation.ts';
import { LANGUAGES } from 'cortico/core/language.ts';
import type { World } from 'cortico/core/types.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { functionCall, functionResult, message } from 'cortico/protocol/open-responses/context.ts';
import { responseRequest } from 'cortico/protocol/open-responses/context-helpers.ts';
import { createResponse } from 'cortico/protocol/open-responses/index.ts';
import { gitInstalled } from '../../../vendor/cortico/bots/cormini/persona/workspaceGit.ts';
import definition, { type CooConfig } from '../src/index.ts';
import { reflexDb } from '../src/tina-paths.ts';

const repo = resolve(import.meta.dirname, '../../..');
let root: string;
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tina-coo-')); });
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

function counts(kind: string, dir: string) {
  return JSON.parse(execFileSync(process.execPath, [
    join(repo, 'scripts/tina-state.mjs'), kind, '--data-dir', dir,
  ], { encoding: 'utf8' }));
}

async function deployment(settings: Partial<CooConfig> = {}, llm?: ResponseClient) {
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    paths: { memory: 'workspace', data: 'separate-data' }, ...settings,
  }));
  const loaded = loadDeployment<CooConfig>(definition, root, join(repo, 'vendor/cortico'));
  const worlds: World[] = [];
  const parts = definition.build(loaded, worlds);
  const core = new Core<CooConfig>(loaded, { persona: parts.persona, worlds, llm });
  const original = core.llm.respond;
  const shutdown = async () => {
    await core.stop();
    await parts.onStop?.();
    expect(core.llm.respond).toBe(original);
  };
  cleanup.push(shutdown);
  await parts.onStart?.({ core, loaded, port: null });
  const session = parts.persona.declareSessions()[0]!;
  const tools = () => session.tools();
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools().find((candidate) => candidate.name === name)!;
    return tool.handler(args, { role: session.id, log: core.runlog.logger('test') });
  };
  const prefix = () => parts.persona.systemSegments({ now: new Date(), timezone: 'UTC', worlds: [] });
  return { loaded, core, parts, tools, call, prefix, original, session };
}

async function hotChange(dataDir: string) {
  const hot = await import(new URL('../../cortico-world-hot-change/src/world.mjs', import.meta.url).href);
  return hot.default.create({
    cfg: {
      ...hot.defaults(), enabled: true,
      registry: [{ id: 'sample', toolNames: ['sample_ping'], create: () => { throw new Error('Unexpected mount'); } }],
    },
    botDir: root, dataDir, extensionsDir: join(root, 'extensions'),
  });
}

describe('Coo with a deployment-local memory', () => {
  it('keeps manifest declarations, language settings and registered tools in sync', async () => {
    const { parts } = await deployment();
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../describe.json'), 'utf8'));
    expect(definition.describe.tools).toEqual(manifest.tools);
    const described = definition.describe.tools.map(({ name }) => name);
    expect(parts.persona.ownToolNames().every((name) => described.includes(name))).toBe(true);
    for (const tool of definition.describe.tools.filter(({ name }) => name.startsWith('mem_'))) {
      expect(JSON.stringify(tool.parameters)).not.toMatch(/reasoning|audit|includeOriginal/i);
    }
    const groups = parts.webUi!.configGroups!;
    if (typeof groups !== 'function') throw new Error('Expected localized settings');
    for (const language of LANGUAGES) {
      const tina = groups(language).find(({ id }) => id === 'tina')!;
      expect(tina.schema.properties['selfEvo.mode'].enum).toEqual(['off', 'shadow', 'active']);
      expect(tina.schema.properties['selfMem.enabled'].title).toBeTruthy();
    }
  });

  it.skipIf(!gitInstalled())('recalls explicit notes and the ledger after restart without copying chat or workspace files', async () => {
    vi.stubEnv('SELF_MEM_DIR', join(root, 'unused-global-store'));
    const bot = await deployment();
    expect(bot.tools().map((t) => t.name)).toEqual(expect.arrayContaining([
      'read_file', 'write_file', 'mem_read', 'mem_search', 'mem_note', 'mem_ledger', 'end_turn',
    ]));
    expect(bot.tools().some((t) => t.name === 'self_memory_patch')).toBe(false);
    const note = JSON.parse(String(await bot.call('mem_note', {
      title: 'Field guide', content: 'The orchard has an amber lantern.', reasoning: 'secret-reasoning-sentinel',
    })));
    expect(note.ok).toBe(true);
    await bot.call('mem_ledger', { action: 'append', text: 'Count the trees.' });
    expect(await bot.call('write_file', { path: 'todo.md', content: 'Bring an apple.' })).toMatch(/^\[written\]/);
    expect((await bot.prefix()).map((s) => s.text).join('')).not.toContain('amber lantern');
    await cleanup.pop()!();

    const fresh = await deployment();
    const found = await fresh.call('mem_search', { query: 'lantern' });
    expect(String(found)).toContain('lantern');
    const read = await fresh.call('mem_read', { ref: note.ref, detail: 'audit', includeReasoning: true });
    expect(String(read)).toContain('amber lantern');
    expect(String(read)).not.toContain('secret-reasoning-sentinel');
    expect(String(await fresh.call('mem_ledger', { action: 'read' }))).toContain('Count the trees');
    expect(await fresh.call('read_file', { path: 'todo.md' })).toContain('Bring an apple');
    expect(existsSync(join(fresh.loaded.memoryDir, 'self-mem'))).toBe(false);
    expect(existsSync(join(root, 'unused-global-store'))).toBe(false);
    const stats = counts('memory', fresh.loaded.dataDir);
    expect(stats).toMatchObject({ initialized: true, sourceCount: 0 });
    expect(stats.noteCount).toBeGreaterThan(0);
    expect(JSON.stringify(fresh.parts.webUi?.status?.())).not.toContain('lantern');
  });

  it.skipIf(!gitInstalled())('adds only an explicitly enabled SELF.md to the next prefix', async () => {
    const bot = await deployment({ selfMem: { enabled: true, allowSelfPatch: true } });
    await bot.call('self_memory_patch', {
      action: 'promote', newText: 'Example preference for citrus.', reason: 'User approved this example.',
    });
    expect((await bot.prefix()).find(({ title }) => title === 'SELF.md')?.text).toContain('Example preference for citrus');
    expect(existsSync(join(bot.loaded.memoryDir, 'SELF.md'))).toBe(false);
  });

  it('leaves no new stores or request wrapper when disabled', async () => {
    const bot = await deployment({ selfMem: { enabled: false, allowSelfPatch: true }, selfEvo: { mode: 'off' } });
    expect(bot.tools().map((t) => t.name).filter((name) => /^(mem_|self_memory_)/.test(name))).toEqual([]);
    expect(bot.core.llm.respond).toBe(bot.original);
    expect((await bot.prefix()).some(({ title }) => title === 'SELF.md')).toBe(false);
    for (const kind of ['memory', 'evolution']) expect(counts(kind, bot.loaded.dataDir)).toEqual({ kind, initialized: false });
    for (const name of ['self-mem', 'self-evo']) expect(existsSync(join(bot.loaded.dataDir, name))).toBe(false);
  });
});

describe('Coo procedural guidance', () => {
  it.skipIf(!gitInstalled())('runs a full turn with transient advice and a durable note in the actual Core loop', async () => {
    const sent: string[] = [];
    const sequence = [
      { name: 'world_hot_change', args: { action: 'call', id: 'sample', tool: 'sample_ping', args: {} } },
      { name: 'mem_note', args: { title: 'Sample', content: 'The sample needs a mount.' } },
      { name: 'end_turn', args: {} },
    ];
    const bot = await deployment({ selfEvo: { mode: 'active' } }, {
      async respond(request) {
        const n = sent.push(JSON.stringify(request.input));
        const step = sequence[n - 1] ?? sequence[2];
        const origin = { instance: 'offline', module: 'test', model: 'gpt-4.1', compatibilityDomain: 'local' };
        const response = createResponse('response-' + n, request);
        response.status = 'completed';
        response.output = [{
          type: 'function_call', name: step.name, arguments: JSON.stringify(step.args),
          id: 'fc-' + n, call_id: 'call-' + n, status: 'completed',
        }];
        return {
          response, origin,
          attempts: [{
            id: 'attempt-' + n, generationId: response.id, ordinal: 0, origin, startedAt: new Date().toISOString(),
            elapsedMs: 1, requestId: null, responseId: response.id, outcome: 'completed', status: 200,
            serviceTier: null, meters: unknownMeters(), charges: [],
          }],
        };
      },
    });
    const { loaded, core } = bot;
    loaded.config.providers = {
      offline: { kind: 'openai-responses-compat', baseUrl: 'https://offline.invalid', spec: { model: 'gpt-4.1', thinking: false } },
    };
    loaded.config.activeProvider = 'offline';
    await core.mountWorld(await hotChange(loaded.dataDir));
    expect(await core.start()).toEqual([]);
    const event = core.store.append({
      type: 'test.message', ts: new Date().toISOString(), source: 'test', origin: 'external', text: 'Continue.',
    });
    core.bus.push({ event }, { trigger: 'flush' });
    await expect.poll(() => bot.parts.webUi?.status?.()).toMatchObject({
      tina: { evolution: { beforeCalls: 3, afterCalls: 3, activeInjected: 1, failOpenErrors: 0 } },
    });
    expect(sent[1]).toContain('world-operator-mount-discipline');
    expect(sent[2]).not.toContain('world-operator-mount-discipline');
    expect(JSON.stringify(core.session.records)).not.toContain('world-operator-mount-discipline');
    expect(counts('memory', loaded.dataDir)).toMatchObject({ sourceCount: 0, noteCount: 1 });
  });

  it.each(['shadow', 'active'] as const)('handles a hot-mounted World and a provider change in %s mode', async (mode) => {
    const bot = await deployment(mode === 'active' ? { selfEvo: { mode } } : {});
    const { core, loaded, tools, call } = bot;
    const spec = { model: 'gpt-4.1', contextWindow: 200_000, thinking: false };
    loaded.config.providers = {
      first: { kind: 'openai-responses-compat', baseUrl: 'https://first.invalid', spec },
      next: { kind: 'openai-responses-compat', baseUrl: 'https://next.invalid', spec },
    };
    loaded.config.activeProvider = 'first';
    const sent: { url: string; input: unknown[] }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ url, input: JSON.parse(String(init.body)).input });
      return new Response(JSON.stringify({
        id: 'resp_ok', model: spec.model, status: 'completed',
        output: [{ type: 'message', id: 'msg_ok', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
    const context = [message('system', 'Stable prefix'), message('user', 'Continue')];
    const options = { nativeSpec: spec, context, sessionId: 'test-session', role: bot.session.id };
    const fork = core.llm.bind!();
    await core.llm.respond(responseRequest(spec, context, tools()), options);
    expect(sent[0].url).toContain('first.invalid');

    const world = await hotChange(loaded.dataDir);
    await world.start();
    await core.mountWorld(world);
    const args = { action: 'call', id: 'sample', tool: 'sample_ping', args: {} };
    const failure = await call('world_hot_change', args);
    if (typeof failure === 'string') throw new Error('Expected a structured failure');
    expect(failure.text).toContain('ERR_WORLD_NOT_MOUNTED');
    context.push(functionCall('test-call', 'world_hot_change', JSON.stringify(args)), functionResult('test-call', failure.text));
    const request = responseRequest(spec, context, tools());
    const stored = structuredClone({ request, context });
    loaded.config.activeProvider = 'next';
    await core.llm.respond(request, options);
    expect(sent[1].url).toContain('next.invalid');
    expect({ context, request }).toEqual(stored);
    const card = 'world-operator-mount-discipline';
    expect(JSON.stringify(sent[1].input.at(-1)).includes(card)).toBe(mode === 'active');
    expect(JSON.stringify(sent[1].input.slice(0, -1))).not.toContain(card);
    await fork.respond(request, { ...options, role: 'fork' });
    expect(sent[2].url).toContain('first.invalid');
    expect(JSON.stringify(sent[2].input)).not.toContain(card);
    await call('end_turn', {});
    expect(bot.parts.webUi?.status?.()).toMatchObject({
      tina: { evolution: { mode, beforeCalls: 2, afterCalls: 2, failOpenErrors: 0 } },
    });
    expect(existsSync(reflexDb(loaded.dataDir))).toBe(true);
    const stats = counts('evolution', loaded.dataDir);
    expect(stats[mode === 'active' ? 'injectedTurns' : 'shadowTriggers']).toBeGreaterThan(0);
    await core.unmountWorld(world.id);
    await world.stop();
    expect(tools().some(({ name }) => name === 'world_hot_change')).toBe(false);
  });
});
