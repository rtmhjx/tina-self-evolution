/** Own the shared memory server and the lifetime of exactly the Core processes we started. */
import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createSelfMemHttpServer } from 'cortico-self-mem/http';
import { readRuntimeState, writeRuntimeState } from 'cortico-swarm-cli';
import { HOST, RUNTIME, runWorkspace, serviceEnv, stopFile } from './config.mjs';

if (process.platform !== 'win32') process.umask(0o077);
const runId = randomUUID();
const children = [];
let mem, state, stopPath, stopping, timer, watcher;

function spawnCore(settings) {
  const child = fork(new URL('./node.mjs', import.meta.url), [], {
    cwd: settings.home, env: serviceEnv(settings.home), windowsHide: true,
    execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    const fail = (code) => reject(Object.assign(new Error(settings.id), { code }));
    child.on('error', () => fail('FORK_FAILED'));
    child.once('exit', () => {
      if (state && !stopping) void stop('core-exit');
      else fail('CORE_EXIT');
    });
    child.once('message', msg => {
      if (!msg.ready) return fail(msg.error);
      // Only the endpoint's public settings belong in the runtime snapshot.
      const { id, role, port, url, rounds, model, spec, selfEvo, strictFence, endpoint: { protocol } } = settings;
      resolve({ id, role, port, url, pid: child.pid, host: HOST, rounds, strictFence, spec: { ...spec, model }, protocol, selfEvo });
    });
    child.send(settings, error => { if (error) fail('IPC_FAILED'); });
  });
}

function stopCore(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode === 0);
  return new Promise(resolve => {
    const deadline = setTimeout(() => child.kill('SIGKILL'), 12_000);
    child.once('exit', code => { clearTimeout(deadline); resolve(code === 0); });
    if (child.connected) child.send({ stop: true }, () => {});
  });
}

function stop(reason, startupError) {
  return stopping ??= (async () => {
    clearInterval(watcher);
    clearTimeout(timer);
    const settled = await Promise.allSettled(children.map(stopCore));
    let graceful = settled.every(s => s.status === 'fulfilled' && s.value);
    // All writers have disconnected before the final WAL checkpoint.
    try { await mem?.mem.flushAllLedgers(); } catch { graceful = false; }
    try { await mem?.close(); } catch { graceful = false; }
    if (state && readRuntimeState(process.cwd())?.runId === runId) {
      writeRuntimeState(process.cwd(), {
        ...state, reason, graceful, stoppedAt: new Date().toISOString(), services: {},
      });
    }
    if (stopPath) rmSync(stopPath, { force: true });
    if (startupError && process.connected) {
      await new Promise(resolve => process.send(startupError, resolve));
    }
    if (process.connected) process.disconnect();
    process.exitCode = graceful ? 0 : 1;
  })();
}

process.on('SIGTERM', () => void stop('signal'));
process.on('SIGINT', () => void stop('signal'));
process.on('disconnect', () => { if (!state && !stopping) void stop('aborted'); });
process.once('message', async (spec) => {
  const { root, nodes, memory, memoryToken, peerToken, ttlSec } = spec;
  try {
    mem = createSelfMemHttpServer({
      dataDir: join(root, 'byok', 'self-mem'), token: memoryToken, canvasFilename: 'SELF.md',
      ledgerMode: 'wal', sharedSourcesDb: false, allowRollback: false,
    });
    await mem.listen(memory.port, HOST);
    // Fail startup, including a missing Git installation, before accepting any assignments.
    await mem.mem.ensureReady();
    if (stopping) return;
    const callbackToken = randomBytes(32).toString('hex');
    const services = { 'self-mem': { ...memory, host: HOST, pid: process.pid } };
    const homeOf = n => join(root, 'byok', 'deployments', n.id);
    const workerRoots = Object.fromEntries(nodes.slice(1).map(n => [n.id, runWorkspace(homeOf(n), runId)]));
    const launch = n => spawnCore({
      ...n, runId, peerToken, callbackToken, memoryToken, memoryUrl: memory.url, callbackUrl: nodes[0].url + '/v1/messages',
      home: homeOf(n), ...(n.role === 'flagship' ? { workerRoots } : {}),
    });
    services.flagship = await launch(nodes[0]);
    if (stopping) return;
    const workers = await Promise.all(nodes.slice(1).map(launch));
    for (const worker of workers) services[worker.id] = worker;
    if (stopping || children.some(child => !child.connected)) throw new Error('startup');
    state = {
      runtime: RUNTIME, mode: 'byok', runId, services,
      startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + ttlSec * 1000).toISOString(),
    };
    writeRuntimeState(root, state);
    stopPath = stopFile(root, runId);
    watcher = setInterval(() => { if (existsSync(stopPath)) void stop('requested'); }, 150);
    timer = setTimeout(() => void stop('expired'), ttlSec * 1000);
    process.send({ ok: true, ...state }, err => { if (err) void stop('aborted'); });
  } catch (error) {
    const code = /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'FLEET_START_FAILED';
    const service = nodes.find(n => n.id === error.message)?.id ?? 'SelfMem or Core';
    await stop('startup-failed', {
      ok: false, error: code, message: service + ' failed startup (' + code + '). Check Git, pnpm install and the configured ports.',
    });
  }
});
