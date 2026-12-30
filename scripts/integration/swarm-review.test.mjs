/** Local inbox contract, including evidence the reviewer can actually inspect. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildCallbackId } from 'cortico-world-peer-stream';
import { JsonlEventStore } from '../../vendor/cortico/src/core/event-store.ts';
import { flagship } from '../swarm/flagship.mjs';

const worker = 'worker-a';
const taskId = 'demo';
function callback(seq, status = 'done', artifacts = []) {
  return {
    id: buildCallbackId({ workerTag: worker, taskId, epoch: 1, seq }), text: 'Peer summary',
    report: { worker, taskId, epoch: 1, hop: 1, assignmentRev: 1, reportSeq: seq,
      artifacts, status, summary: 'sample ' + seq, goal: 'prepare a reference' },
  };
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-'));
  const workspace = join(dir, worker);
  mkdirSync(workspace);
  const store = new JsonlEventStore({ dataDir: dir, run: 'r-20260415-202305-abc2' });
  const token = () => randomBytes(32).toString('hex');
  const peerToken = token(), callbackToken = token();
  const inbox = flagship({ port: 0, callbackToken, peerToken, workerRoots: { [worker]: workspace } });
  t.after(async () => { await inbox.stop(); rmSync(dir, { recursive: true, force: true }); });
  let fault;
  const port = await inbox.start({
    store,
    async pushEvent(event, opts) {
      if (event.type === fault) { fault = null; throw new Error('sample I/O error'); }
      if (event.type === 'peer.assessment' || event.meta?.reportSeq === 1) await delay(15);
      return store.append({ ...event, contextDelivery: opts.deliver === false ? 'archive-only' : 'deliver' });
    },
  });
  const request = async (path, body, credential = body ? callbackToken : peerToken) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/${path}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + credential },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  };
  const review = async (id, fields = {}) => {
    const out = await inbox.tools()[0].handler({ reportId: id, taskId, action: 'inspect', ...fields });
    return JSON.parse(typeof out === 'string' ? out : out.text);
  };
  return { store, dir, workspace, send: body => request('messages', body), review, request, failNext: type => { fault = type; } };
}

test('a single event backs retries and verdicts, including after another 256 reports', async t => {
  const { store, send, request, review, failNext, dir } = await setup(t);
  const one = callback(1);
  const id = one.id;
  assert.equal((await request('status', null, '')).status, 401);
  assert.equal((await send({ ...one, report: { ...one.report, worker: 'another' } })).status, 400);
  failNext('peer.report');
  assert.equal((await send(one)).status, 400);
  const retry = await Promise.all([send(one), send({ ...one, created_at: 'later' })]);
  assert.deepEqual(retry.map(r => r.server_seq), [1, 1]);
  assert.equal((await send({ ...one, text: 'changed' })).error, 'REPORT_CHANGED');
  assert.equal((await review(id)).report.summary, one.report.summary);
  assert.equal((await review(id, { taskId: 'other' })).error, 'INVALID_RECEIPT');
  assert.equal((await review(id, { action: 'accepted' })).error, 'REASON_REQUIRED');
  failNext('peer.assessment');
  const verdict = { action: 'unknown', reason: 'no file requested' };
  assert.equal((await review(id, verdict)).error, 'ASSESSMENT_NOT_SAVED');
  const both = await Promise.all([review(id, verdict), review(id, { ...verdict, action: 'accepted' })]);
  assert.equal(both.filter(r => r.ok).length, 1);
  assert.equal(both.filter(r => r.error === 'ALREADY_ASSESSED').length, 1);
  const decision = both.find(r => r.ok).acceptance;
  assert.ok((await review(id, { ...verdict, action: decision.outcome })).ok);
  assert.equal(store.currentCount(), 2);
  assert.equal(store.get(2).contextDelivery, 'archive-only');
  for (let n = 2; n <= 258; n++) assert.equal((await send(callback(n, 'progress'))).status, 200);
  assert.equal((await review(callback(2).id, verdict)).error, 'WORKER_NOT_DONE');
  assert.deepEqual(await request('status'), { status: 200, ok: true, reportsReceived: 258 });
  assert.deepEqual((await request('result/' + id)).acceptance, decision);
  assert.equal((await send(one)).server_seq, 1);
  assert.equal(store.currentCount(), 259);
  const after = new JsonlEventStore({ dataDir: dir, run: 'r-20260415-211442-abc3' });
  assert.deepEqual(after.get(2).meta.acceptance, decision);
  assert.deepEqual(after.get(1).meta.report, one.report);
});

test('review pages preserve split UTF-8 and binary bytes and only read the declared local files', async t => {
  const { dir, workspace, send, review } = await setup(t);
  const source = 'a'.repeat(16383) + '🗒中文\n';
  writeFileSync(join(workspace, 'one'), source);
  writeFileSync(join(workspace, 'two'), Buffer.from([0, 55, 255]));
  writeFileSync(join(dir, 'private'), 'outside');
  mkdirSync(join(workspace, 'folder'));
  if (process.platform !== 'win32') symlinkSync('../private', join(workspace, 'external'));
  const { id } = await send(callback(1, 'done', ['one', 'two', 'folder', 'external', '../private', 'https://invalid.local/']));
  const read = (artifact, offset) => review(id, { artifact, offset });
  const first = await read('one', 0);
  const second = await read('one', first.nextOffset);
  assert.equal(first.encoding, 'utf8');
  assert.equal(second.encoding, 'utf8');
  assert.equal(second.nextOffset, null);
  assert.equal(first.data + second.data, source);
  assert.equal(first.pageSha256, createHash('sha256').update(first.data).digest('hex'));
  assert.equal((await read('two')).data, 'ADf/');
  assert.equal((await read('two')).encoding, 'base64');
  assert.equal((await read('two', -1)).error, 'INVALID_PAGE');
  assert.equal((await read('folder')).error, 'INVALID_ARTIFACT');
  assert.equal((await read('missing')).error, 'UNDECLARED_ARTIFACT');
  for (const artifact of ['../private', 'external', 'https://invalid.local/']) {
    assert.equal((await read(artifact)).error, 'NOT_A_LOCAL_ARTIFACT');
  }
});
