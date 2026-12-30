import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  atomicWriteJson,
  buildKillCommand,
  isPidAlive,
  isWindows,
  swarmError,
} from './platform.mjs';

const execFileAsync = promisify(execFile);

export function runtimeStatePath(swarmDir) {
  return join(swarmDir, '.runtime', 'state.json');
}

export function readRuntimeState(swarmDir) {
  const path = runtimeStatePath(swarmDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeRuntimeState(swarmDir, state) {
  atomicWriteJson(runtimeStatePath(swarmDir), state);
}

/**
 * Spawn a detached managed node process redirecting stdout/stderr into logFile.
 *
 * @param {{
 *   id: string,
 *   role: string,
 *   command?: string,
 *   args: string[],
 *   cwd: string,
 *   env?: NodeJS.ProcessEnv,
 *   logFile: string,
 *   spawnFn?: typeof spawn,
 * }} options
 */
export function spawnManagedService({
  id,
  role,
  command = process.execPath,
  args,
  cwd,
  env = process.env,
  logFile,
  spawnFn = spawn,
}) {
  mkdirSync(dirname(logFile), { recursive: true });
  const logFd = openSync(logFile, 'a');
  let child;
  try {
    child = spawnFn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } finally {
    closeSync(logFd);
  }
  if (!child || !Number.isSafeInteger(child.pid) || child.pid <= 0) {
    throw swarmError('SPAWN_FAILED', `Failed to start service ${id} (${role})`);
  }
  child.unref?.();
  return {
    id,
    role,
    pid: child.pid,
    pgid: !isWindows() ? child.pid : null,
    logFile,
  };
}

/**
 * Poll a loopback HTTP readiness endpoint until HTTP 200 or timeout/early-exit.
 *
 * @param {string} url
 * @param {{
 *   headers?: Record<string, string>,
 *   timeoutMs?: number,
 *   intervalMs?: number,
 *   pid?: number,
 *   logFile?: string,
 *   fetchFn?: typeof fetch,
 * }} [options]
 */
export async function waitForHttpEndpoint(
  url,
  {
    headers = {},
    timeoutMs = 8000,
    intervalMs = 50,
    pid,
    logFile,
    fetchFn = fetch,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not ready';

  while (Date.now() < deadline) {
    if (pid !== undefined && !isPidAlive(pid)) {
      const logTail = logFile && existsSync(logFile)
        ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/).slice(-10).join('\n')
        : '';
      throw swarmError(
        'SERVICE_EXITED_EARLY',
        `Process ${pid} exited before ${url} became ready${logTail ? `:\n${logTail}` : ''}`,
      );
    }
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(Math.min(1000, Math.max(100, deadline - Date.now()))),
      });
      if (res.ok) return true;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    await sleep(intervalMs);
  }

  throw swarmError('READINESS_TIMEOUT', `Timed out waiting for ${url}: ${lastError}`);
}

/**
 * Cross-platform process-tree termination:
 * - Windows: `taskkill /PID <pid> /T /F` (with killFn fallback)
 * - POSIX: process group `-pid` SIGTERM -> poll -> SIGKILL escalation
 *
 * @param {number} pid
 * @param {{
 *   platform?: string,
 *   timeoutMs?: number,
 *   pollIntervalMs?: number,
 *   execFileFn?: (cmd: string, args: string[], opts: object) => Promise<any>,
 *   killFn?: (pid: number, signal?: string | number) => void,
 *   isAliveFn?: (pid: number) => boolean,
 * }} [options]
 */
export async function terminateProcessTree(
  pid,
  {
    platform = process.platform,
    timeoutMs = 3000,
    pollIntervalMs = 40,
    execFileFn = execFileAsync,
    killFn = (targetPid, sig) => process.kill(targetPid, sig),
    isAliveFn = isPidAlive,
  } = {},
) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { pid, killed: false, alreadyDead: true, method: 'invalid_pid' };
  }
  if (!isAliveFn(pid)) {
    return { pid, killed: false, alreadyDead: true, method: 'already_exited' };
  }

  const spec = buildKillCommand(pid, { platform, signal: 'SIGTERM' });

  if (spec.kind === 'taskkill') {
    let method = 'taskkill';
    try {
      await execFileFn(spec.command, spec.args, spec.options);
    } catch {
      method = 'taskkill_fallback_kill';
      try {
        killFn(pid, 'SIGKILL');
      } catch {
        // Ignore if process vanished concurrently.
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (isAliveFn(pid) && Date.now() < deadline) {
      await sleep(pollIntervalMs);
    }
    return { pid, killed: !isAliveFn(pid), alreadyDead: false, method, command: spec };
  }

  const sendPosixSignal = (sig) => {
    try {
      killFn(-pid, sig);
      return 'pgkill';
    } catch (err) {
      if (err?.code === 'ESRCH' || err?.code === 'EPERM') {
        try {
          killFn(pid, sig);
          return 'pid_kill';
        } catch {
          return 'already_dead';
        }
      }
      throw err;
    }
  };

  let method = sendPosixSignal('SIGTERM');
  const deadline = Date.now() + timeoutMs;
  while (isAliveFn(pid) && Date.now() < deadline) {
    await sleep(pollIntervalMs);
  }

  let escalated = false;
  if (isAliveFn(pid)) {
    escalated = true;
    method = sendPosixSignal('SIGKILL');
    const killDeadline = Date.now() + 1000;
    while (isAliveFn(pid) && Date.now() < killDeadline) {
      await sleep(pollIntervalMs);
    }
  }

  return {
    pid,
    killed: !isAliveFn(pid),
    alreadyDead: false,
    method,
    escalated,
  };
}
