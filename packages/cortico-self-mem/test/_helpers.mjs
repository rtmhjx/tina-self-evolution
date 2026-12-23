import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RM_RETRY_OPTS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100,
});

const CLEANUPS = new WeakMap();

/** Remove a directory tree with retry tolerance for transient Windows file locks. */
export function rmDirSafe(dirPath) {
  if (!dirPath) return;
  rmSync(dirPath, RM_RETRY_OPTS);
}

/**
 * Create (or reuse) a strict LIFO cleanup stack attached to a `node:test` context.
 * Because `t.after()` executes in FIFO order, sharing one LIFO stack per test guarantees
 * handles, servers, timers, and child processes close before temp directories are deleted.
 */
export function createCleanup(t = null) {
  if (t && CLEANUPS.has(t)) return CLEANUPS.get(t);

  const stack = [];
  const cleanup = {
    defer(fn) {
      if (typeof fn === 'function') stack.push(fn);
      return fn;
    },
    tempDir(prefix = 'selfmem-test-') {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      stack.push(() => rmDirSafe(dir));
      return dir;
    },
    async run() {
      const errors = [];
      while (stack.length > 0) {
        const fn = stack.pop();
        try {
          await fn();
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Test cleanup failed');
    },
  };

  if (t && typeof t.after === 'function') {
    CLEANUPS.set(t, cleanup);
    t.after(() => cleanup.run());
  }
  return cleanup;
}

/** Create a temporary directory registered on the test's LIFO cleanup stack. */
export function makeTempDir(t, prefix = 'selfmem-test-') {
  return t ? createCleanup(t).tempDir(prefix) : mkdtempSync(join(tmpdir(), prefix));
}

/** Terminate a spawned child process, await its exit, and destroy stdio streams. */
export async function stopChildProcess(child, { signal = 'SIGTERM', timeoutMs = 5000 } = {}) {
  if (!child) return;
  const destroyStreams = () => {
    try { child.stdin?.destroy(); } catch {}
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
  };
  if (child.exitCode !== null || child.signalCode !== null) {
    destroyStreams();
    return;
  }

  const settled = new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  try {
    child.kill(signal);
  } catch {
    destroyStreams();
    return;
  }

  let timer;
  await Promise.race([
    settled,
    new Promise((resolve) => {
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
        resolve();
      }, timeoutMs);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);

  if (child.exitCode === null && child.signalCode === null) {
    let killTimer;
    await Promise.race([
      settled,
      new Promise((resolve) => {
        killTimer = setTimeout(resolve, 1000);
        killTimer.unref?.();
      }),
    ]);
    clearTimeout(killTimer);
  }
  destroyStreams();
}
