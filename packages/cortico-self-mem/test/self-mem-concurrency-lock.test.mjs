import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { SelfMem } from '../src/core.mjs';
import { isSqliteBusyError } from '../src/vendor/shared/gitmem-shared.mjs';
import { createCleanup } from './_helpers.mjs';

test('isSqliteBusyError recognizes SQLITE_BUSY / database is locked errors accurately', () => {
  assert.equal(isSqliteBusyError({ errcode: 5, message: 'database is locked' }), true);
  assert.equal(isSqliteBusyError({ errcode: 6, message: 'database table is locked' }), true);
  assert.equal(isSqliteBusyError(new Error('SQLITE_BUSY: database is locked')), true);
  assert.equal(isSqliteBusyError(new Error('ENOENT: no such file')), false);
  assert.equal(isSqliteBusyError(null), false);
});

test('authority coordinator & indexDb retry cleanly on transient SQLITE_BUSY instead of failing immediately', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('lock-retry-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  const mem = new SelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'main-agent',
    lockRetry: { maxAttempts: 8, baseDelayMs: 40, maxDelayMs: 120 },
  });
  cleanup.defer(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('main-agent');

  // Shrink SQLite native busy_timeout to 40ms so the external lock deterministically triggers SQLITE_BUSY
  // and exercises our JS jittered-backoff retry layer.
  mem.shared.coordinator.exec('PRAGMA busy_timeout=40');
  mem.indexDb.exec('PRAGMA busy_timeout=40');

  // 1) Hold an external write lock on .gitmem-coordination.sqlite for 180ms (> 40ms busy_timeout)
  const extCoord = new DatabaseSync(join(authorityDir, '.gitmem-coordination.sqlite'));
  cleanup.defer(() => { try { extCoord.close(); } catch {} });
  extCoord.exec('BEGIN IMMEDIATE');
  const releaseCoord = setTimeout(() => { try { extCoord.exec('COMMIT'); } catch {} }, 180);
  cleanup.defer(() => clearTimeout(releaseCoord));

  const noteRes = await mem.addNote({
    noteId: 'lock-coord-retry-note',
    title: 'Coord retry test',
    content: 'Written after transient coordinator SQLITE_BUSY cleared.',
    agentId: 'main-agent',
  });
  assert.equal(noteRes.noteId, 'lock-coord-retry-note');

  // 2) Hold an external write lock on selfmem-fts-index.sqlite for 180ms during ingestSource -> _syncDerivedIndex
  const extIdx = new DatabaseSync(join(deviceDir, 'selfmem-fts-index.sqlite'));
  cleanup.defer(() => { try { extIdx.close(); } catch {} });
  extIdx.exec('BEGIN IMMEDIATE');
  const releaseIdx = setTimeout(() => { try { extIdx.exec('COMMIT'); } catch {} }, 180);
  cleanup.defer(() => clearTimeout(releaseIdx));

  const srcRes = await mem.ingestSource({
    sourceId: 'conversation:lock-idx-retry-1',
    agentId: 'main-agent',
    sessionId: 'sess-retry',
    channel: 'cortico',
    role: 'user',
    content: 'Index retry unique token LOCK_IDX_RETRY_OK',
    createdAt: '2026-12-09T07:30:00.000Z',
  });
  assert.equal(srcRes.inserted, true);

  const searchRes = await mem.search({ query: 'LOCK_IDX_RETRY_OK', scope: 'raw' });
  assert.equal(searchRes.hits.length, 1);
});

test('multi-instance concurrent addNote + ingestSource + new bot registration + _syncDerivedIndex produces 0 database is locked errors', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('lock-concurrent-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  // Two independent SelfMem instances sharing the same authorityDir & deviceDir
  // (mirrors main-agent + HTTP server concurrently writing to the same SQLite files).
  const memMain = new SelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'main-agent',
    lockRetry: { maxAttempts: 8, baseDelayMs: 30, maxDelayMs: 250 },
  });
  cleanup.defer(async () => { try { await memMain.close(); } catch {} });
  const memHttp = new SelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'worker-alpha',
    lockRetry: { maxAttempts: 8, baseDelayMs: 30, maxDelayMs: 250 },
  });
  cleanup.defer(async () => { try { await memHttp.close(); } catch {} });

  await memMain.ensureReady('main-agent');
  await memHttp.ensureReady('worker-alpha');

  // Simultaneously register new bot workspaces (triggers git clone outside authority mutex),
  // write notes, patch ledger, and ingest sources from both instances.
  const tasks = [
    memMain.addNote({ noteId: 'lock-c-note-1', title: 'Main Note 1', content: 'Concurrent main note 1', agentId: 'main-agent' }),
    memHttp.patchLedger({ agentId: 'worker-alpha', mode: 'replace', newText: '# worker-alpha ledger v1', summary: 'init worker-alpha' }),
    memMain.addNote({ noteId: 'lock-c-note-2', title: 'Main Note 2', content: 'Concurrent main note 2', agentId: 'main-agent' }),
    memHttp.addNote({ noteId: 'lock-c-note-3', title: 'Worker Note 3', content: 'Concurrent worker note 3', agentId: 'worker-gamma' }),
    memMain.ingestSource({
      sourceId: 'conversation:lock-c-src-1',
      agentId: 'main-agent',
      sessionId: 's1',
      channel: 'cortico',
      role: 'user',
      content: 'Concurrent source 1 LOCK_CONC_SRC_1',
      createdAt: '2026-12-09T07:31:00.000Z',
    }),
    memHttp.ingestSource({
      sourceId: 'conversation:lock-c-src-2',
      agentId: 'worker-alpha',
      sessionId: 's2',
      channel: 'cortico',
      role: 'assistant',
      content: 'Concurrent source 2 LOCK_CONC_SRC_2',
      createdAt: '2026-12-09T07:31:01.000Z',
    }),
  ];

  const results = await Promise.all(tasks);
  assert.equal(results.length, 6);

  // Verify all notes, ledger, and sources are readable and indexed without error
  const [n1, n2, n3, ledger, s1, s2] = await Promise.all([
    memMain.readRef('note:lock-c-note-1'),
    memHttp.readRef('note:lock-c-note-2'),
    memMain.readRef('note:lock-c-note-3'),
    memMain.readLedger({ agentId: 'worker-alpha' }),
    memHttp.search({ query: 'LOCK_CONC_SRC_1', scope: 'raw' }),
    memMain.search({ query: 'LOCK_CONC_SRC_2', scope: 'raw' }),
  ]);
  assert.match(n1.content, /Concurrent main note 1/);
  assert.match(n2.content, /Concurrent main note 2/);
  assert.match(n3.content, /Concurrent worker note 3/);
  assert.match(ledger.content, /# worker-alpha ledger v1/);
  assert.equal(s1.hits.length, 1);
  assert.equal(s2.hits.length, 1);
});
