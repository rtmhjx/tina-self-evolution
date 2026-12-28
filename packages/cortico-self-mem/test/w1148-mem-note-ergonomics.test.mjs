import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SelfMem } from '../src/core.mjs';
import { createSelfMemHttpServer, RemoteSelfMemClient } from '../src/http-server.mjs';
import { createSelfMemToolkit, createSelfMemToolkitV2 } from '../src/tools.mjs';

const AGENT = 'tina-w1148';

async function makeMem(t) {
  const root = mkdtempSync(join(tmpdir(), 'w1148-note-'));
  const mem = new SelfMem({
    dataDir: join(root, 'self-mem'),
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
  });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady(AGENT);
  return mem;
}

test('W-1148: mem_note v1 & v2 alias body/text like mem_ledger with receipt note, keep normal receipts slim', async (t) => {
  const mem = await makeMem(t);
  const v1 = createSelfMemToolkit(mem, { agentId: AGENT });
  const v2 = createSelfMemToolkitV2(mem, { agentId: AGENT });

  // Normal content stays slim without a note field
  const normal = await v1.call('mem_note', { noteId: 'w1148-normal', title: '常规笔记', content: '正常正文' });
  assert.equal(normal.ok, true);
  assert.equal(normal.note, undefined);
  assert.ok(JSON.stringify(normal).length < 140);

  // v1 body alias
  const v1Body = await v1.call('mem_note', { noteId: 'w1148-v1-body', title: 'v1 body', body: '来自 body 的正文' });
  assert.equal(v1Body.ok, true);
  assert.match(String(v1Body.note || ''), /body.*content/);
  assert.ok((await mem.readRef('note:w1148-v1-body')).content.includes('来自 body 的正文'));

  // v1 text alias
  const v1Text = await v1.call('mem_note', { noteId: 'w1148-v1-text', title: 'v1 text', text: '来自 text 的正文' });
  assert.equal(v1Text.ok, true);
  assert.match(String(v1Text.note || ''), /text.*content/);
  assert.ok((await mem.readRef('note:w1148-v1-text')).content.includes('来自 text 的正文'));

  // v1 content wins when both content and body are non-empty
  const v1Both = await v1.call('mem_note', {
    noteId: 'w1148-v1-both',
    title: 'v1 both',
    content: '正式 content',
    body: '忽略 body',
  });
  assert.equal(v1Both.note, undefined);
  const bothDoc = await mem.readRef('note:w1148-v1-both');
  assert.ok(bothDoc.content.includes('正式 content'));
  assert.ok(!bothDoc.content.includes('忽略 body'));

  // v2 body & text aliases for memo
  const v2Body = await v2.call('mem_note', { id: 'w1148-v2-body', title: 'v2 body', body: 'v2 body 正文' });
  assert.equal(v2Body.ok, true);
  assert.match(String(v2Body.note || ''), /body.*content/);
  assert.ok((await mem.readRef('note:w1148-v2-body')).content.includes('v2 body 正文'));

  const v2Text = await v2.call('mem_note', { id: 'w1148-v2-text', title: 'v2 text', text: 'v2 text 正文' });
  assert.equal(v2Text.ok, true);
  assert.match(String(v2Text.note || ''), /text.*content/);
  assert.ok((await mem.readRef('note:w1148-v2-text')).content.includes('v2 text 正文'));

  // v2 body alias for todo creation; status-only update still keeps content untouched
  const v2Todo = await v2.call('mem_note', { id: 'bm-w1148-todo', kind: 'todo', title: 'todo body', body: '待办正文' });
  assert.equal(v2Todo.ok, true);
  assert.equal(v2Todo.kind, 'todo');
  assert.match(String(v2Todo.note || ''), /body.*content/);
  assert.ok((await mem.readRef('note:bm-w1148-todo')).content.includes('待办正文'));

  const v2Done = await v2.call('mem_note', { id: 'bm-w1148-todo', kind: 'todo', status: 'done' });
  assert.equal(v2Done.ok, true);
  assert.equal(v2Done.status, 'done');
  assert.equal(v2Done.note, undefined);
  assert.ok((await mem.readRef('note:bm-w1148-todo')).content.includes('待办正文'));

  // v2 append string ignores body fallback
  await v2.call('mem_note', { id: 'w1148-v2-body', append: '追加段落', body: '不应覆盖 append' });
  const appended = await mem.readRef('note:w1148-v2-body');
  assert.ok(appended.content.includes('追加段落'));
  assert.ok(!appended.content.includes('不应覆盖 append'));
});

test('W-1148: section deletion with content:"" works cleanly and empty content fails with actionable hint', async (t) => {
  const mem = await makeMem(t);
  const v1 = createSelfMemToolkit(mem, { agentId: AGENT });
  const v2 = createSelfMemToolkitV2(mem, { agentId: AGENT });

  await v1.call('mem_note', {
    noteId: 'w1148-sec',
    title: '分节测试',
    content: '## 保留\nkeep\n\n## 删除\nbye',
  });

  // Explicit content: "" deletes section even if body is also supplied
  const delRes = await v1.call('mem_note', { noteId: 'w1148-sec', section: '删除', content: '', body: '不应替换' });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.note, undefined);
  let doc = await mem.readRef('note:w1148-sec');
  assert.ok(doc.content.includes('## 保留'));
  assert.ok(!doc.content.includes('## 删除'));
  assert.ok(!doc.content.includes('不应替换'));

  // v2 section edit via body alias + v2 section deletion with content:""
  const v2Sec = await v2.call('mem_note', { id: 'w1148-sec', section: '新增', body: '节正文' });
  assert.equal(v2Sec.ok, true);
  assert.match(String(v2Sec.note || ''), /body.*content/);
  doc = await mem.readRef('note:w1148-sec');
  assert.ok(doc.content.includes('## 新增\n节正文'));

  const v2Del = await v2.call('mem_note', { id: 'w1148-sec', section: '新增', content: '' });
  assert.equal(v2Del.ok, true);
  assert.equal(v2Del.note, undefined);
  doc = await mem.readRef('note:w1148-sec');
  assert.ok(!doc.content.includes('## 新增'));

  // Missing/blank content via toolkit still throws EMPTY_NOTE with actionable hint
  for (const args of [
    { title: 'empty1' },
    { title: 'empty2', content: '   ' },
    { title: 'empty3', body: '   ', text: '' },
    { noteId: 'w1148-new-empty-sec', section: '不存在', content: '' },
  ]) {
    await assert.rejects(v1.call('mem_note', args), (err) => {
      assert.equal(err.code, 'EMPTY_NOTE');
      assert.match(err.message, /pass non-empty "content"/);
      return true;
    });
  }

  // Direct addNote() / HTTP POST /v1/notes with body or text emits explicit mismatch diagnostic
  await assert.rejects(mem.addNote({ title: 'direct-body', body: 'hi' }), (err) => {
    assert.equal(err.code, 'EMPTY_NOTE');
    assert.match(err.message, /got "body"; pass "content" instead/);
    return true;
  });
  await assert.rejects(mem.addNote({ title: 'direct-text', text: 'hi' }), (err) => {
    assert.equal(err.code, 'EMPTY_NOTE');
    assert.match(err.message, /got "text"; pass "content" instead/);
    return true;
  });
  await assert.rejects(mem.addNote({ noteId: 'w1148-direct-sec', section: '新节', content: '', body: 'hi' }), (err) => {
    assert.equal(err.code, 'EMPTY_NOTE');
    assert.match(err.message, /got "body"; pass "content" instead/);
    return true;
  });

  const srv = createSelfMemHttpServer({ mem, token: 'w1148-tok' });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');
  const client = new RemoteSelfMemClient({ baseUrl: url, token: 'w1148-tok' });
  const remoteKit = createSelfMemToolkit(client, { agentId: AGENT });

  const remoteBody = await remoteKit.call('mem_note', { noteId: 'w1148-remote', title: 'remote body', body: '远程正文' });
  assert.equal(remoteBody.ok, true);
  assert.match(String(remoteBody.note || ''), /body.*content/);
  assert.ok((await mem.readRef('note:w1148-remote')).content.includes('远程正文'));

  await assert.rejects(client.addNote({ title: 'http-body', body: 'hi' }), (err) => {
    assert.equal(err.code, 'EMPTY_NOTE');
    assert.match(err.message, /got "body"; pass "content" instead/);
    return true;
  });
});
