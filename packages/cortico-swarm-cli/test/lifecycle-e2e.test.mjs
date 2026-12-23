import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isPidAlive, readRuntimeState } from '../src/index.mjs';
import { createCleanup, findFreeBasePort, initTempGitRepo } from './_helpers.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(fileURLToPath(import.meta.url), '../../bin/cortico-swarm.mjs');

async function runCliCmd(args, { expectError = false } = {}) {
  try {
    const res = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    if (!expectError) throw err;
    return { code: err.code ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

test('full mock CLI lifecycle: init -> up -> status --json -> dispatch (fenced + episodes) -> down leaves zero orphan processes', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-e2e-');
  const swarmDir = join(root, 'fleet');
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  initTempGitRepo(repoDir);

  const basePort = await findFreeBasePort();

  // Always ensure down runs even if assertions fail mid-test
  cleanup.defer(async () => {
    await runCliCmd(['down', '--dir', swarmDir, '--json'], { expectError: true });
  });

  // 1. init
  const initOut = await runCliCmd(['init', '--dir', swarmDir, '--base-port', String(basePort), '--json']);
  const initJson = JSON.parse(initOut.stdout);
  assert.equal(initJson.ok, true);
  assert.equal(initJson.totalNodes, 3);

  // 2. up --mode mock --worktree
  const upOut = await runCliCmd([
    'up',
    '--dir', swarmDir,
    '--mode', 'mock',
    '--worktree',
    '--repo', repoDir,
    '--json',
  ]);
  const upJson = JSON.parse(upOut.stdout);
  assert.equal(upJson.ok, true);
  assert.equal(upJson.mode, 'mock');

  const trackedPids = Object.values(upJson.services).map((s) => s.pid);
  assert.equal(trackedPids.length, 4); // self-mem, flagship, worker-a, worker-b
  for (const pid of trackedPids) {
    cleanup.trackPid(pid);
    assert.equal(isPidAlive(pid), true);
  }

  // 3. status --json and doctor while swarm is running (active_swarm ports must pass doctor!)
  const statusOut = await runCliCmd(['status', '--dir', swarmDir, '--json']);
  const statusJson = JSON.parse(statusOut.stdout);
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.running, true);
  assert.equal(statusJson.runningCount, 4);
  const flagshipNode = statusJson.nodes.find((n) => n.id === 'flagship');
  assert.equal(flagshipNode.live.nonBlocking, true);
  assert.equal(flagshipNode.live.runPhase.state, 'ready');

  const runningDoctor = JSON.parse((await runCliCmd(['doctor', '--dir', swarmDir, '--json'])).stdout);
  assert.equal(runningDoctor.ok, true);
  assert.ok(runningDoctor.checks.ports.probes.every((p) => p.state === 'active_swarm' && p.ok));

  // Verify stale epoch fencing rejects mismatched --expected-epoch
  const staleRes = await runCliCmd([
    'dispatch',
    '--dir', swarmDir,
    '--worker', 'worker-a',
    '--task', 'task-stale-epoch',
    '--goal', 'Should be fenced',
    '--expected-epoch', '999',
    '--json',
  ], { expectError: true });
  assert.notEqual(staleRes.code, 0);
  const staleErr = JSON.parse(staleRes.stderr);
  assert.equal(staleErr.error, 'STALE_EPOCH');

  // 4. Concurrent dispatch with --worktree & --wait -> verify 4-tuple fence + episodes.jsonl
  const [dispA, dispB] = await Promise.all([
    runCliCmd([
      'dispatch',
      '--dir', swarmDir,
      '--worker', 'worker-a',
      '--task', 'task-alpha-1',
      '--goal', 'Implement feature A',
      '--worktree',
      '--repo', repoDir,
      '--hold-ms', '60',
      '--wait',
      '--json',
    ]),
    runCliCmd([
      'dispatch',
      '--dir', swarmDir,
      '--worker', 'worker-b',
      '--task', 'task-beta-1',
      '--goal', 'Implement feature B',
      '--worktree',
      '--repo', repoDir,
      '--hold-ms', '60',
      '--wait',
      '--json',
    ]),
  ]);

  const jsonA = JSON.parse(dispA.stdout);
  const jsonB = JSON.parse(dispB.stdout);
  assert.equal(jsonA.fence.taskId, 'task-alpha-1');
  assert.equal(jsonA.fence.assignmentRev, 1);
  assert.equal(jsonA.fence.epoch, 1);
  assert.equal(jsonA.fence.hop, 1);
  assert.equal(jsonA.completion.status, 'done');
  assert.equal(jsonB.completion.status, 'done');

  const episodesRaw = readFileSync(join(swarmDir, 'episodes.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(episodesRaw.length, 4); // 2 dispatch + 2 complete
  assert.ok(episodesRaw.some((e) => e.event === 'dispatch' && e.taskId === 'task-alpha-1' && e.assignmentRev === 1));
  assert.ok(episodesRaw.some((e) => e.event === 'complete' && e.taskId === 'task-beta-1' && e.status === 'done'));

  // Flagship received peer_report callbacks from both workers
  const afterStatus = JSON.parse((await runCliCmd(['status', '--dir', swarmDir, '--json'])).stdout);
  const afterFlagship = afterStatus.nodes.find((n) => n.id === 'flagship');
  assert.ok(afterFlagship.live.receivedCallbacksCount >= 2);

  // 5. down -> confirm zero leftover PIDs
  const downOut = await runCliCmd(['down', '--dir', swarmDir, '--json']);
  const downJson = JSON.parse(downOut.stdout);
  assert.equal(downJson.ok, true);
  assert.equal(downJson.stopped.length, 4);

  for (const pid of trackedPids) {
    assert.equal(isPidAlive(pid), false, `PID ${pid} must not remain alive after down`);
  }

  const finalState = readRuntimeState(swarmDir);
  assert.deepEqual(finalState.services, {});
});

test('CLI supports --help and --version flags cleanly', async () => {
  const helpRes = await runCliCmd(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /Usage: cortico-swarm <command>/);

  const verRes = await runCliCmd(['--version', '--json']);
  assert.equal(verRes.code, 0);
  const pkgJson = JSON.parse(readFileSync(resolve(fileURLToPath(import.meta.url), '../../package.json'), 'utf8'));
  assert.deepEqual(JSON.parse(verRes.stdout), { name: pkgJson.name, version: pkgJson.version });
});

test('up --mode byok writes launch-plan.json and reports missing prerequisites cleanly without orphan processes', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-byok-');
  const swarmDir = join(root, 'fleet');
  const basePort = await findFreeBasePort();

  await runCliCmd(['init', '--dir', swarmDir, '--base-port', String(basePort), '--json']);

  const res = await runCliCmd(['up', '--dir', swarmDir, '--mode', 'byok', '--json'], { expectError: true });
  assert.notEqual(res.code, 0);
  const errPayload = JSON.parse(res.stderr);
  assert.equal(errPayload.ok, false);
  assert.equal(errPayload.error, 'BYOK_PREREQUISITES_MISSING');
  assert.equal(existsSync(join(swarmDir, 'byok', 'launch-plan.json')), true);
});
