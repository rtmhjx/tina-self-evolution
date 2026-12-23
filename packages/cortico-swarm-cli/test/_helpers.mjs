import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RM_RETRY_OPTS, terminateProcessTree } from '../src/index.mjs';

const cleanupsByTest = new WeakMap();

/**
 * Register a strict LIFO cleanup stack on a node:test context so handles/PIDs close before rmSync.
 *
 * @param {import('node:test').TestContext} t
 */
export function createCleanup(t) {
  if (cleanupsByTest.has(t)) return cleanupsByTest.get(t);
  const stack = [];
  const api = {
    defer(fn) {
      stack.push(fn);
      return fn;
    },
    tempDir(prefix = 'cortico-swarm-test-') {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      stack.push(() => rmSync(dir, RM_RETRY_OPTS));
      return dir;
    },
    trackPid(pid) {
      stack.push(async () => {
        await terminateProcessTree(pid).catch(() => {});
      });
      return pid;
    },
    async run() {
      while (stack.length > 0) {
        const fn = stack.pop();
        await fn();
      }
    },
  };
  cleanupsByTest.set(t, api);
  t.after(async () => {
    await api.run();
  });
  return api;
}

/**
 * Create a disposable Git repository with an initial commit.
 *
 * @param {string} repoDir
 */
export function initTempGitRepo(repoDir) {
  const git = (args) => execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  git(['init']);
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  git(['add', 'README.md']);
  git(['-c', 'user.name=swarm', '-c', 'user.email=swarm@localhost', 'commit', '-m', 'init']);
  return repoDir;
}

/**
 * Find a contiguous block of free loopback TCP ports starting at an ephemeral port or high range.
 *
 * @param {number} [offsetsNeeded=45]
 */
export async function findFreeBasePort(offsetsNeeded = 45) {
  const isFree = (port) => new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });

  for (let attempt = 0; attempt < 30; attempt += 1) {
    const base = 18000 + Math.floor(Math.random() * 25000);
    const probes = await Promise.all([
      isFree(base),
      isFree(base + 10),
      isFree(base + 11),
      isFree(base + 21),
      isFree(base + 22),
      isFree(base + 31),
      isFree(base + 32),
      isFree(base + offsetsNeeded),
    ]);
    if (probes.every(Boolean)) return base;
  }
  throw new Error('Unable to find free base port block for test');
}
