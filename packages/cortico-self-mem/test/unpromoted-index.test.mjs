import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ensureRecallSchema, resetRecall } from '../src/recall.mjs';
import { ensureRefEdgesSchema } from '../src/ref-edges.mjs';
import { timelineMethods } from '../src/timeline.mjs';

function fixture(t, legacy = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT)');
  if (legacy) {
    ensureRefEdgesSchema(db);
    db.exec(`CREATE TABLE recall_rows (
      rowid INTEGER PRIMARY KEY, sourceId TEXT, agentId TEXT, channel TEXT,
      sessionId TEXT, role TEXT, tier TEXT, tool TEXT, label TEXT, legacyScope TEXT,
      createdAt TEXT, createdAtMs INTEGER, text TEXT, replyConfirmed INTEGER
    )`);
  } else ensureRecallSchema(db);
  const turn = (id, source, tier = 'said', confirmed = null) => db.prepare(`
    INSERT OR REPLACE INTO recall_rows
      (rowid, sourceId, agentId, channel, sessionId, role, tier, label, createdAt, createdAtMs, text, replyConfirmed)
    VALUES (?, ?, 'alice', 'chat', 'session', 'user', ?, '', '2026-01-01T00:00:00.000Z', 1767225600000, 'hello', ?)
  `).run(id, source, tier, confirmed);
  const edge = (note, source, type = 'cites') => db.prepare(
    'INSERT OR REPLACE INTO ref_edges VALUES (?, ?, ?, 1)',
  ).run('note:' + note, 'src:' + source, type);
  const flags = () => db.prepare('SELECT hasFullRef FROM recall_rows ORDER BY rowid').all().map(r => r.hasFullRef);
  return { db, turn, edge, flags };
}

test('upgrade backfills existing rows atomically and reset preserves the reference graph', t => {
  const { db, turn, edge, flags } = fixture(t, true);
  turn(1, 'a');
  turn(2, 'b');
  turn(3, 'c');
  edge('one', 'a');
  edge('two', 'b', 'bookmarks');
  edge('three', 'c', 'cites_short');
  db.exec('BEGIN');
  ensureRecallSchema(db);
  assert.deepEqual(flags(), [1, 1, 0]);
  db.exec('ROLLBACK');
  assert.ok(!db.prepare('PRAGMA table_info(recall_rows)').all().some(c => c.name === 'hasFullRef'));
  ensureRecallSchema(db);
  ensureRecallSchema(db);
  assert.deepEqual(flags(), [1, 1, 0]);
  resetRecall(db);
  turn(4, 'b');
  assert.deepEqual(flags(), [1]);
  db.exec("DELETE FROM ref_edges WHERE src_ref = 'note:two'");
  assert.deepEqual(flags(), [0]);
});

test('last exact edge wins across removal, moves, replacement, rollback and out-of-order arrivals', t => {
  const { db, turn, edge, flags } = fixture(t);
  edge('one', 'a');
  turn(1, 'a');
  turn(2, 'b');
  edge('two', 'a', 'bookmarks');
  edge('two', 'a', 'bookmarks');
  assert.deepEqual(flags(), [1, 0]);
  db.exec("DELETE FROM ref_edges WHERE src_ref = 'note:one'");
  assert.deepEqual(flags(), [1, 0]);
  db.exec("UPDATE ref_edges SET dst_ref = 'src:b'");
  assert.deepEqual(flags(), [0, 1]);
  db.exec("BEGIN; UPDATE ref_edges SET edge_type = 'bookmarks_short'");
  assert.deepEqual(flags(), [0, 0]);
  db.exec('ROLLBACK');
  assert.deepEqual(flags(), [0, 1]);
  turn(2, 'a');
  assert.deepEqual(flags(), [0, 0]);
  db.exec("UPDATE recall_rows SET sourceId = 'b'");
  assert.deepEqual(flags(), [1, 1]);
  db.exec('DELETE FROM ref_edges');
  assert.deepEqual(flags(), [0, 0]);
});

test('timeline keeps tied pages, short prefixes, channel and receipt filters consistent with exact SQL', async t => {
  const { db, turn, edge } = fixture(t);
  for (let i = 1; i <= 24; i++) {
    const source = 't' + String(i).padStart(2, '0');
    turn(i, source, i % 6 ? 'said' : 'did', i % 4 ? null : 0);
    if (i % 5 === 0) edge(String(i), source, i % 2 ? 'cites' : 'bookmarks');
  }
  edge('prefix', 't2', 'bookmarks_short');
  db.exec("UPDATE recall_rows SET channel = 'other' WHERE rowid = 3");
  db.exec("UPDATE recall_rows SET agentId = 'bob' WHERE rowid = 7");
  db.exec('UPDATE recall_rows SET replyConfirmed = 1 WHERE rowid = 8');
  const context = {
    indexDb: db, ensureReady() {},
    _recall: {
      getMeta: db.prepare('SELECT 24 AS value WHERE ? IS NOT NULL'),
      maxRowid: db.prepare('SELECT 24 AS m'),
      maxRecallRowid: db.prepare('SELECT max(rowid) AS m FROM recall_rows'),
    },
  };
  for (const excludeAutomation of [true, false]) {
    const expected = db.prepare(`
      SELECT sourceId FROM recall_rows r
      WHERE agentId = 'alice' AND channel = 'chat' AND sourceId NOT LIKE 't2%'
        AND (${excludeAutomation ? "tier = 'said' AND (replyConfirmed IS NULL OR replyConfirmed = 1)" : "tier IN ('said', 'did', 'saw', 'sys')"})
        AND NOT EXISTS (SELECT 1 FROM ref_edges WHERE dst_ref = 'src:' || r.sourceId AND edge_type IN ('cites', 'bookmarks'))
      ORDER BY createdAtMs DESC, rowid DESC
    `).all().map(row => 'src:' + row.sourceId);
    const actual = [];
    let cursor;
    let pages = 0;
    do {
      const page = await timelineMethods.recallUnpromoted.call(context, {
        limit: 2, scanLimit: 4, agentId: 'alice', channel: 'chat', excludeAutomation, ...cursor,
      });
      actual.push(...page.hits.map(hit => hit.ref));
      cursor = page.nextCursor;
      assert.ok(++pages <= 24);
    } while (cursor);
    assert.deepEqual(actual, expected);
  }
});
