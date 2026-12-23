import { fork } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import * as cli from 'cortico-swarm-cli';
import { HOST, RUNTIME, prepare, serviceEnv, stopFile, token, topology } from './config.mjs';

export const help = [
  '  selftest  Run offline dispatch, shared memory and shutdown checks in temporary directories.',
  '            Tina BYOK: [--model-url http://127.0.0.1:<port>/v1] [--model <name>] [--ttl-sec <n>]',
];

function inspect(dir) {
  const root = cli.resolveSwarmDir(dir);
  const state = cli.readRuntimeState(root);
  return { root, state, managed: state?.runtime === RUNTIME };
}

function currentTopology(root, state) {
  const plan = topology(root);
  if (!state.stoppedAt && [plan.memory, ...plan.nodes].some(n => state.services[n.id]?.url !== n.url)) {
    throw cli.swarmError('ENDPOINT_CHANGED', 'Service addresses changed. Stop the fleet and start it again.');
  }
  return plan;
}

function assertNoWorktree(options) {
  if (options.worktree) {
    throw cli.swarmError('WORKTREE_UNAVAILABLE', 'Tina BYOK workers use only memory and reporting tools. Omit --worktree.');
  }
}

export async function upSwarm(options) {
  if (options.mode !== 'byok') {
    if (options.modelUrl || options.model || options.ttlSec !== undefined) {
      throw cli.swarmError('INVALID_ARGS', 'Use --mode byok with model or lifetime settings.');
    }
    return cli.upSwarm({ ...options, mockEnv: serviceEnv(cli.resolveSwarmDir(options.dir)) });
  }
  assertNoWorktree(options);
  const { root, state } = inspect(options.dir);
  if (Object.values(state?.services ?? {}).some(s => cli.isPidAlive(s.pid))) {
    throw cli.swarmError('SWARM_ALREADY_RUNNING', 'Run swarm down before starting another fleet.');
  }
  const spec = prepare(root, options);
  for (const { port, id } of [spec.memory, ...spec.nodes]) {
    if (!(await cli.isPortAvailable(port, HOST)).available) {
      throw cli.swarmError('PORT_IN_USE', 'Port ' + port + ' is in use (' + id + ').');
    }
  }
  // Only this private IPC connection carries the selected keys. The supervisor owns all Core children.
  const child = fork(new URL('./supervisor.mjs', import.meta.url), [], {
    cwd: root, env: serviceEnv(root), detached: true, execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(cli.swarmError('START_TIMEOUT', 'Timed out waiting for the Core fleet.'));
    }, 90_000);
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(cli.swarmError('START_FAILED', 'The fleet supervisor exited before startup.'));
    });
    child.once('message', (msg) => {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      if (!msg.ok) reject(cli.swarmError(msg.error, msg.message));
      else resolve({ ...msg, swarmDir: root });
    });
    child.send(spec);
  });
}

export async function downSwarm(options) {
  const { root, state, managed } = inspect(options.dir);
  if (!managed) return cli.downSwarm(options);
  const entries = Object.values(state.services);
  if (!entries.length) return { ok: true, stopped: [], alreadyStopped: true };
  if (!/^[a-f0-9-]{36}$/.test(state.runId)) throw cli.swarmError('INVALID_RUN', 'Invalid Tina run ID.');
  // A run-specific file works on Windows too. Never send a signal to a PID read from mutable state.
  writeFileSync(stopFile(root, state.runId), '', { mode: 0o600 });
  const until = Date.now() + 25_000;
  while (Date.now() < until) {
    const current = cli.readRuntimeState(root);
    if (current?.runId === state.runId && current.stoppedAt) {
      return {
        ok: current.graceful, alreadyStopped: false,
        stopped: entries.map(({ id, role, pid }) => ({ id, role, pid, method: 'ipc' })),
      };
    }
    await delay(100);
  }
  throw cli.swarmError('STOP_TIMEOUT', 'The supervisor did not confirm a clean shutdown.');
}

async function get(url, bearer) {
  const response = await fetch(url, {
    headers: { authorization: 'Bearer ' + bearer }, redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw cli.swarmError('PEER_HTTP_ERROR', 'Local service returned HTTP ' + response.status);
  return response.json();
}

export async function statusSwarm(options) {
  const { root, state, managed } = inspect(options.dir);
  if (!managed) return cli.statusSwarm(options);
  const { memory, nodes } = currentTopology(root, state);
  const online = await Promise.all([memory, ...nodes].map(async ({ id, role, url }) => {
    const pid = state.services[id]?.pid;
    const alive = cli.isPidAlive(pid);
    const node = { id, role, url, pid, alive, httpReachable: false };
    if (!alive) return node;
    try {
      const mem = role === 'self-mem';
      const res = await get(url + (mem ? '/v1/health' : '/v1/status'), token(root, mem ? 'self-mem' : 'peer-stream'));
      return {
        ...node, httpReachable: res.ok === true, stateCounts: res.stateCounts,
        reportsReceived: res.reportsReceived, activeTaskId: res.activeTaskId,
      };
    } catch { return node; }
  }));
  const runningCount = online.filter(n => n.httpReachable).length;
  const episodes = join(root, 'episodes.jsonl');
  const count = existsSync(episodes) ? readFileSync(episodes, 'utf8').split('\n').filter(Boolean).length : 0;
  return {
    ok: true, mode: state.stoppedAt ? 'stopped' : 'byok', runtime: RUNTIME, nodes: online,
    running: runningCount > 0, runningCount, totalConfigured: online.length,
    expiresAt: state.expiresAt, reason: state.reason, episodes: { count },
  };
}

export async function dispatchTask(options) {
  const { root, state, managed } = inspect(options.dir);
  if (!managed) return cli.dispatchTask(options);
  assertNoWorktree(options);
  if (state.stoppedAt) throw cli.swarmError('SWARM_STOPPED', 'Start the swarm first.');
  const { nodes } = currentTopology(root, state);
  const alias = cli.assertValidWorkerId(options.worker).toLowerCase();
  const worker = nodes.find(n => n.role === 'worker' && (n.id === alias || n.aliases.includes(alias)));
  if (!worker) throw cli.swarmError('WORKER_NOT_FOUND', 'Unknown worker.');
  if (!cli.isPidAlive(state.services[worker.id]?.pid) || !cli.isPidAlive(state.services.flagship?.pid)) {
    throw cli.swarmError('PEER_UNAVAILABLE', 'The worker or flagship has stopped.');
  }
  const timeoutSec = options.timeoutSec ?? 90;
  if (timeoutSec < 1 || timeoutSec > 86_400) throw cli.swarmError('INVALID_ARGS', 'Invalid --timeout-sec.');
  const peerToken = token(root, 'peer-stream');
  const result = await cli.dispatchTask({
    ...options, timeoutSec, peer: { id: worker.id, url: worker.url, tokenFile: '.secrets/peer-stream.token' },
  });
  const task = result.completion;
  if (!task) return result;
  const completion = { ...result.fence, status: task.status, lastReportSeq: task.lastReportSeq };
  if (task.lastReportId) {
    const report = await get(nodes[0].url + '/v1/result/' + encodeURIComponent(task.lastReportId), peerToken);
    if (report.id !== task.lastReportId || !report.summary) {
      throw cli.swarmError('MISSING_REPORT', 'No matching flagship receipt for this task.');
    }
    completion.summary = stripVTControlCharacters(report.summary);
  }
  return { ...result, ok: task.status === 'done' && Boolean(completion.summary), completion };
}
