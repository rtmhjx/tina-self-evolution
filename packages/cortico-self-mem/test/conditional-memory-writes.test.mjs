import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { encodeRemoteParams, parseHttpParams } from '../src/api-schema.mjs';
import { SelfMem } from '../src/core.mjs';
import { createCorticoSelfMemFacet } from '../src/cortico-adapter.mjs';
import { createSelfMemHttpServer, RemoteSelfMemClient } from '../src/http-server.mjs';
import { WindowLedgerStore } from '../src/ledger-wal.mjs';
import { createMemoryBaseCompat } from '../src/memorybase-compat.mjs';
import { createCleanup } from './_helpers.mjs';

const agentId = 'writer';
const initial = '## one\nkeep\n\n## two\nchange\n';
const invalidBodies = [undefined, null, 0, false, {}, [], ' ', '\r\n'];
const arg = (key, value) => value === undefined ? {} : { [key]: value };

function open(t, ledgerMode, dataDir = createCleanup(t).tempDir()) {
  const mem = new SelfMem({ dataDir, ledgerMode, agentId, defaultBotId: agentId, sharedSourcesDb: true });
  createCleanup(t).defer(() => mem.close());
  return mem;
}

function mount(mem, toolSurface = 'v2') {
  const facet = createCorticoSelfMemFacet({ mem, agentId, toolSurface, allowSelfPatch: false });
  const call = async (name, args) => JSON.parse(await facet.tools.find((tool) => tool.name === name).handler(args));
  return { ledger: (args) => call('mem_ledger', args), note: (args) => call('mem_note', args) };
}

function head(mem) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mem.authorityDir, encoding: 'utf8' }).trim();
}

for (const mode of ['git', 'wal']) {
  test(`${mode} rejects accidental deletions before changing either document, revision or Git history`, async (t) => {
    const mem = open(t, mode);
    const { ledger, note } = mount(mem);
    const legacy = mount(mem, 'v1');
    await ledger({ action: 'replace', text: initial });
    const saved = await note({ id: 'n', content: initial });
    await mem.flushLedger({ agentId });
    const before = await mem.readLedger({ agentId });
    const previousHead = head(mem);
    for (const value of invalidBodies) {
      for (const action of ['set', 'replace', 'append']) {
        const edit = action === 'set' ? { action, section: 'two' } : { action };
        const code = value === undefined ? 'MISSING_LEDGER_TEXT'
          : typeof value === 'string' ? 'EMPTY_NEW_TEXT' : 'INVALID_LEDGER_TEXT';
        await assert.rejects(ledger({ ...edit, ...arg('text', value) }), { code });
        await assert.rejects(legacy.ledger({ ...edit, ...arg('newText', value) }), { code });
        await assert.rejects(mem.patchLedger({ agentId, ...edit, ...arg('newText', value) }), { code });
      }
      await assert.rejects(mem.setLedgerSection({ agentId, section: 'two', ...arg('body', value) }));
      const edit = { section: 'two', ...arg('content', value) };
      const code = value === undefined || typeof value === 'string' ? 'EMPTY_NOTE' : 'INVALID_CONTENT';
      await assert.rejects(note({ id: 'n', ...edit }), { code });
      await assert.rejects(mem.addNote({ noteId: 'n', ...edit }), { code });
    }
    await assert.rejects(ledger({ action: 'replace', content: 'wrong field' }), { code: 'MISSING_LEDGER_TEXT' });
    await assert.rejects(ledger({ action: 'replace', old: null, text: '' }), { code: 'INVALID_LEDGER_TARGET' });
    await assert.rejects(ledger({ action: 'replace', old: 'change', oldText: '', text: '' }), { code: 'CONFLICTING_LEDGER_FIELDS' });
    for (const section of [undefined, null, 2, ['two'], '', '   ', '### ']) {
      await assert.rejects(ledger({ action: 'set', section, text: '' }), { code: 'SECTION_REQUIRED' });
    }
    await assert.rejects(ledger({ action: 'replace', section: 'two', text: '' }), { code: 'CONFLICTING_LEDGER_MODE' });
    await assert.rejects(ledger({ action: 'set', section: 'two', text: null, newText: '' }), { code: 'CONFLICTING_LEDGER_FIELDS' });
    await assert.rejects(ledger({ action: 'append', text: '' }), { code: 'EMPTY_NEW_TEXT' });
    for (const expectedRevision of [null, '', '  ', 0, false, []]) {
      await assert.rejects(ledger({ action: 'replace', text: '', expectedRevision }), { code: 'INVALID_EXPECTED_REVISION' });
    }
    await assert.rejects(note({ id: 'n', section: 'two', newText: 'wrong field' }), { code: 'EMPTY_NOTE' });
    await assert.rejects(note({ id: 'n', section: 'two', content: null, text: 'no fallback' }), { code: 'INVALID_CONTENT' });
    await assert.rejects(note({ id: 'n', append: '', content: 'no overwrite' }), { code: 'EMPTY_NOTE' });
    await assert.rejects(mem.addNote({
      noteId: 'n', section: 'two', content: '<!-- tags: example -->', tags: ['example'],
    }), { code: 'EMPTY_NOTE' });
    assert.deepEqual(await mem.readLedger({ agentId }), before);
    const unchanged = await mem.readRef('note:n');
    assert.equal(unchanged.rev, saved.rev);
    assert.equal(unchanged.content.trim(), initial.trim());
    assert.equal(head(mem), previousHead);
  });

  test(`${mode} distinguishes passage, section and full deletion, including after restart`, async (t) => {
    const dataDir = createCleanup(t).tempDir();
    const mem = open(t, mode, dataDir);
    const { ledger, note } = mount(mem);
    const first = await ledger({ action: 'replace', text: initial });
    // A v1 selector in a v2 write must still select a passage, never the full ledger.
    const edit = await ledger({ action: 'replace', oldText: 'change', text: '', expectedRevision: first.revision });
    assert.equal((await mem.readLedger({ agentId })).content.trim(), '## one\nkeep\n\n## two');
    const second = await ledger({ action: 'set', section: 'two', text: '', expectedRevision: edit.revision });
    assert.equal((await mem.readLedger({ agentId })).content.trim(), '## one\nkeep');
    const saved = await note({ id: 'n', content: initial });
    await note({ id: 'n', section: 'two', content: '' });
    assert.equal((await mem.readRef('note:n')).content.trim(), '## one\nkeep');
    assert.equal((await mem.readRef('note:n', { rev: saved.rev })).content.trim(), initial.trim());
    const erased = await ledger({ action: 'replace', text: '', expectedRevision: second.revision });
    assert.equal(erased.changed, true);
    await mem.close();
    const reopened = open(t, mode, dataDir);
    const view = await reopened.readLedger({ agentId });
    assert.equal(view.content, '');
    assert.equal(view.revision, erased.revision);
    assert.equal((await reopened.shared.readBotEntry({ targetBotId: agentId })).content, '');
  });

  test(`${mode} allows one of two concurrent writes based on the same revision`, async (t) => {
    const dataDir = createCleanup(t).tempDir();
    const left = open(t, mode, dataDir);
    const first = mount(left);
    await first.ledger({ action: 'replace', text: initial });
    const right = open(t, mode, dataDir);
    const second = mount(right);
    const { revision } = await second.ledger({ action: 'read' });
    const results = await Promise.allSettled([
      first.ledger({ action: 'set', section: 'two', text: 'version A', expectedRevision: revision }),
      second.ledger({ action: 'replace', old: 'change', text: 'version B', expectedRevision: revision }),
    ]);
    const success = results.filter((r) => r.status === 'fulfilled');
    assert.equal(success.length, 1);
    const conflict = results.find((r) => r.status === 'rejected').reason;
    const after = await first.ledger({ action: 'read' });
    assert.equal(conflict.code, 'LEDGER_REVISION_CONFLICT');
    assert.equal(conflict.currentRevision, after.revision);
    assert.equal(success[0].value.revision, after.revision);
    assert.match(after.content, /^## one\nkeep\n\n## two\nversion [AB]/);
    await assert.rejects(second.ledger({ action: 'replace', text: '', expectedRevision: revision }),
      { code: 'LEDGER_REVISION_CONFLICT', currentRevision: after.revision });
    assert.equal((await second.ledger({ action: 'read' })).content, after.content);
  });
}

test('the first conditional Git write to a new window compares against the absent ledger read by its owner', async (t) => {
  const mem = open(t, 'git');
  await mem.ensureReady(agentId);
  const target = { agentId: 'new-window' };
  const before = await mem.readLedger(target);
  assert.equal(before.exists, false);
  const written = await mem.patchLedger({ ...target, mode: 'append', newText: 'initial', expectedRevision: before.revision });
  assert.equal((await mem.readLedger(target)).revision, written.revision);
  assert.equal(written.content, 'initial\n');
});

test('WAL checks the canonical imported view and validates both direct mutation paths before recording a command', () => {
  const store = new WindowLedgerStore(':memory:');
  try {
    store.initFromGit(agentId, { exists: true, content: initial.trimEnd() });
    const before = store.readLedger(agentId);
    for (const value of invalidBodies) {
      assert.throws(() => store.setSection({ agentId, heading: 'two', ...arg('body', value), deleteIfEmpty: true, commandId: 'c' }));
      assert.throws(() => store.patchDocument({ agentId, mode: 'replace', ...arg('newText', value), commandId: 'c' }));
    }
    assert.deepEqual(store.readLedger(agentId), before);
    const edit = { agentId, action: 'set', section: 'two', text: 'changed', expectedRevision: before.revision, commandId: 'c' };
    const receipt = store.patchDocument(edit);
    assert.equal(receipt.exists, true);
    assert.equal(receipt.replayed, false);
    assert.equal(store.patchDocument(edit).replayed, true);
    assert.equal(store.readLedger(agentId).content, initial.replace('change', 'changed'));
  } finally { store.close(); }
});

test('WAL section and nested heading receipts match the persisted revision, including a no-op on an absent ledger', () => {
  const store = new WindowLedgerStore(':memory:');
  try {
    store.initFromGit(agentId, { exists: false, content: '' });
    const set = (section, text, expectedRevision) => store.patchDocument({ agentId, action: 'set', section, text, expectedRevision });
    assert.equal(set('missing', '').exists, false);
    const created = set('one', 'keep\n\n### nested\nprevious');
    assert.equal(created.exists, true);
    const nested = set('nested', 'current', created.revision);
    assert.equal(nested.exists, true);
    assert.equal(nested.revision, store.readLedger(agentId).revision);
    assert.equal(nested.content, '## one\nkeep\n\n### nested\ncurrent\n');
    const deleted = set('nested', '', nested.revision);
    assert.equal(deleted.revision, store.readLedger(agentId).revision);
    assert.equal(deleted.content, '## one\nkeep\n');
  } finally { store.close(); }
});

test('HTTP preserves omissions and explicit v2 fields, including conflicts across a remote facet and older ingress', async (t) => {
  const cleanup = createCleanup(t);
  const mem = open(t, 'wal');
  const server = createSelfMemHttpServer({ mem, token: '' });
  cleanup.defer(() => server.close());
  const { url } = await server.listen(0);
  const client = new RemoteSelfMemClient({ baseUrl: url });
  const { ledger, note } = mount(client);
  const ingress = createMemoryBaseCompat({ mem, agentId, tools: [] });
  cleanup.defer(() => ingress.close());
  const { port } = await ingress.listen(0);
  const base = 'http://127.0.0.1:' + port;
  const post = (endpoint, payload) => fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId, ...payload }),
  });
  const { body } = encodeRemoteParams('patchLedger', { mode: 'replace' });
  assert.equal(Object.hasOwn(body, 'newText'), false);
  assert.equal(Object.hasOwn(body, 'oldText'), false);
  assert.equal(Object.hasOwn(body, 'expectedRevision'), false);
  assert.equal(parseHttpParams('patchLedger', { body }).newText, undefined);
  const first = await ledger({ action: 'replace', text: initial });
  const saved = await note({ id: 'n', content: initial });
  for (const origin of [url, base]) {
    for (const value of [undefined, null, ' ']) {
      const result = await post(origin + '/v1/ledger', { action: 'set', section: 'two', ...arg('text', value) });
      assert.equal(result.status, 400);
      const invalid = await post(origin + (origin === url ? '/v1/notes' : '/v1/note'),
        { noteId: 'n', section: 'two', ...arg('content', value) });
      assert.equal(invalid.status, 400);
    }
    assert.equal((await post(origin + '/v1/ledger', { action: 'replace' })).status, 400);
  }
  assert.equal((await ledger({ action: 'read' })).revision, first.revision);
  assert.equal((await mem.readRef('note:n')).rev, saved.rev);
  const change = await post(url + '/v1/ledger', {
    action: 'replace', old: 'change', text: 'from v2', expectedRevision: first.revision,
  });
  assert.equal(change.status, 200);
  const { revision, content } = await change.json();
  assert.equal(content, initial.replace('change', 'from v2'));
  await assert.rejects(ledger({ action: 'replace', text: '', expectedRevision: first.revision }),
    { code: 'LEDGER_REVISION_CONFLICT', currentRevision: revision });
  const stale = await post(base + '/v1/ledger', { action: 'replace', text: '', expectedRevision: first.revision });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).currentRevision, revision);
  const oldClient = new RemoteSelfMemClient({ baseUrl: base });
  await assert.rejects(oldClient.patchLedger({ agentId, mode: 'replace', newText: '', expectedRevision: first.revision }),
    { code: 'LEDGER_REVISION_CONFLICT', currentRevision: revision });
  const deleted = await client.patchLedger({ agentId, mode: 'set', section: 'two', text: '', expectedRevision: revision });
  assert.equal(deleted.content, '## one\nkeep\n');
});
