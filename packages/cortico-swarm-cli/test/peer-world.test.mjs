import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { dispatchTask, initSwarm } from '../src/index.mjs';
import { createCleanup } from './_helpers.mjs';

// Monorepo integration only. The standalone CLI has no World dependency.
const peerUrl = new URL('../../cortico-world-peer-stream/src/world.mjs', import.meta.url);

test('real Peer World keeps one identity across questions, async waits and returned work', {
  skip: !existsSync(peerUrl) && 'sibling Peer World source not installed',
  timeout: 20_000,
}, async (t) => {
  const { default: peerWorld } = await import(peerUrl);
  const cleanup = createCleanup(t);
  const dir = cleanup.tempDir('swarm-peer-');
  initSwarm({ dir });
  const tokenFile = '.secrets/peer-stream.token';
  const token = readFileSync(join(dir, tokenFile), 'utf8').trim();
  const receipts = [];
  const receiver = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const receipt = JSON.parse(Buffer.concat(chunks).toString());
    receipts.push(receipt);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: receipt.id, state: 'accepted', server_seq: receipts.length }));
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  cleanup.defer(() => new Promise((resolve) => { receiver.close(resolve); receiver.closeAllConnections(); }));
  const world = peerWorld.create({
    cfg: {
      ...peerWorld.defaults(), enabled: true, host: '127.0.0.1', port: 0,
      token, callbackToken: token, strictFence: true, workerTag: 'worker-a',
      callbackUrl: `http://127.0.0.1:${receiver.address().port}/v1/messages`,
    },
    dataDir: dir, botDir: dir, secret: () => '', structuredReports: true,
  });
  const events = [];
  let wake;
  await world.start({
    async push(event) {
      events.push(event);
      wake?.(event);
      return { cursor: events.length, ...event };
    },
    log: { info() {}, warn() {}, error() {} },
  });
  cleanup.defer(() => world.stop());
  const url = `http://127.0.0.1:${world.address().port}`;
  const peer = { id: 'worker-a', url, tokenFile };
  const options = { dir, worker: 'a', task: 'check-invoice', goal: 'Check this private invoice.', wait: true, timeoutSec: 5, peer };
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const status = () => fetch(url + '/v1/status', { headers }).then((res) => res.json());

  // Script the worker's report. The World and CLI perform their own HTTP,
  // assignment, callback, acknowledgement and polling logic.
  async function exchange(command, reportStatus, awaitingAsync = false) {
    const delivered = new Promise((resolve) => { wake = resolve; });
    const [out] = await Promise.all([
      dispatchTask({ ...options, ...command }),
      delivered.then(async () => {
        const s = await status();
        const { taskId, assignmentRev, epoch, hop } = s.activeTask;
        const response = await fetch(url + '/v1/report', {
          method: 'POST', headers, body: JSON.stringify({
            taskId, assignmentRev, epoch, hop, reportSeq: s.nextReportSeq,
            status: reportStatus, awaitingAsync, summary: 'Scripted ' + reportStatus,
          }),
        });
        assert.equal((await response.json()).ok, true);
      }),
    ]);
    wake = undefined;
    assert.equal(out.completion.status, reportStatus);
    assert.equal(out.completion.lastReportId, receipts.at(-1).id);
    assert.equal(out.completion.lastReportSeq, out.dispatch.afterReportSeq + 1);
    return out;
  }

  const question = await exchange({}, 'need_decision');
  assert.equal(question.completion.awaitingDecision, true);
  assert.equal(question.dispatch.maxHops, 0);
  const pending = await exchange({ kind: 'steer', goal: 'Check column A.' }, 'progress', true);
  assert.equal(pending.completion.awaitingAsync, true);
  assert.equal(pending.fence.hop, question.fence.hop + 1);
  const first = await exchange({ kind: 'steer', goal: 'The receipt has arrived.' }, 'done');
  assert.equal(first.completion.goal, options.goal);
  assert.equal(first.fence.epoch, question.fence.epoch);
  await assert.rejects(dispatchTask({ ...options, kind: 'revise', expectedReportSeq: 2 }), { code: 'STALE_REPORT_SEQ' });
  const fixed = await exchange({ kind: 'revise', goal: 'Column B was omitted.' }, 'done');
  assert.equal(fixed.fence.taskId, first.fence.taskId);
  assert.equal(fixed.fence.epoch, first.fence.epoch + 1);
  assert.equal(fixed.dispatch.attempt, 2);
  assert.equal(fixed.completion.goal, options.goal);
  assert.equal(fixed.completion.previousAttempts[0].lastReportId, first.completion.lastReportId);
  assert.equal(receipts.at(-1).report.correction, 'Column B was omitted.');
  assert.equal(receipts.at(-1).report.goal, options.goal);

  const open = await exchange({ task: 'second-invoice' }, 'need_decision');
  const cancelled = await dispatchTask({ ...options, kind: 'cancel', task: open.fence.taskId, goal: 'Cancel the extra check.' });
  assert.equal(cancelled.completion.status, 'cancelled');
  assert.equal(cancelled.completion.acknowledgement, 'cancel');
  assert.equal(cancelled.completion.lastReportSeq, open.completion.lastReportSeq);
  assert.equal((await status()).activeTask, null);
  assert.equal(receipts.length, 5, 'cancel does not synthesize another report');
  const rows = readFileSync(join(dir, 'episodes.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map((r) => r.event), [
    'dispatch', 'waiting', 'steer', 'waiting', 'steer', 'complete', 'revise', 'complete', 'dispatch', 'waiting', 'cancel',
  ]);
  assert.equal(JSON.stringify(rows).includes(options.goal), false);
  assert.equal(JSON.stringify(rows).includes(token), false);
});
