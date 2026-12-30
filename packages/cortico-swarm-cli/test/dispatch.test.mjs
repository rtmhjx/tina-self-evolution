import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../bin/cortico-swarm.mjs';
import {
  collectBoardSnapshot, dispatchTask, downSwarm, initSwarm, loadSwarmConfig,
  readTaskReport, statusSwarm, upSwarm,
} from '../src/index.mjs';
import { createCleanup, findFreeBasePort } from './_helpers.mjs';

async function fleet(t) {
  const cleanup = createCleanup(t);
  const dir = cleanup.tempDir('swarm-dispatch-');
  initSwarm({ dir, basePort: await findFreeBasePort() });
  cleanup.defer(() => downSwarm({ dir }));
  await upSwarm({ dir });
  return { dir, worker: 'worker-a', task: 'ship-001', goal: 'Count records.' };
}

test('mock runs past ten hops, ignores stale timers and reports, and keeps the original goal', async (t) => {
  const opts = await fleet(t);
  const call = (patch) => dispatchTask({ ...opts, ...patch });
  const first = await call({ holdMs: 400 });
  const url = loadSwarmConfig(opts.dir).workers[0].url;
  const secret = readFileSync(join(opts.dir, '.secrets', 'peer-stream.token'), 'utf8').trim();
  const report = (fence) => fetch(url + '/v1/report', {
    method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...fence, status: 'done', reportSeq: 1, summary: 'Outdated' }),
  });
  const steer = await call({ kind: 'steer', goal: 'Include archived records.', autoComplete: false });
  assert.equal((await report(first.fence)).status, 409);
  await assert.rejects(call({ kind: 'steer', expectedAssignmentRev: first.fence.assignmentRev }), { code: 'STALE_ASSIGNMENT_REV' });
  await assert.rejects(call({ kind: 'steer', wait: true, autoComplete: false, timeoutSec: 0.51 }), { code: 'WAIT_TIMEOUT' });
  const observed = (await statusSwarm({ dir: opts.dir })).nodes.find((n) => n.id === opts.worker).live;
  assert.equal(observed.activeTask.status, 'running', 'the old timer cannot finish a newer assignment');
  assert.equal(observed.activeTask.lastReportSeq, 0);
  assert.equal(observed.activeTask.hop, steer.fence.hop + 1);

  for (let hop = 4; hop <= 11; hop++) {
    const next = await call({ kind: 'steer', autoComplete: false });
    assert.equal(next.fence.hop, hop);
    assert.equal(next.dispatch.maxHops, 0);
  }
  const final = await call({ kind: 'steer', goal: 'Return the revised count.', wait: true });
  assert.equal(final.fence.hop, 12);
  assert.equal(final.completion.goal, opts.goal);
  const revised = await call({ kind: 'revise', goal: 'Two counts disagree.', wait: true });
  assert.equal(revised.dispatch.attempt, 2);
  assert.equal(revised.completion.lastReportSeq, 2);
  assert.equal(revised.completion.previousAttempts[0].lastReportId, final.completion.lastReportId);
  assert.equal((await collectBoardSnapshot({ dir: opts.dir })).episodes.taskCount, 1);
});

test('explicit hop budget survives continuation and an exhausted revision leaves the old done intact', async (t) => {
  const opts = await fleet(t);
  const first = await dispatchTask({ ...opts, maxHops: 2, autoComplete: false });
  assert.equal(first.dispatch.maxHops, 2);
  for (const maxHops of [0, 5]) {
    await assert.rejects(dispatchTask({ ...opts, kind: 'steer', maxHops }), { code: 'MAX_HOPS_CANNOT_INCREASE' });
  }
  const done = await dispatchTask({ ...opts, kind: 'steer', wait: true });
  assert.equal(done.dispatch.maxHops, 2);
  await assert.rejects(dispatchTask({ ...opts, kind: 'revise' }), { code: 'HOP_LIMIT_EXCEEDED', httpStatus: 409 });
  const observed = (await statusSwarm({ dir: opts.dir })).nodes.find((n) => n.id === opts.worker).live;
  assert.deepEqual(observed.tasks[opts.task], done.completion);
  await assert.rejects(dispatchTask(opts), { code: 'TASK_EXISTS' });
  const logs = [];
  t.mock.method(console, 'log', (message) => logs.push(message));
  const next = await dispatchTask({ ...opts, task: 'cancel-001', autoComplete: false });
  const args = ['dispatch', '--dir', opts.dir, '--worker', 'alpha', '--task-id', next.fence.taskId, '--kind', 'cancel', '--json'];
  assert.equal(await runCli(args), 0);
  const cancelled = JSON.parse(logs.at(-1));
  assert.equal(cancelled.completion.status, 'cancelled');
  assert.equal(cancelled.completion.acknowledgement, 'cancel');
  assert.equal(cancelled.completion.lastReportSeq, 0);
});

test('one snapshot per command, no conflict replay, no reuse of previous answers', async (t) => {
  const dir = createCleanup(t).tempDir('swarm-snapshot-');
  initSwarm({ dir });
  const opts = { dir, worker: 'a', task: 'case-001', kind: 'steer', goal: 'Next step', wait: true, timeoutSec: 1 };
  const task = {
    taskId: opts.task, assignmentRev: 5, epoch: 3, hop: 2,
    status: 'running', lastReportSeq: 4, lastReportStatus: 'need_decision', awaitingDecision: true,
  };
  const accepted = { ...task, assignmentRev: 9, hop: 3 };
  const done = { ...accepted, status: 'done', lastReportSeq: 5, lastReportStatus: 'done', awaitingDecision: false };
  const snapshot = (current) => ({
    ok: true, epoch: 3, globalAssignmentRev: 8, assignmentRev: 5,
    activeTask: current.status === 'running' ? current : null, tasks: { [opts.task]: current },
  });
  const posted = [];
  let queue;
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    if (body) posted.push(JSON.parse(body));
    const response = queue.shift();
    assert.ok(response, 'unexpected retry');
    return Response.json(response, { status: response.ok ? 200 : 409 });
  });
  queue = [snapshot(task), { ok: false, error: 'STALE_REPORT_SEQ', private: 'not for logs' }];
  await assert.rejects(dispatchTask(opts), (err) => err.code === 'STALE_REPORT_SEQ' && !err.message.includes('not for logs'));
  assert.deepEqual(posted, [{
    kind: 'steer', taskId: opts.task, text: opts.goal, expectedEpoch: 3, expectedAssignmentRev: 8, expectedReportSeq: 4,
  }]);

  queue = [snapshot(task), { ok: true, task: accepted }, snapshot(accepted), snapshot(done)];
  const result = await dispatchTask(opts);
  assert.equal(result.completion.status, 'done');
  assert.equal(result.dispatch.afterReportSeq, 4);
  queue = [snapshot(task), { ok: true, task: accepted }, snapshot({ ...done, epoch: 4 })];
  await assert.rejects(dispatchTask(opts), { code: 'ASSIGNMENT_CHANGED' });
  queue = [snapshot(task), { ok: true, task: { ...accepted, taskId: 'different' } }];
  await assert.rejects(dispatchTask(opts), { code: 'INVALID_PEER_RESPONSE' });
  assert.equal(readTaskReport(task, 4), null);
  assert.equal(readTaskReport({ ...done, lastReportStatus: 'progress' }), null);
  assert.equal(readTaskReport({ ...task, awaitingDecision: false, lastReportStatus: 'progress' }), null);
});

test('CLI result delegates to the host and prints status separately from acceptance', async (t) => {
  const logs = [];
  t.mock.method(console, 'log', (message) => logs.push(message));
  const args = ['result', '--dir', 'local', '--worker', 'a', '--task-id', 'case-001', '--timeout-sec', '8', '--wait'];
  const host = {
    async resultTask({ worker, task, dir, timeoutSec, wait }) {
      return {
        ok: true, worker, fence: { taskId: task, assignmentRev: 2, epoch: 1, hop: 2 },
        completion: { status: 'done', summary: `${dir} (${wait ? timeoutSec : 0})` },
      };
    },
  };
  assert.equal(await runCli(args, host), 0);
  assert.match(logs.join('\n'), /worker=a task=case-001/);
  assert.match(logs.join('\n'), /status=done acceptance=pending/);
  assert.match(logs.join('\n'), /local \(8\)/);
  const json = [...args, '--json'];
  assert.equal(await runCli(json, host), 0);
  assert.equal(JSON.parse(logs.at(-1)).completion.status, 'done');
});
