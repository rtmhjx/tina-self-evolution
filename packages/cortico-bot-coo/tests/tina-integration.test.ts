import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { reflexDb, reviewDb } from '../src/tina-paths.ts';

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
    const { parts, tools } = await deployment();
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../describe.json'), 'utf8'));
    expect(definition.describe.tools).toEqual(manifest.tools);
    const described = definition.describe.tools.map(({ name }) => name);
    expect(parts.persona.ownToolNames().every((name) => described.includes(name))).toBe(true);
    for (const tool of definition.describe.tools.filter(({ name }) => name.startsWith('mem_'))) {
      expect(JSON.stringify(tool.parameters)).not.toMatch(/reasoning|audit|includeOriginal/i);
    }
    // The same relative path can name a completely different host file.
    const files = new Set(['read_file', 'write_file', 'append_file', 'edit_file', 'move_file', 'delete_file',
      'list_files', 'glob_files', 'grep_files', 'save_blob']);
    for (const tool of tools()) {
      if (!files.delete(tool.name)) continue;
      const listed = definition.describe.tools.find(item => item.name === tool.name)!;
      expect(tool.description).toContain('Bot workspace');
      expect(listed.description).toBe(tool.description);
      expect(listed.parameters).toEqual(tool.parameters);
      expect(JSON.stringify(tool.parameters)).not.toMatch(/your workspace|the workspace|whole workspace/);
    }
    expect(files.size).toBe(0);
    const groups = parts.webUi!.configGroups!;
    if (typeof groups !== 'function') throw new Error('Expected localized settings');
    for (const language of LANGUAGES) {
      const tina = groups(language).find(({ id }) => id === 'tina')!;
      expect(tina.schema.properties['selfEvo.mode'].enum).toEqual(['off', 'shadow', 'active']);
      expect(tina.schema.properties['selfMem.enabled'].title).toBeTruthy();
    }
  });

  it('inserts a separator before a Bot append only when the existing text needs it', async () => {
    const bot = await deployment();
    const path = 'updates.txt';
    const file = join(bot.loaded.memoryDir, path);
    const append = (content: string) => bot.call('append_file', { path, content });
    expect(await append('first')).toMatch(/^\[appended\]/);
    expect(readFileSync(file, 'utf8')).toBe('first');
    await append('second\n');
    await append('third');
    expect(readFileSync(file, 'utf8')).toBe('first\nsecond\nthird');
    // The supplied text stays intact, even if it begins with its own newline.
    await append('\nfourth');
    expect(readFileSync(file, 'utf8')).toBe('first\nsecond\nthird\n\nfourth');
  });

  it.skipIf(!gitInstalled())('recalls explicit notes and the ledger after restart without copying chat or workspace files', async () => {
    vi.stubEnv('SELF_MEM_DIR', join(root, 'unused-global-store'));
    const bot = await deployment();
    expect(bot.tools().map((t) => t.name)).toEqual(expect.arrayContaining([
      'read_file', 'write_file', 'mem_read', 'mem_search', 'mem_note', 'mem_ledger', 'end_turn',
    ]));
    expect(bot.tools().some((t) => t.name === 'self_memory_patch')).toBe(false);
    const rejected = await bot.call('mem_note', {
      title: 'Hidden', content: 'Not saved.', reasoning: 'secret-reasoning-sentinel',
    });
    expect(rejected).toMatchObject({ failed: true });
    expect(JSON.stringify(rejected)).not.toContain('secret-reasoning-sentinel');
    const note = JSON.parse(String(await bot.call('mem_note', {
      title: 'Field guide', content: 'The orchard has an amber lantern.',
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

  it.skipIf(!gitInstalled())('preserves the selected ledger and note sections on incomplete or stale edits', async () => {
    const { call } = await deployment();
    const ledger = async () => JSON.parse(String(await call('mem_ledger', { action: 'read' })));
    const set = { action: 'set', section: 'Keys' };
    await call('mem_ledger', { ...set, text: 'Green bicycle' });
    const before = await ledger();
    expect(before.content).toContain('Green bicycle');
    expect(before.revision).toMatch(/^[a-f0-9]{16}$/);
    for (const [fields, error] of [
      [set, 'MISSING_LEDGER_TEXT'],
      [{ ...set, text: null }, 'INVALID_LEDGER_TEXT'],
      [{ action: 'replace', oldText: 'bicycle', text: 'bike' }, 'UNKNOWN_FIELD'],
    ] as const) {
      const rejected = await call('mem_ledger', fields);
      expect(rejected).toMatchObject({ failed: true });
      expect(JSON.parse((rejected as { text: string }).text)).toMatchObject({ ok: false, error });
      expect(await ledger()).toEqual(before);
    }
    await call('mem_ledger', { action: 'append', text: '\n## Other\nYellow car', expectedRevision: before.revision });
    const next = await ledger();
    const stale = await call('mem_ledger', { ...set, text: '', expectedRevision: before.revision });
    expect(stale).toMatchObject({ failed: true });
    expect(JSON.parse((stale as { text: string }).text)).toMatchObject({
      error: 'LEDGER_REVISION_CONFLICT', currentRevision: next.revision,
    });
    expect(await ledger()).toEqual(next);
    await call('mem_ledger', { ...set, text: '', expectedRevision: next.revision });
    const last = await ledger();
    expect(last.content).not.toContain('Green bicycle');
    expect(last.content).toContain('Yellow car');

    const { ref } = JSON.parse(String(await call('mem_note', { title: 'Places', content: '## A\nBerlin\n\n## B\nTokyo' })));
    const note = async () => JSON.parse(String(await call('mem_read', { ref })));
    const original = await note();
    const pick = { id: ref.slice('note:'.length), section: 'A' };
    for (const fields of [pick, { ...pick, content: null }, { ...pick, content: '  ' }]) {
      expect(await call('mem_note', fields)).toMatchObject({ failed: true });
      expect(await note()).toEqual(original);
    }
    await call('mem_note', { ...pick, content: '' });
    const edited = await note();
    expect(edited.rev).not.toBe(original.rev);
    expect(edited.content).not.toContain('Berlin');
    expect(edited.content).toContain('Tokyo');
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
    await expect.poll(() => bot.parts.webUi?.status?.(), { timeout: 15_000 }).toMatchObject({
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
    expect(JSON.stringify(sent[1].input.at(-1))).not.toContain(card);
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
    // Switching endpoints discards the first provider's pending tool failure.
    expect(stats.injectedTurns).toBe(0);
    await core.unmountWorld(world.id);
    await world.stop();
    expect(tools().some(({ name }) => name === 'world_hot_change')).toBe(false);
  });
});

type Step = { name: string; args?: Record<string, unknown>; raw?: string };

/** Script only the provider. The real Core chooses the tools, runs them and stores the results. */
async function script(settings: Partial<CooConfig>, decide: (n: number, tail: string) => Step | Step[], eagerAt = 0) {
  const sent: string[] = [];
  const offeredTo: string[] = [];
  let streamed = false;
  const bot = await deployment(settings, {
    async respond(request, options) {
      if (Array.isArray(request.input)) {
        for (const item of request.input) {
          if (item.type === 'function_call_output' && String(item.output).includes('[Local procedure')) offeredTo.push(item.call_id);
        }
      }
      const tail = Array.isArray(request.input) ? request.input.at(-1) : undefined;
      const last = tail && typeof tail === 'object' && 'output' in tail ? String(tail.output) : '';
      const n = sent.push(last);
      const step = decide(n, last);
      const origin = { instance: 'test', module: 'test', model: 'fixture', compatibilityDomain: 'local' };
      const response = createResponse('response-' + n, request);
      response.status = 'completed';
      response.output = (Array.isArray(step) ? step : [step]).map((action, i) => ({
        type: 'function_call' as const, name: action.name, arguments: action.raw ?? JSON.stringify(action.args ?? {}),
        id: 'fc-' + n + '-' + i, call_id: 'op-' + n + '-' + i, status: 'completed' as const,
      }));
      if (eagerAt === n) {
        options?.onEvent?.({ type: 'response.output_item.done', output_index: 0, item: response.output[0], sequence_number: 2 });
        const db = new DatabaseSync(reviewDb(loaded.dataDir), { readOnly: true });
        try {
          // Require a real recorded retry or recall before the provider resolves.
          const result = db.prepare('SELECT 1 FROM trials WHERE next IS NOT NULL OR recalled=1');
          await expect.poll(() => !!result.get(), { timeout: 4_000 }).toBe(true);
          streamed = true;
        } finally { db.close(); }
      }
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
  const { core, loaded } = bot;
  loaded.config.providers = {
    local: { kind: 'openai-responses-compat', baseUrl: 'https://test.invalid', spec: { model: 'fixture', thinking: false } },
  };
  loaded.config.activeProvider = 'local';
  if (eagerAt) await core.mountWorld({
    id: 'local-output', tools: () => [], envPromptVars: () => null,
    async start() {}, async stop() {}, outputTap: () => ({ onEvent() {}, externalizes: () => false }),
  });
  expect(await core.start()).toEqual([]);
  const event = core.store.append({
    type: 'console.message', source: 'console', origin: 'internal', ts: new Date().toISOString(), text: 'Test.',
  });
  core.bus.push({ event }, { trigger: 'flush' });
  return { ...bot, sent, offeredTo, get streamed() { return streamed; } };
}

describe('Local procedures in the actual tool loop', () => {
  it.skipIf(!gitInstalled()).each([
    { mode: 'shadow', hints: {}, expected: false },
    { mode: 'active', hints: {}, expected: true },
    { mode: 'active', hints: { maxCardsPerRound: 0 }, expected: false },
    { mode: 'active', hints: { maxTokensPerSession: 0 }, expected: false },
  ] as const)('collects a recurring problem without a scheduled call in $mode with $hints', async ({ mode, hints, expected }) => {
    const failure = { name: 'edit_file', args: { path: 'missing.md', old_string: 'a', new_string: 'b' } };
    const bot = await script({ selfEvo: { mode, ...hints } }, n => {
      if (n === 1 || n === 3 || n === 5) return failure;
      if (n === 6) return { name: 'tina_review', args: { action: 'summary', tool: failure.name } };
      return { name: 'end_turn' };
    });
    const done = async (n: number) => {
      await expect.poll(() => bot.parts.webUi?.status?.(), { timeout: 15_000 }).toMatchObject({
        tina: { evolution: { afterCalls: n, reviewErrors: 0 } },
      });
    };
    const deliver = () => {
      const event = bot.core.store.append({
        type: 'console.message', source: 'console', origin: 'internal', ts: new Date().toISOString(), text: 'New exercise',
      });
      bot.core.bus.push({ event }, { trigger: 'flush' });
    };
    await done(2);
    deliver();
    await done(4);
    deliver();
    await done(7);
    expect(bot.sent[1]).not.toContain('[Local review]');
    expect(bot.sent[3].includes('[Local review]')).toBe(expected);
    expect(bot.sent[5]).not.toContain('[Local review]');
    expect(JSON.parse(bot.sent[6])).toMatchObject({
      totals: { tasks: 0, deliveries: 3 },
      inquiries: [{ source: 'console', basis: 'delivery', tool: 'edit_file', mounted: true, promptPrepared: expected }],
    });
    expect(JSON.stringify(bot.core.session.records)).not.toContain('[Local review]');
  });

  it('continues past the former reminder and stop counts until the model ends its batch', async () => {
    const bot = await script({}, n => ({ name: n <= 42 ? 'list_files' : 'end_turn' }));
    await expect.poll(() => bot.parts.webUi?.status?.(), { timeout: 15_000 }).toMatchObject({
      tina: { evolution: { beforeCalls: 43, afterCalls: 43, reviewErrors: 0, activeInjected: 0 } },
    });
    expect(bot.sent.join('')).not.toContain('configured request reminder');
  });

  it('respects explicit request budgets', async () => {
    const bot = await script({ rounds: { soft: 2, hard: 5 } }, () => ({ name: 'list_files' }));
    await expect.poll(() => bot.parts.webUi?.status?.(), { timeout: 15_000 }).toMatchObject({
      tina: { evolution: { beforeCalls: 5, afterCalls: 5 } },
    });
    expect(bot.sent[2]).toContain('configured request reminder');
  });

  it.skipIf(!gitInstalled()).each(['active', 'shadow'] as const)('pins, reads and measures a real note in %s mode', async mode => {
    let ref = '', rev = '', id = '', change = 0;
    const fail = { name: 'edit_file', args: { path: 'missing.md', old_string: 'before', new_string: 'after' } };
    const review = (args: Record<string, unknown>) => ({ name: 'tina_review', args });
    const bot = await script({ selfEvo: { mode } }, (n, last) => {
      switch (n) {
        case 1: return { name: 'mem_note', args: { title: 'Procedure', content: 'Sample procedure v1.' } };
        case 2: {
          ({ ref, rev } = JSON.parse(last));
          return review({ action: 'try', tool: fail.name, ref, rev });
        }
        case 3: {
          ({ id, change } = JSON.parse(last));
          return review({ action: 'adopt', tool: fail.name, change });
        }
        case 4: {
          ({ change } = JSON.parse(last));
          return { name: 'mem_note', args: { id: ref, content: 'Sample procedure v2.' } };
        }
        case 5: return fail;
        case 6: return { name: 'mem_read', args: { ref, rev } };
        case 7: return fail;
        case 8: return review({ action: 'measure', id });
        case 9: return review({ action: 'undo', tool: fail.name, change });
        default: return { name: 'end_turn' };
      }
    }, 6);
    await expect.poll(() => bot.sent.length, { timeout: 15_000 }).toBe(10);
    expect(bot.streamed).toBe(true);
    expect(bot.sent[5].includes('[Local procedure')).toBe(mode === 'active');
    expect(bot.sent[5]).not.toContain('Sample procedure');
    expect(bot.sent[6]).toContain('Sample procedure v1.');
    expect(bot.sent[6]).not.toContain('Sample procedure v2.');
    expect(bot.sent[7]).not.toContain('[Local procedure');
    expect(JSON.parse(bot.sent[8])).toMatchObject({
      ref, rev, id, comparison: [{
        basis: 'delivery', arm: mode === 'active' ? 'adopted' : 'shadow', cases: 1, recalled: 1,
        noRetry: 0, results: { failed: 1 },
      }],
    });
    expect(counts('review', bot.loaded.dataDir)).toMatchObject({
      lastRecordingMode: mode, offered: mode === 'active' ? 1 : 0, retries: 1, reads: 1,
      versions: 1, independentTasks: 0, deliveries: 1, unfinished: 0,
    });
    expect(JSON.parse(bot.sent[9])).toMatchObject({ id, stage: 'trial' });
    expect(JSON.stringify(bot.core.session.records)).not.toContain('[Local procedure');
    expect(bot.parts.webUi?.status?.()).toMatchObject({ tina: { evolution: { reviewErrors: 0 } } });
  });

  it.skipIf(!gitInstalled())('handles a mixed response, skipped calls and an eager retry in the same Core', async () => {
    let id = '';
    const step = { name: 'edit_file', args: { path: 'missing.md', old_string: 'a', new_string: 'b' } };
    const review = (args: Record<string, unknown>) => ({ name: 'tina_review', args });
    const bot = await script({ selfEvo: { mode: 'active' } }, (n, last) => {
      switch (n) {
        case 1: return { name: 'mem_note', args: { title: 'Trial', content: 'Synthetic guidance.' } };
        case 2: return review({ action: 'try', tool: step.name, ref: JSON.parse(last).ref });
        case 3:
          id = JSON.parse(last).id;
          return review({ action: 'adopt', tool: step.name, change: JSON.parse(last).change });
        case 4: return [{ name: 'missing_tool' }, { name: 'list_files', raw: '{' }, step, { name: 'list_files' }];
        case 5: return step;
        case 6: return review({ action: 'measure', id });
        case 7: return review({ action: 'summary' });
        default: return { name: 'end_turn' };
      }
    }, 5);
    await expect.poll(() => bot.sent.length, { timeout: 15_000 }).toBe(8);
    expect(bot.streamed).toBe(true);
    expect(bot.offeredTo).toEqual(['op-4-2']);
    expect(JSON.parse(bot.sent[6]).comparison).toMatchObject([{ cases: 1, noRetry: 0, results: { failed: 1 } }]);
    expect(JSON.parse(bot.sent[7]).skipped).toEqual([
      { reason: 'invalid_arguments', count: 1 }, { reason: 'unknown_tool', count: 1 },
    ]);
  });

  it('derives the handbook from active capabilities and retains a custom orientation', async () => {
    const bot = await deployment({ selfMem: { enabled: false }, selfEvo: { mode: 'off' } });
    const text = (await bot.prefix()).map(s => s.text).join('');
    expect(text).not.toMatch(/mem_note|self_memory_patch|tina_review|Nothing else persists/);
    expect(bot.tools().some(t => t.name === 'tina_review')).toBe(false);
    expect(text).toContain('The Bot workspace holds personal files');
    const prompts = join(root, 'prompts');
    mkdirSync(prompts, { recursive: true });
    writeFileSync(join(prompts, 'ORIENTATION.md'), 'Deployment-specific handbook.');
    expect((await bot.prefix()).map(s => s.text).join('')).toContain('Deployment-specific handbook.');
  });
});
