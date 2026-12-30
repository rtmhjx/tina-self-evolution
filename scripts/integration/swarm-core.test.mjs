import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isPortAvailable } from 'cortico-swarm-cli';

const cli = fileURLToPath(new URL('../swarm.mjs', import.meta.url));
const run = promisify(execFile);
const local = '127.0.0.1';

async function findFreeBasePort() {
  for (let i = 0; i < 30; i++) {
    const base = 18000 + Math.floor(Math.random() * 25000);
    const ports = await Promise.all([0, 10, 11, 21, 22, 31, 32].map(n => isPortAvailable(base + n, local)));
    if (ports.every(p => p.available)) return base;
  }
  throw new Error('No free loopback port group for Swarm.');
}

async function invoke(dir, args, extra = {}) {
  const keep = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|LANG)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k)));
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const { stdout } = await run(process.execPath, [cli, ...args, '--dir', dir, '--json'], {
    env: { ...env, ...extra, HOME: dir, USERPROFILE: dir }, windowsHide: true, timeout: 100_000,
  });
  return JSON.parse(stdout);
}

async function fleet(t) {
  const root = mkdtempSync(join(tmpdir(), 'tina-swarm-'));
  const dir = join(root, 'test fleet');
  t.after(async () => {
    try {
      if (existsSync(join(dir, '.runtime/state.json'))) await invoke(dir, ['down']);
    } finally { await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });
  await invoke(dir, ['init', '--base-port', String(await findFreeBasePort())]);
  return dir;
}

function respond(res, model, name, args, more = []) {
  const id = 'resp_' + randomUUID();
  const output = [];
  const response = { id, model, object: 'response', output: [], status: 'in_progress', created_at: Math.floor(Date.now() / 1000) };
  const events = [{ type: 'response.created', response }];
  for (const [tool, params] of [[name, args], ...more]) {
    const item = { id: 'fc_' + randomUUID(), type: 'function_call', call_id: randomUUID(), name: tool, arguments: '', status: 'in_progress' };
    const result = { ...item, arguments: JSON.stringify(params), status: 'completed' };
    const output_index = output.length;
    output.push(result);
    events.push(
      { type: 'response.output_item.added', output_index, item },
      { type: 'response.function_call_arguments.delta', output_index, item_id: item.id, delta: result.arguments },
      { type: 'response.function_call_arguments.done', output_index, item_id: item.id, arguments: result.arguments },
      { type: 'response.output_item.done', output_index, item: result },
    );
  }
  events.push({ type: 'response.completed', response: {
    ...response, output, status: 'completed', usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
  } });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [sequence_number, e] of events.entries()) {
    res.write('event: ' + e.type + '\ndata: ' + JSON.stringify({ ...e, sequence_number }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}

async function offlineModel(t, note) {
  const requests = [];
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { input, instructions, tools, model, reasoning } = JSON.parse(Buffer.concat(chunks).toString());
    const wire = JSON.stringify({ input, instructions });
    const node = /Node (flagship|worker-a|worker-b)\./.exec(wire)?.[1];
    const names = tools.map(t => t.name);
    const schema = tools.find(t => t.name === 'peer_report')?.parameters;
    const fields = schema?.required;
    const properties = Object.keys(schema?.properties ?? {});
    requests.push({ url: req.url, auth: Boolean(req.headers.authorization), model, node, names, fields, properties, reasoning, wire });
    const send = (name, args = {}) => respond(res, model, name, args);
    const last = n => input.slice(n).findLast(item => item.type === 'function_call');
    const output = call => JSON.stringify(input.find(item => item.type === 'function_call_output' && item.call_id === call.call_id)?.output ?? '');
    if (node === 'flagship') {
      const index = input.findLastIndex(i => JSON.stringify(i).includes('[review reportId='));
      const header = JSON.stringify(input[index] ?? {});
      const [, reportId, taskId] = /reportId=([\w.-]+) taskId=([\w.-]+)/.exec(header) ?? [];
      if (!reportId || !header.includes('status=done')) return send('end_turn');
      const previous = last(index);
      if (previous) {
        if (JSON.parse(previous.arguments).action !== 'inspect') return send('end_turn');
        const correct = output(previous).includes('twenty-one');
        return send('review_delivery', { taskId, reportId, action: correct ? 'accepted' : 'needs_work',
          reason: correct ? 'The file contains the requested answer.' : 'The file contains the wrong answer.' });
      }
      return taskId === 'revise-file'
        ? send('review_delivery', { taskId, reportId, action: 'inspect', artifact: 'answer.txt' })
        : send('review_delivery', { taskId, reportId, action: 'unknown', reason: 'Only a summary is available.' });
    }
    const assignment = /kind=(dispatch|revise|steer|cancel) task=([\w.-]+)/;
    const start = input.findLastIndex(i => assignment.test(JSON.stringify(i)));
    const frame = JSON.stringify(input[start] ?? {});
    const [, kind, taskId] = assignment.exec(frame) ?? [];
    if (!taskId || kind === 'cancel') return send('end_turn');
    const previous = last(start);
    // Worker A deliberately ignores version counters. A progress
    // and final report can belong to the same response or successive rounds.
    if (taskId === 'late-control' && !previous) {
      if (kind === 'dispatch') {
        pending.resolve();
        await release.promise;
        // Some transports abort immediately on interrupt, others drain the
        // response. Neither may commit this call against the newer revision.
        if (res.destroyed) return;
        return send('peer_report', { taskId, status: 'done', summary: 'Obsolete answer.' });
      }
      return send('peer_report', { taskId, status: 'done', summary: 'Corrected answer.' });
    }
    if (taskId === 'progress-rounds' && previous?.name === 'peer_report'
      && JSON.parse(previous.arguments).status === 'progress') {
      return send('peer_report', { taskId, status: 'done', summary: 'Second round.' });
    }
    if (previous?.name === 'peer_report') return send('end_turn');
    if (taskId === 'progress-rounds') return send('peer_report', { taskId, status: 'progress', summary: 'First round.' });
    if (taskId === 'progress-batch') {
      return respond(res, model, 'peer_report', { taskId, status: 'progress', summary: 'First call.' }, [
        ['peer_report', { taskId, status: 'done', summary: 'Second call.' }],
      ]);
    }
    if (taskId === 'blocked-extra') return send('peer_report', {
      taskId, status: 'blocked', summary: 'There is no external printer.',
    });
    if (taskId === 'revise-file') {
      if (!previous) return send('write_file', { path: 'answer.txt', content: kind === 'dispatch' ? 'wrong' : 'twenty-one' });
      return send('peer_report', { taskId, status: 'done', summary: 'The file is correct.', artifacts: ['answer.txt'] });
    }
    if (taskId === 'decide-once') return send('peer_report', {
      taskId, status: kind === 'dispatch' ? 'need_decision' : 'done',
      summary: kind === 'dispatch' ? 'Which orchard?' : 'North selected.',
    });
    if (taskId === 'defer-resume') return send('peer_report', kind === 'dispatch'
      ? { taskId, status: 'progress', summary: 'Waiting.', awaitingAsync: true }
      : { taskId, status: 'done', summary: 'Signal received.' });
    if (taskId === 'defer-once') return send('peer_report', {
      taskId, status: 'progress', summary: 'Waiting for a signal.', awaitingAsync: true,
    });
    if (!previous) {
      if (node === 'worker-a') return send('mem_note', { title: 'Fleet orchard', content: note });
      return send('mem_search', { query: 'orchard' });
    }
    const content = output(previous);
    if (node === 'worker-a' && previous.name === 'mem_note') {
      const ref = /note:[A-Za-z0-9._-]+/.exec(content)?.[0];
      if (ref) return send('tina_review', { action: 'try', tool: 'write_file', ref });
    }
    const summary = node === 'worker-a'
      ? (previous.name === 'tina_review' && content.includes('note:') ? 'Stored the orchard note.' : 'Note not stored.')
      : (content.includes(note) ? 'Found ' + note : 'No matching data.');
    if (node === 'worker-b') {
      return send('peer_report', {
        taskId, status: 'done', summary,
        assignmentRev: Number(/assignmentRev: (\d+)/.exec(frame)?.[1]),
        epoch: Number(/epoch: (\d+)/.exec(frame)?.[1]),
        hop: Number(/hop=(\d+)/.exec(frame)?.[1]),
        reportSeq: Number(/nextReportSeq: (\d+)/.exec(frame)?.[1]),
      });
    }
    return send('peer_report', { taskId, status: 'done', summary });
  });
  server.listen(0, local);
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return {
    requests, url: 'http://' + local + ':' + server.address().port + '/v1',
    pending: pending.promise, release: release.resolve,
  };
}

test('Tina BYOK runs three Cores, shares explicitly written notes, receives fenced peer results and shuts down', { timeout: 145_000 }, async t => {
  const note = 'orchard ' + randomUUID();
  const model = await offlineModel(t, note);
  const dir = await fleet(t);
  const config = join(dir, 'swarm.json');
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  settings.workers[0].reasoningEffort = 'high';
  settings.workers[1].thinking = false;
  settings.workers[1].strictFence = true; // This node deliberately exercises the old manual protocol.
  settings.selfEvo.maxCardsPerRound = 1;
  writeFileSync(config, JSON.stringify(settings));
  const sentinel = 'unrelated-' + randomUUID();
  const launch = await invoke(dir, ['up', '--mode', 'byok', '--model-url', model.url, '--model', 'offline', '--ttl-sec', '120'], {
    OPENAI_API_KEY: sentinel, DEEPSEEK_API_KEY: sentinel, GEMINI_API_KEY: sentinel, UNRELATED: sentinel,
  });
  const services = Object.values(launch.services);
  assert.equal(launch.services['worker-a'].strictFence, false);
  assert.equal(launch.services['worker-b'].strictFence, true);
  assert.equal(new Set(services.map(s => s.pid)).size, 4);
  assert.equal((await invoke(dir, ['status'])).runningCount, 4);
  assert.equal(model.requests.length, 0, 'Starting a fleet does not call a model');
  for (const svc of services) {
    const endpoint = svc.url + (svc.role === 'self-mem' ? '/v1/stats' : '/v1/status');
    assert.equal((await fetch(endpoint)).status, 401);
  }
  const dispatch = (worker, goal) => invoke(dir, [
    'dispatch', '--worker', worker, '--goal', goal, '--task', 'orchard-' + worker, '--wait', '--timeout-sec', '18',
  ]);
  const a = await dispatch('a', 'Save a shared example note.');
  assert.equal(a.completion.summary, 'Stored the orchard note.');
  const b = await dispatch('b', 'Read the shared example note.');
  assert.equal(b.completion.summary, 'Found ' + note);
  for (const answer of [a, b]) {
    assert.deepEqual(answer.fence, { taskId: answer.completion.taskId, assignmentRev: 1, hop: 1, epoch: 1 });
    assert.equal(answer.completion.lastReportSeq, 1);
    assert.equal(answer.completion.status, 'done');
    assert.deepEqual(answer.completion.artifactCheck, { verification: 'none', declared: 0, checked: 0 });
  }
  const status = await invoke(dir, ['status']);
  assert.equal(status.episodes.count, 4);
  assert.equal(status.nodes.find(s => s.id === 'flagship').reportsReceived, 2);
  for (let i = 0; i < 30 && !model.requests.some(r => r.node === 'flagship' && r.wire.includes(note)); i++) await delay(100);
  assert.ok(model.requests.some(r => r.node === 'flagship' && r.wire.includes(note)));
  assert.ok(model.requests.every(r => r.url === '/v1/responses' && !r.auth && r.model === 'offline'));
  assert.ok(model.requests.every(r => !r.names.includes('self_memory_patch') && r.names.includes('write_file') && r.names.includes('tina_review')));
  assert.ok(model.requests.some(r => r.node === 'worker-a' && r.reasoning?.effort === 'high'));
  assert.ok(model.requests.some(r => r.node === 'worker-b' && r.reasoning?.effort === 'none'));
  for (const request of model.requests) {
    const versions = ['assignmentRev', 'epoch', 'hop', 'reportSeq'];
    if (request.node === 'flagship') assert.ok(request.names.includes('review_delivery'));
    else if (request.node === 'worker-b') {
      assert.deepEqual(request.fields, ['taskId', 'status', 'summary', ...versions]);
    } else {
      assert.deepEqual(request.fields, ['taskId', 'status', 'summary']);
      assert.ok(!versions.some(field => request.properties.includes(field)));
    }
  }
  const node = status.nodes.find(n => n.id === 'worker-a');
  assert.equal(node.roundsSource, 'startup');
  assert.deepEqual(node.rounds, { soft: 0, hard: 0 });
  assert.equal(node.selfEvo.maxCardsPerRound, 1);
  assert.equal(node.spec.reasoningEffort, 'high');
  assert.equal(node.protocol, 'responses');
  for (const id of ['worker-a', 'worker-b', 'flagship']) {
    assert.ok(existsSync(join(dir, 'byok/deployments', id, 'data/self-evo/reflex.sqlite')));
  }
  const board = await invoke(dir, ['board', '--once']);
  assert.equal(board.swarm.runningCount, 4);
  const visible = JSON.stringify([launch, status, board]) + readFileSync(join(dir, 'episodes.jsonl'), 'utf8');
  assert.ok(!visible.includes(note));
  assert.ok(!visible.includes('Save a shared example'));
  assert.ok(!JSON.stringify([visible, model.requests]).includes(sentinel));
  await assert.rejects(dispatch('b', 'Second assignment with the same ID'), error =>
    JSON.parse(error.stderr).error === 'TASK_EXISTS');
  await assert.rejects(invoke(dir, [
    'dispatch', '--worker', 'a', '--task', 'blocked-extra', '--goal', 'Print this on an external printer.',
    '--wait', '--timeout-sec', '18',
  ]), error => {
    const { completion } = JSON.parse(error.stdout);
    assert.equal(completion.summary, 'There is no external printer.');
    assert.equal(completion.epoch, 2);
    assert.equal(completion.assignmentRev, 2);
    return completion.status === 'blocked' && error.code === 1;
  });
  const lookup = task => invoke(dir, ['result', '--task', task, '--worker', 'a', '--wait', '--timeout-sec', '12']);
  const command = async (kind, task, goal) => (await invoke(dir, [
    'dispatch', '--kind', kind, '--worker', 'a', '--task', task, '--goal', goal, '--wait', '--timeout-sec', '18',
  ])).completion;
  assert.equal((await lookup('orchard-a')).completion.acceptance.outcome, 'unknown');
  const first = await command('dispatch', 'revise-file', 'Write twenty-one to answer.txt.');
  assert.equal(first.artifactCheck.verification, 'local_nonempty');
  assert.equal((await lookup('revise-file')).completion.acceptance.outcome, 'needs_work');
  const revised = await command('revise', 'revise-file', 'The answer is wrong. Please correct it.');
  assert.equal(revised.lastReportSeq, first.lastReportSeq + 1);
  assert.equal(revised.attempt, 2);
  const checked = (await lookup('revise-file')).completion;
  assert.equal(checked.acceptance.outcome, 'accepted');
  assert.equal(checked.reportId, revised.reportId);
  assert.notEqual(revised.reportId, first.reportId);
  const question = await command('dispatch', 'decide-once', 'Which orchard?');
  assert.equal(question.status, 'need_decision');
  assert.equal(question.awaitingDecision, true);
  assert.equal((await lookup('decide-once')).completion.reportId, question.reportId);
  const next = await command('steer', 'decide-once', 'Use the north orchard.');
  assert.equal(next.summary, 'North selected.');
  assert.equal(next.lastReportSeq, question.lastReportSeq + 1);
  for (const [task, summary] of [['progress-rounds', 'Second round.'], ['progress-batch', 'Second call.']]) {
    const completed = await command('dispatch', task, 'Return a progress report, then finish.');
    assert.equal(completed.lastReportSeq, 2);
    assert.equal(completed.status, 'done');
    assert.equal(completed.summary, summary);
  }
  const advance = (kind, goal) => invoke(dir, [
    'dispatch', '--worker', 'a', '--kind', kind, '--task', 'late-control', '--goal', goal,
  ]);
  const initial = await advance('dispatch', 'Pause before replying.');
  let correction;
  try {
    await Promise.race([model.pending, delay(12_000, undefined, { ref: false }).then(() => {
      throw new Error('The held model request never arrived.');
    })]);
    // Only Core owns the request snapshot. Even authenticated HTTP clients
    // must send an explicit fence. Use this disposable fleet's own token.
    const fixture = readFileSync(join(dir, '.secrets', 'peer-stream.token'), 'utf8').trim();
    const bare = await fetch(launch.services['worker-a'].url + '/v1/report', {
      method: 'POST', headers: { authorization: 'Bearer ' + fixture, 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'late-control', status: 'done', summary: 'Missing fence.' }),
    });
    assert.equal(bare.status, 400);
    assert.equal((await bare.json()).error, 'FENCE_REQUIRED');
    correction = await advance('steer', 'Use the corrected answer.');
  } finally {
    model.release();
  }
  const actual = (await lookup('late-control')).completion;
  assert.equal(actual.summary, 'Corrected answer.');
  assert.equal(actual.lastReportSeq, 1);
  assert.equal(actual.assignmentRev, correction.fence.assignmentRev);
  assert.equal(actual.assignmentRev, initial.fence.assignmentRev + 1);
  assert.equal(actual.epoch, initial.fence.epoch);
  const waiting = await command('dispatch', 'defer-resume', 'Wait for a signal.');
  assert.equal(waiting.awaitingAsync, true);
  const resumed = await command('steer', 'defer-resume', 'Signal arrived.');
  assert.equal(resumed.summary, 'Signal received.');
  assert.equal(resumed.lastReportSeq, waiting.lastReportSeq + 1);
  assert.equal((await command('dispatch', 'defer-once', 'Wait for a signal.')).awaitingAsync, true);
  assert.equal((await command('cancel', 'defer-once', 'No signal needed.')).status, 'cancelled');
  const cancellation = (await lookup('defer-once')).completion;
  assert.equal(cancellation.acknowledgement, 'cancel');
  assert.equal(cancellation.summary, undefined);
  assert.equal(cancellation.reportId, undefined);
  assert.ok(!readFileSync(join(dir, 'episodes.jsonl'), 'utf8').includes('twenty-one'));
  const down = await invoke(dir, ['down']);
  assert.equal(down.ok, true);
  assert.equal(down.stopped.length, 4);
  for (const s of services) assert.ok((await isPortAvailable(s.port, local)).available);
  assert.equal((await invoke(dir, ['status'])).runningCount, 0);
  assert.equal((await invoke(dir, ['down'])).alreadyStopped, true);
});

test('Tina BYOK fails before spawning if the endpoint or required keys are missing', async t => {
  const dir = await fleet(t);
  for (const [args, code] of [[[], 'BYOK_PREREQUISITES_MISSING'], [['--model-url', 'https://example.invalid'], 'INVALID_MODEL_URL']]) {
    await assert.rejects(invoke(dir, ['up', '--mode', 'byok', ...args]), e => JSON.parse(e.stderr).error === code);
  }
  const { url } = await offlineModel(t, 'unused');
  for (const [value, code] of [['', 'INSECURE_OR_MISSING_TOKEN'], ['short', 'INVALID_TOKEN']]) {
    writeFileSync(join(dir, '.secrets', 'peer-stream.token'), value);
    await assert.rejects(invoke(dir, ['up', '--mode', 'byok', '--model-url', url]), e => JSON.parse(e.stderr).error === code);
  }
  assert.equal(existsSync(join(dir, '.runtime/state.json')), false);
});

test('Tina BYOK stops on expiry without making an unsolicited inference', { timeout: 110_000 }, async t => {
  const { requests, url } = await offlineModel(t, 'unused');
  const dir = await fleet(t);
  const launch = await invoke(dir, ['up', '--mode', 'byok', '--model-url', url, '--ttl-sec', '5']);
  const state = () => JSON.parse(readFileSync(join(dir, '.runtime/state.json'), 'utf8'));
  for (let i = 0; i < 150 && !state().stoppedAt; i++) await delay(150);
  assert.equal(state().reason, 'expired');
  assert.equal(state().graceful, true);
  assert.equal(requests.length, 0);
  for (const s of Object.values(launch.services)) assert.ok((await isPortAvailable(s.port, local)).available);
});

test('the root CLI keeps the original mock lifecycle', async t => {
  const dir = await fleet(t);
  const initial = await invoke(dir, ['up']);
  assert.equal(initial.mode, 'mock');
  const result = await invoke(dir, ['dispatch', '--worker', 'alpha', '--task', 'sample', '--goal', 'Offline mock', '--wait']);
  assert.equal(result.completion.status, 'done');
  const closed = await invoke(dir, ['down']);
  assert.equal(closed.stopped.length, 4);
});
