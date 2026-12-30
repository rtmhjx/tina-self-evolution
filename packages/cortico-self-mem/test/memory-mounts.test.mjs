import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { SelfMem } from '../src/core.mjs';
import { createCorticoSelfMemFacet } from '../src/cortico-adapter.mjs';
import { SelfMemPersona, createSelfMemBot, isAutomationNoise } from '../src/cortico-bot.mjs';
import { createMemoryBaseCompat } from '../src/memorybase-compat.mjs';
import { buildMemoryGuidance } from '../src/memory-guidance.mjs';
import { createSelfMemIntakeSink, parseTranscriptLine } from '../src/session-collector.mjs';
import { createCleanup } from './_helpers.mjs';
import { defaultCoreSegment, defaultRoundSoftHint, selfMemContextConfigGroup } from '../src/persona-config.mjs';

const restricted = ['mem_search', 'mem_read', 'mem_note', 'mem_ledger'];
const names = (tools) => tools.map((tool) => tool.name);
const text = (segments) => segments.map((segment) => segment.text).join('\n');
function fixture(t) {
  const cleanup = createCleanup(t);
  const rootDir = cleanup.tempDir();
  const mem = new SelfMem({ dataDir: join(rootDir, 'archive'), defaultBotId: 'main' });
  cleanup.defer(() => mem.close());
  return {
    mem, cleanup,
    persona(config) {
      const loaded = { rootDir, dataDir: join(rootDir, 'data'), config: { selfMem: config } };
      const persona = new SelfMemPersona(loaded, [], { mem });
      cleanup.defer(() => persona.dispose());
      return persona;
    },
  };
}

test('Persona picks the live role after a v1 writer and old guidance used the same persistent window', async (t) => {
  const env = fixture(t);
  const main = env.persona({ agentId: 'main', toolSurface: 'v1', memoryGuidance: { mode: 'guided' } });
  const before = await main.systemSegments();
  assert.match(text(before), /self_memory_patch/);
  assert.match(text(before), /mem_recall_unpromoted/);
  assert.equal((await main.status()).memoryGuidance.applied, true);
  const saved = buildMemoryGuidance({ mode: 'guided', rules: { verifyChanges: false } });
  main.journal.meta('memory-guidance:main:0', JSON.stringify({
    ...saved, version: 1, segment: { ...saved.segment, text: 'old self_memory_patch' },
  }));
  const oldKey = main.prefixWindowKey();
  await main.dispose();

  const role = env.persona({ agentId: 'neon', toolSurface: 'v2', allowSelfPatch: false });
  assert.equal(role.prefixWindowKey(), oldKey);
  assert.equal(role.previewSystemSegments(), null);
  assert.equal((await role.status()).memoryGuidance.applied, false);
  const after = await role.systemSegments();
  assert.doesNotMatch(text(after), /self_memory_patch|mem_bookmark|mem_recall_unpromoted|mem_timeline/);
  assert.equal(after.filter((s) => s.sourceKey === 'selfMem.memoryGuidance').length, 1);
  assert.equal(after.find((s) => s.sourceKey === 'selfMem.memoryGuidance').text, saved.segment.text);
  assert.deepEqual(role.previewSystemSegments(), after);
  const status = (await role.status()).memoryGuidance;
  assert.equal(status.active.mode, 'guided');
  assert.equal(status.active.rules.verifyChanges, false);
  assert.equal(status.applied, true);
  const factory = createSelfMemBot({ mem: env.mem, toolSurface: 'v2', allowSelfPatch: false });
  assert.deepEqual(names(factory.describe.tools), [...restricted, 'end_turn']);
  assert.deepEqual(names(role.declareSessions()[0].tools()), names(factory.describe.tools));
  assert.equal((await role.promptDocs()).find((doc) => doc.key === 'selfMem.canvas').readOnly, true);
  await assert.rejects(role.writePromptDoc('selfMem.canvas', 'hidden write'), { code: 'CANVAS_READ_ONLY' });
  await role.configureRuntime({ memoryGuidance: { mode: 'minimal' } });
  assert.deepEqual(await role.systemSegments(), after, 'new guidance belongs to the next logical session');
  assert.equal((await env.mem.stats()).noteCount, 0, 'rendering never requires an archive');
});

test('an installation may grant each window write access separately from its canvas role', async (t) => {
  const { mem } = fixture(t);
  for (const toolSurface of ['v1', 'v2']) {
    const facet = createCorticoSelfMemFacet({ mem, agentId: 'carbon', toolSurface, allowSelfPatch: false });
    const prompt = await facet.buildSystemPrompt();
    const { segments } = await facet.buildSystemSegments();
    for (const body of [prompt, text(segments)]) {
      assert.doesNotMatch(body, /self_memory_patch/);
      for (const name of names(facet.tools)) assert.ok(body.includes(name), name);
    }
  }
  const make = (options = {}) => createCorticoSelfMemFacet({ mem, agentId: 'neon', toolSurface: 'v2', ...options });
  const actor = make();
  const ledger = (facet, args) => facet.toolkit.call('mem_ledger', args);
  const patch = { action: 'append', text: 'owner approved a write', agentId: 'main' };
  assert.match(actor.tools.find((tool) => tool.name === 'mem_ledger').parameters.properties.agentId.description, /read-only/);
  const own = await ledger(actor, { action: 'append', text: 'unrestricted local progress' });
  assert.equal(own.ref, 'bot:neon');
  await assert.rejects(ledger(actor, { ...patch, allowCrossLedgerWrite: true }), { code: 'LEDGER_READ_ONLY' });
  assert.equal((await ledger(actor, { action: 'read', agentId: 'main' })).exists, false);
  const shared = make({ allowSelfPatch: false, allowCrossLedgerWrite: true });
  assert.equal((await ledger(shared, patch)).ref, 'bot:main');
  assert.match((await ledger(actor, { action: 'read', agentId: 'main' })).content, /owner approved/);
  const legacy = make({ toolSurface: 'v1', allowCrossLedgerWrite: false });
  await assert.rejects(ledger(legacy, { ...patch, newText: patch.text }), { code: 'LEDGER_READ_ONLY' });
  assert.equal(make({ toolSurface: 'v1' }).allowCrossLedgerWrite, true);
  assert.throws(() => make({ toolSurface: 'v3' }), { code: 'INVALID_TOOL_SURFACE' });
});

test('loopback compatibility ingress respects role, archive history and absence of automatic decisions', async (t) => {
  const { mem, cleanup } = fixture(t);
  const role = createCorticoSelfMemFacet({ mem, agentId: 'neon', toolSurface: 'v2', allowSelfPatch: false });
  const ingress = createMemoryBaseCompat({ mem, agentId: 'neon', instance: 'different-import-id', tools: role.tools, captureReasoning: false });
  cleanup.defer(() => ingress.close());
  const { port } = await ingress.listen(0);
  async function request(path, payload, expected = 200) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, payload ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    } : {});
    const result = await res.json();
    assert.equal(res.status, expected, JSON.stringify(result));
    return result;
  }
  assert.deepEqual((await request('/')).tools, restricted);
  assert.equal((await request('/v1/health')).capabilities.allowSelfPatch, false);
  const before = await mem.readSelfRaw();
  const trace = 'private-fixture-value';
  const mobile = { role: 'assistant', id: 'capture-1', text: 'mobile event', reasoning: trace, thinking: trace };
  const imported = await request('/api/import', {
    sourceSystem: 'mobile', deviceId: 'device-1', conversationId: 'batch-1', messages: [mobile],
  }, 201);
  assert.equal(imported.semanticJobsQueued, false);
  const legacy = await request(`/api/sources/${imported.sourceIds[0]}`);
  assert.ok(!JSON.stringify(legacy).includes(trace));
  await request('/v1/sources/ingest', { sourceId: 'ingress-test', agentId: 'main', sessionId: 'm',
    channel: 'mobile', role: 'assistant', content: 'visible event', original: mobile, reasoning: trace });
  const ingested = await request('/v1/read?ref=src:ingress-test&includeNeighbors=0');
  assert.ok(!JSON.stringify(ingested).includes(trace));
  assert.equal((await request('/v1/self/patch', { action: 'promote', newText: 'no grant' }, 403)).code, 'CANVAS_READ_ONLY');
  const payload = { action: 'append', text: 'current progress' };
  for (const endpoint of ['/v1/ledger', '/v1/ledger/patch', '/api/ledger']) {
    assert.equal((await request(endpoint, { ...payload, targetAgentId: 'main' }, 403)).code, 'LEDGER_READ_ONLY');
  }
  assert.equal((await request('/api/ledger', payload)).agentId, 'neon');
  assert.match((await request('/api/ledger')).content, /current progress/);
  assert.doesNotMatch((await request('/api/ledger?targetAgentId=main')).content, /current progress/);
  const first = await role.toolkit.call('mem_note', { id: 'phone', content: 'device observation', refs: ['src:missing'] });
  assert.deepEqual(first.unverifiedRefs, ['src:missing']);
  const next = await role.toolkit.call('mem_note', { id: first.ref, append: 'conflicting observation' });
  assert.notEqual(first.rev, next.rev);
  const old = await request(`/v1/read?ref=${first.ref}&rev=${first.rev}`);
  assert.equal(old.content, 'device observation');
  assert.match((await role.toolkit.call('mem_read', { ref: next.ref })).content, /conflicting observation/);
  const overview = await request('/api/overview');
  assert.deepEqual(overview.jobs, []);
  assert.deepEqual(overview.decisions, []);
  assert.equal(overview.settings.autoProcess, false);
  assert.equal(await mem.readSelfRaw(), before);
});

test('trace opt-out removes provider fields and native copies without changing source text or old local sources', async (t) => {
  const { persona, mem } = fixture(t);
  const actor = persona({ agentId: 'mobile', toolSurface: 'v2', captureReasoning: true });
  const hidden = 'fixture-private-provider-trace';
  const item = {
    role: 'assistant', id: 'phone-1', type: 'message', reasoning: hidden, thinking: hidden,
    content: [{ type: 'reasoning_text', text: hidden }, { type: 'output_text', text: 'visible mobile summary' }],
  };
  const old = actor.captureRecord({ item });
  await actor.configureRuntime({ captureReasoning: false });
  const entry = { item: { ...item, id: 'phone-2' }, context: {
    native: { sessionId: 'mobile', event: { seq: 3, type: 'assistant/message', data: { message: item } } },
  } };
  const native = actor.captureRecord(entry);
  const plain = actor.captureRecord({ item: { ...item, id: 'phone-3' } });
  assert.equal(item.reasoning, hidden);
  assert.ok(actor.journal.rows().find((row) => `src:${row.sourceId}` === old).reasoning);
  assert.ok(!JSON.stringify(actor.journal.rows().slice(1)).includes(hidden));
  await actor.flush();
  const [receipt] = await actor.facet.ingestTurn({ sessionId: 'm', channel: 'mobile', messages: [item] });
  for (const ref of [native, plain, `src:${receipt.sourceId}`]) {
    const record = await mem.readRef(ref, { includeNeighbors: 0 });
    assert.equal(record.content, 'visible mobile summary');
    assert.ok(!JSON.stringify(record).includes(hidden));
  }
  const parsed = parseTranscriptLine(JSON.stringify(item), { format: 'messages', captureReasoning: false });
  assert.equal(parsed.content, 'visible mobile summary');
  assert.ok(!JSON.stringify(parsed).includes(hidden));
  const sink = createSelfMemIntakeSink({ mem, captureReasoning: false });
  const batch = await sink.ingestConversation({ sourceSystem: 'mobile', deviceId: 'local-phone', conversationId: 'local',
    messages: [{ id: 'm', role: 'assistant', text: 'phone event', reasoning: hidden, originalRecord: item }] });
  const imported = await mem.readRef(`src:${batch.sourceIds[0]}`, { includeNeighbors: 0 });
  assert.equal(imported.content, 'phone event');
  assert.ok(!JSON.stringify(imported).includes(hidden));
});


test('a pinned read stays on its note even when a sibling advances HEAD, without empty-pin fallback', async (t) => {
  const { mem } = fixture(t);
  const actor = createCorticoSelfMemFacet({ mem, agentId: 'main', toolSurface: 'v2' });
  const first = await actor.toolkit.call('mem_note', { id: 'pinned', content: 'initial version' });
  await actor.toolkit.call('mem_note', { id: 'other', content: 'another subject' });
  const read = (args) => actor.toolkit.call('mem_read', { ref: first.ref, ...args });
  const current = await read({});
  assert.ok(first.rev.startsWith(current.rev));
  await actor.toolkit.call('mem_note', { id: first.ref, content: 'new version' });
  const old = await read({ rev: first.rev });
  assert.equal(old.content, 'initial version');
  assert.equal(old.rev, current.rev);
  assert.equal(old.revisions, undefined, 'the original version did not include later history');
  assert.equal((await read({ rev: 'HEAD' })).content, 'new version');
  for (const rev of ['', '  ', null, false, 42, '-bad']) {
    await assert.rejects(read({ rev }), { code: 'INVALID_REV' });
  }
  await assert.rejects(read({ rev: '0000000000000000000000000000000000000000' }), { code: 'NOT_FOUND' });
  await assert.rejects(read({ ref: 'note:missing' }), { code: 'NOT_FOUND' });
  await assert.rejects(read({ ref: 'src:test', rev: current.rev }), { code: 'INVALID_REV' });
});

test('closing a dirty WAL drains all local windows once and leaves the Git ledger available after restart', async (t) => {
  const cleanup = createCleanup(t);
  const dataDir = cleanup.tempDir();
  const wal = new SelfMem({ dataDir, ledgerMode: 'wal' });
  cleanup.defer(() => wal.close());
  for (const agentId of ['main', 'neon']) {
    await wal.patchLedger({ agentId, mode: 'append', newText: `update by ${agentId}` });
    assert.equal((await wal.readLedger({ agentId })).dirty, true);
  }
  await Promise.all([wal.close(), wal.close()]);
  await assert.rejects(wal.readLedger({ agentId: 'main' }), { code: 'CLOSED' });
  const git = new SelfMem({ dataDir, ledgerMode: 'git' });
  cleanup.defer(() => git.close());
  for (const agentId of ['main', 'neon']) {
    const item = await git.readRef(`bot:${agentId}`);
    assert.ok(item.content.includes(`update by ${agentId}`));
    assert.match(item.rev, /^[0-9a-f]{12}$/);
  }
});

test('Self-Mem defaults and BYOK zeros leave tool rounds open without changing role or context limits', async (t) => {
  const zero = { soft: 0, hard: 0 };
  const factory = createSelfMemBot({ getCoreDefaults: () => ({}) });
  assert.deepEqual(factory.defaults().selfMem.rounds, zero);
  for (const lang of ['en', 'zh']) {
    const fields = selfMemContextConfigGroup(lang).schema.properties;
    for (const name of ['selfMem.rounds.soft', 'selfMem.rounds.hard']) {
      assert.equal(fields[name].minimum, 0);
      assert.ok(fields[name].maximum > 120);
    }
  }
  const role = fixture(t).persona({ toolSurface: 'v2', allowSelfPatch: false });
  const session = role.declareSessions()[0];
  assert.deepEqual(role.effectiveRounds(), zero);
  role.loaded.config.loop = { softCap: 2, hardCap: 4 };
  assert.deepEqual(role.effectiveRounds(), { soft: 2, hard: 4 });
  role.loaded.config.rounds = { soft: 6, hard: 9 };
  assert.deepEqual(role.effectiveRounds(), { soft: 6, hard: 9 });
  for (const rounds of [0, zero]) {
    role.config.rounds = rounds;
    const caps = session.rounds();
    assert.equal(caps.soft, Infinity);
    assert.equal(caps.hard, Infinity);
    assert.equal(caps.softHint(), null);
    assert.deepEqual((await role.status()).rounds, zero);
    assert.doesNotMatch(role.prefixProfile().core.text, /up to \d+ rounds|reminder|Infinity|self_memory_patch/);
    assert.deepEqual(names(session.tools()), [...restricted, 'end_turn']);
  }
  let handoffs = 0;
  role.attach({
    sessionInfo: () => ({ hardTokens: 8000, estTokens: 8000 }),
    requestContextHandoff() { handoffs++; },
  });
  role.onBatchEnd();
  assert.equal(handoffs, 1);
});

test('explicit round settings survive reload, partial edits and the current wake without inventing other limits', async (t) => {
  const env = fixture(t);
  const role = env.persona({ rounds: { soft: 3, hard: 0 } });
  const session = role.declareSessions()[0];
  const wake = session.rounds();
  assert.equal(wake.soft, 3);
  assert.equal(wake.hard, Infinity);
  assert.equal(wake.softHint(), 'Round 3.');
  assert.doesNotMatch(role.prefixProfile().core.text, /of 0|up to|Infinity/);
  const disk = () => JSON.parse(readFileSync(join(role.loaded.rootDir, 'config.json'), 'utf8')).selfMem;
  await role.configureRuntime({ rounds: { hard: 3 } });
  assert.equal(session.rounds().softHint(), 'Round 2 of 3.');
  assert.equal(wake.softHint(), 'Round 3.');
  assert.deepEqual(disk().rounds, { soft: 3, hard: 3 });
  await role.configureRuntime({ rounds: { soft: 0 } });
  assert.equal(session.rounds().soft, Infinity);
  assert.equal(session.rounds().hard, 3);
  assert.equal(session.rounds().softHint(), null);
  assert.match(role.prefixProfile().core.text, /up to 3 rounds/);
  assert.doesNotMatch(role.prefixProfile().core.text, /reminder/);
  for (const rounds of [null, [], { soft: -1 }, { hard: 0.5 }, { soft: 4 }, { hard: '0' }]) {
    await assert.rejects(role.configureRuntime({ rounds }), /INVALID_MEM_ROUNDS/);
    assert.deepEqual(role.effectiveRounds(), { soft: 0, hard: 3 });
    assert.deepEqual(disk().rounds, role.effectiveRounds());
  }
  await role.configureRuntime({ rounds: { soft: 1, hard: 1 } });
  assert.equal(session.rounds().softHint(), null);
  await role.configureRuntime({ rounds: { soft: 150, hard: 300 } });
  assert.equal(session.rounds().softHint(), 'Round 150 of 300.');
  await role.configureRuntime({ rounds: 0 });
  assert.deepEqual(disk().rounds, { soft: 0, hard: 0 });
  await role.dispose();
  const restored = env.persona(disk());
  assert.equal(restored.declareSessions()[0].rounds().hard, Infinity);
  assert.doesNotMatch(restored.prefixProfile().core.text, /up to|reminder|Infinity/);
});

test('turn count describes the actual loop, while handoff and stall notifications remain system events', (t) => {
  const { persona } = fixture(t);
  const role = persona({ agentId: 'local', toolSurface: 'v2' });
  assert.equal(defaultRoundSoftHint({ hard: 1 }), null);
  assert.doesNotMatch(defaultCoreSegment({ hard: 1 }).text, /reminder|mem_/);
  const reminder = role.pressureNote(170000, 165000, 200000);
  assert.equal(isAutomationNoise(reminder), true);
  assert.equal(isAutomationNoise(role.onStallsRecovered({ count: 2, quietMs: 8000 })), true);
  assert.equal(isAutomationNoise('[system] 上下文即将触发交接'), true);
  assert.equal(isAutomationNoise('[系统] 你刚才卡住了 2 次'), true);
  assert.equal(isAutomationNoise('A user is asking about context pressure.'), false);
  assert.equal(role.journal.pendingCount(), 0);
});

test('concurrent note updates cannot pair a later body with an earlier Git pin', async (t) => {
  const { mem } = fixture(t);
  const id = 'concurrent';
  await mem.addNote({ noteId: id, content: 'original' });
  const read = mem.shared.readEntry.bind(mem.shared);
  let writing = false;
  // Hold the body reader behind a real commit while the parallel Git log reads its snapshot.
  mem.shared.readEntry = async (args) => {
    if (!writing && args.id === id && args.rev === 'HEAD') {
      writing = true;
      await mem.addNote({ noteId: id, content: 'sibling update' });
    }
    return read(args);
  };
  const result = await mem.readRef(`note:${id}`);
  assert.equal(result.content, 'sibling update');
  assert.equal((await mem.readRef(result.ref, { rev: result.rev })).content, result.content);
});

test('evicting an entire canvas archives its contents and references with or without a pointer', async (t) => {
  const { mem } = fixture(t);
  const actor = createCorticoSelfMemFacet({ mem, agentId: 'main', toolSurface: 'v2' });
  const source = await actor.toolkit.call('mem_note', { id: 'input', content: 'initial report' });
  const original = await actor.toolkit.call('self_memory_patch', {
    action: 'promote', newText: 'a synthetic observation', sourceRef: source.ref, reason: 'fixture',
  });
  const before = await mem.readSelfRaw();
  const evict = (leavePointer) => actor.toolkit.call('self_memory_patch', {
    action: 'evict', oldText: '*', leavePointer, reason: 'archive everything',
  });
  await assert.rejects(evict('x'.repeat(mem.maxSelfChars + 1)), { code: 'SELF_MEMORY_FULL' });
  assert.equal(await mem.readSelfRaw(), before);
  const moved = await evict('prior context');
  const archive = await mem.readRef(moved.archivedNote);
  assert.equal(archive.content.trim(), before.trim());
  assert.ok(archive.refs.includes('L1:input'));
  assert.equal((await mem.readRef('SELF.md', { rev: original.rev })).content, before);
  const pointer = await mem.readSelfRaw();
  assert.ok(pointer.includes(moved.archivedNote));
  const final = await evict();
  assert.equal((await mem.readRef(final.archivedNote)).content.trim(), pointer.trim());
  assert.equal(await mem.readSelfRaw(), '');
  await assert.rejects(evict(), { code: 'NOT_FOUND' });
});
