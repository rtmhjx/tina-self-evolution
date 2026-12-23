import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  buildKillCommand,
  isPidAlive,
  terminateProcessTree,
} from '../src/index.mjs';
import { createCleanup } from './_helpers.mjs';

test('buildKillCommand constructs Windows taskkill /T /F and POSIX process-group kill specs', () => {
  const winSpec = buildKillCommand(4321, { platform: 'win32' });
  assert.equal(winSpec.kind, 'taskkill');
  assert.equal(winSpec.command, 'taskkill');
  assert.deepEqual(winSpec.args, ['/PID', '4321', '/T', '/F']);
  assert.equal(winSpec.options.windowsHide, true);

  const linuxSpec = buildKillCommand(4321, { platform: 'linux', signal: 'SIGTERM' });
  assert.equal(linuxSpec.kind, 'pgkill');
  assert.equal(linuxSpec.pgid, -4321);
  assert.equal(linuxSpec.signal, 'SIGTERM');

  const darwinSpec = buildKillCommand(9876, { platform: 'darwin', signal: 'SIGTERM' });
  assert.equal(darwinSpec.kind, 'pgkill');
  assert.equal(darwinSpec.pgid, -9876);

  assert.throws(() => buildKillCommand(0), /positive integer PID/);
  assert.throws(() => buildKillCommand(-10), /positive integer PID/);
});

test('terminateProcessTree exercises Windows taskkill + fallback and POSIX SIGTERM->SIGKILL escalation', async () => {
  // 1. Windows taskkill happy path
  const calls = [];
  let winAlive = true;
  const winOk = await terminateProcessTree(5555, {
    platform: 'win32',
    execFileFn: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      winAlive = false;
    },
    isAliveFn: () => winAlive,
  });
  assert.equal(winOk.killed, true);
  assert.equal(winOk.method, 'taskkill');
  assert.equal(calls[0].cmd, 'taskkill');
  assert.deepEqual(calls[0].args, ['/PID', '5555', '/T', '/F']);
  assert.equal(calls[0].opts.windowsHide, true);

  // 2. Windows fallback when taskkill is unavailable
  let fallbackAlive = true;
  const fallbackKills = [];
  const winFallback = await terminateProcessTree(6666, {
    platform: 'win32',
    execFileFn: async () => {
      throw new Error('taskkill missing');
    },
    killFn: (pid, sig) => {
      fallbackKills.push({ pid, sig });
      fallbackAlive = false;
    },
    isAliveFn: () => fallbackAlive,
  });
  assert.equal(winFallback.killed, true);
  assert.equal(winFallback.method, 'taskkill_fallback_kill');
  assert.deepEqual(fallbackKills, [{ pid: 6666, sig: 'SIGKILL' }]);

  // 3. POSIX SIGTERM -> SIGKILL escalation
  const posixSignals = [];
  let posixAlive = true;
  const posixRes = await terminateProcessTree(7777, {
    platform: 'linux',
    timeoutMs: 60,
    pollIntervalMs: 15,
    killFn: (pid, sig) => {
      posixSignals.push({ pid, sig });
      if (sig === 'SIGKILL') posixAlive = false;
    },
    isAliveFn: () => posixAlive,
  });
  assert.equal(posixRes.killed, true);
  assert.equal(posixRes.escalated, true);
  assert.deepEqual(posixSignals, [
    { pid: -7777, sig: 'SIGTERM' },
    { pid: -7777, sig: 'SIGKILL' },
  ]);
});

test('terminateProcessTree kills real spawned parent and descendant process without orphans', async (t) => {
  const cleanup = createCleanup(t);
  const dir = cleanup.tempDir('swarm-proctree-');
  const childPidFile = join(dir, 'grandchild.pid');

  const script = [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    `const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });`,
    `writeFileSync(${JSON.stringify(childPidFile)}, String(grand.pid), 'utf8');`,
    'setInterval(() => {}, 10000);',
  ].join('\n');

  const parent = spawn(process.execPath, ['-e', script], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
    windowsHide: true,
  });
  cleanup.trackPid(parent.pid);
  parent.unref();

  let grandPid = null;
  for (let i = 0; i < 40; i += 1) {
    try {
      const raw = readFileSync(childPidFile, 'utf8').trim();
      if (raw) {
        grandPid = Number(raw);
        cleanup.trackPid(grandPid);
        break;
      }
    } catch {
      // Wait for child to write grandchild PID.
    }
    await sleep(25);
  }

  assert.ok(Number.isSafeInteger(grandPid) && grandPid > 0, 'grandchild PID should be recorded');
  assert.equal(isPidAlive(parent.pid), true);
  assert.equal(isPidAlive(grandPid), true);

  const res = await terminateProcessTree(parent.pid);
  assert.equal(res.killed, true);
  await sleep(80);
  assert.equal(isPidAlive(parent.pid), false);
  assert.equal(isPidAlive(grandPid), false);
});
