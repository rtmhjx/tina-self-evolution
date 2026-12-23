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

function respond(res, model, name, args) {
  const id = 'resp_' + randomUUID();
  const item = { id: 'fc_' + randomUUID(), type: 'function_call', call_id: randomUUID(), name, arguments: '', status: 'in_progress' };
  const result = { ...item, arguments: JSON.stringify(args), status: 'completed' };
  const response = { id, model, object: 'response', output: [], status: 'in_progress', created_at: Math.floor(Date.now() / 1000) };
  const events = [
    { type: 'response.created', response },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: result.arguments },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: result.arguments },
    { type: 'response.output_item.done', output_index: 0, item: result },
    { type: 'response.completed', response: { ...response, output: [result], status: 'completed', usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } } },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [sequence_number, e] of events.entries()) {
    res.write('event: ' + e.type + '\ndata: ' + JSON.stringify({ ...e, sequence_number }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}

async function offlineModel(t, note) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { input, instructions, tools, model } = JSON.parse(Buffer.concat(chunks).toString());
    const wire = JSON.stringify({ input, instructions });
    const node = /Node (flagship|worker-a|worker-b)\./.exec(wire)?.[1];
    const start = input.findLastIndex(i => JSON.stringify(i).includes('kind=dispatch task='));
    const frame = JSON.stringify(input[start] ?? {});
    const taskId = /kind=dispatch task=([\w.-]+)/.exec(frame)?.[1];
    const names = tools.map(t => t.name);
    requests.push({ url: req.url, auth: Boolean(req.headers.authorization), model, node, names, wire });
    const send = (name, args = {}) => respond(res, model, name, args);
    if (node === 'flagship' || !taskId) return send('end_turn');
    const previous = input.slice(start).findLast(item => item.type === 'function_call' && ['mem_note', 'mem_search', 'peer_report'].includes(item.name));
    if (previous?.name === 'peer_report') return send('end_turn');
    const fence = {
      taskId, assignmentRev: Number(/assignmentRev: (\d+)/.exec(frame)?.[1]),
      epoch: Number(/epoch: (\d+)/.exec(frame)?.[1]), hop: Number(/hop=(\d+)/.exec(frame)?.[1]),
      reportSeq: Number(/nextReportSeq: (\d+)/.exec(frame)?.[1]),
    };
    if (taskId === 'blocked-extra') return send('peer_report', {
      ...fence, status: 'blocked', summary: 'There is no workspace tool.',
    });
    if (!previous) {
      if (node === 'worker-a') return send('mem_note', { title: 'Fleet orchard', content: note });
      return send('mem_search', { query: 'orchard' });
    }
    const content = JSON.stringify(input.find(item => item.type === 'function_call_output' && item.call_id === previous.call_id)?.output ?? '');
    const summary = node === 'worker-a'
      ? (content.includes('note:') ? 'Stored the orchard note.' : 'Note not stored.')
      : (content.includes(note) ? 'Found ' + note : 'No matching data.');
    return send('peer_report', { ...fence, status: 'done', summary });
  });
  server.listen(0, local);
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { requests, url: 'http://' + local + ':' + server.address().port + '/v1' };
}

test('Tina BYOK runs three Cores, shares explicitly written notes, receives fenced peer results and shuts down', { timeout: 145_000 }, async t => {
  const note = 'orchard ' + randomUUID();
  const model = await offlineModel(t, note);
  const dir = await fleet(t);
  const sentinel = 'unrelated-' + randomUUID();
  const launch = await invoke(dir, ['up', '--mode', 'byok', '--model-url', model.url, '--model', 'offline', '--ttl-sec', '120'], {
    OPENAI_API_KEY: sentinel, DEEPSEEK_API_KEY: sentinel, GEMINI_API_KEY: sentinel, UNRELATED: sentinel,
  });
  const services = Object.values(launch.services);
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
  }
  const status = await invoke(dir, ['status']);
  assert.equal(status.episodes.count, 4);
  assert.equal(status.nodes.find(s => s.id === 'flagship').reportsReceived, 2);
  for (let i = 0; i < 30 && !model.requests.some(r => r.node === 'flagship' && r.wire.includes(note)); i++) await delay(100);
  assert.ok(model.requests.some(r => r.node === 'flagship' && r.wire.includes(note)));
  assert.ok(model.requests.every(r => r.url === '/v1/responses' && !r.auth && r.model === 'offline'));
  assert.ok(model.requests.every(r => !r.names.some(n => n === 'self_memory_patch' || n.includes('file') || n.includes('workspace'))));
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
    'dispatch', '--worker', 'a', '--task', 'blocked-extra', '--goal', 'Check whether a workspace is available.',
    '--wait', '--timeout-sec', '18',
  ]), error => {
    const { completion } = JSON.parse(error.stdout);
    assert.equal(completion.summary, 'There is no workspace tool.');
    assert.equal(completion.epoch, 2);
    assert.equal(completion.assignmentRev, 2);
    return completion.status === 'blocked' && error.code === 1;
  });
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
