import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  assertLoopbackUrl,
  assertValidWorkerId,
  checkPrivateFileMode,
  resolveSwarmDir,
  resolveWithinSwarmDir,
  swarmError,
} from './platform.mjs';
import { createWorktree } from './worktree.mjs';

const ACTIONS = new Set(['dispatch', 'steer', 'revise', 'cancel']);
const REPORT_OUTCOMES = new Set(['done', 'failed', 'blocked']);

function lookupWorker(swarmDir, workerId) {
  const workersPath = join(swarmDir, 'workers.json');
  if (!existsSync(workersPath)) {
    throw swarmError('WORKERS_FILE_MISSING', `Missing ${workersPath}. Run "cortico-swarm init" first.`);
  }
  const parsed = JSON.parse(readFileSync(workersPath, 'utf8'));
  const target = workerId.toLowerCase();
  for (const entry of Object.values(parsed.workers || {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (String(entry.id || '').toLowerCase() === target) return entry;
    if (Array.isArray(entry.aliases) && entry.aliases.some((a) => String(a).toLowerCase() === target)) {
      return entry;
    }
  }
  throw swarmError('WORKER_NOT_FOUND', `Worker "${workerId}" not found in ${workersPath}`);
}

function appendEpisode(episodesPath, event) {
  mkdirSync(dirname(episodesPath), { recursive: true });
  appendFileSync(episodesPath, `${JSON.stringify(event)}\n`, 'utf8');
}

async function fetchJson(url, { method = 'GET', token, body, timeoutMs = 10000 }) {
  const res = await fetch(url, {
    method,
    redirect: 'error',
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.ok !== true) {
    // Never echo a peer body or retry a rejected command using fresher
    // counters. The caller decides what to do with a changed assignment.
    const code = typeof data?.error === 'string' && /^[A-Z0-9_]+$/.test(data.error)
      ? data.error : 'INVALID_PEER_RESPONSE';
    throw swarmError(code, `Peer ${method} ${url.pathname} failed (HTTP ${res.status}, ${code}).`, { httpStatus: res.status });
  }
  return data;
}

function taskAt(status, taskId) {
  if (Object.hasOwn(status.tasks ?? {}, taskId)) return status.tasks[taskId];
  return status.activeTask?.taskId === taskId ? status.activeTask : null;
}

/**
 * Distinguish the worker's latest acknowledged report from a pending send,
 * an earlier report on this task, and a coordinator's cancel confirmation.
 * The caller checks the task's assignment fence separately.
 */
export function readTaskReport(task, afterReportSeq = 0) {
  if (!task) return null;
  if (task.status === 'cancelled') return { ...task, acknowledgement: 'cancel' };
  if (!Number.isSafeInteger(task.lastReportSeq) || task.lastReportSeq <= afterReportSeq) return null;
  if (REPORT_OUTCOMES.has(task.status)) {
    return !task.lastReportStatus || task.lastReportStatus === task.status ? task : null;
  }
  if (task.status !== 'running') return null;
  if (task.awaitingDecision === true || task.lastReportStatus === 'need_decision') {
    return { ...task, status: 'need_decision', awaitingDecision: true };
  }
  if (task.awaitingAsync === true && (!task.lastReportStatus || task.lastReportStatus === 'progress')) {
    return { ...task, status: 'progress' };
  }
  return null;
}

function checkExpected(value, current, code) {
  if (!Number.isSafeInteger(current) || current < 0) {
    throw swarmError('INVALID_PEER_RESPONSE', 'The peer did not return valid assignment counters.');
  }
  if (value !== undefined && value !== current) {
    throw swarmError(code, 'The worker changed since the supplied snapshot. Inspect its current state.', { httpStatus: 409 });
  }
}

/** Build every continuation from exactly one worker snapshot. */
function commandFor(snapshot, taskId, kind, goal, opts) {
  const current = taskAt(snapshot, taskId);
  const active = snapshot.activeTask;
  const expectedAssignmentRev = snapshot.globalAssignmentRev ?? snapshot.assignmentRev;
  const expectedEpoch = snapshot.epoch;
  const expectedReportSeq = current?.lastReportSeq ?? 0;
  checkExpected(opts.expectedEpoch, expectedEpoch, 'STALE_EPOCH');
  checkExpected(opts.expectedAssignmentRev, expectedAssignmentRev, 'STALE_ASSIGNMENT_REV');
  checkExpected(opts.expectedReportSeq, expectedReportSeq, 'STALE_REPORT_SEQ');

  const base = { taskId, text: opts.text || goal, expectedEpoch, expectedAssignmentRev };
  const { hop, maxHops, holdMs, autoComplete } = opts;
  const settings = {
    ...(hop !== undefined ? { hop } : {}),
    ...(maxHops !== undefined ? { maxHops } : {}),
    ...(holdMs !== undefined ? { holdMs } : {}),
    ...(autoComplete !== undefined ? { autoComplete } : {}),
  };
  if (kind === 'dispatch') {
    if (current) throw swarmError('TASK_EXISTS', 'This worker already knows that task ID.');
    if (active?.status === 'running') throw swarmError('WORKER_BUSY', 'The worker has another running assignment.');
    checkExpected(opts.assignmentRev, expectedAssignmentRev + 1, 'STALE_ASSIGNMENT_REV');
    return { ...base, ...settings, kind, goal, assignmentRev: expectedAssignmentRev + 1 };
  }

  if (!current || current.taskId !== taskId) throw swarmError('TASK_NOT_FOUND', 'No such task on this worker.');
  if (kind === 'revise') {
    if (current.status !== 'done') throw swarmError('TASK_NOT_DONE', 'Only a completed task can be revised.');
    if (active) throw swarmError('WORKER_BUSY', 'The worker has another running assignment.');
  } else if (kind === 'steer' && (active?.taskId !== taskId || current.status !== 'running')) {
    throw swarmError('TASK_NOT_RUNNING', 'This task is no longer the active assignment.');
  }
  // The text answers a question or describes a correction. Sending it as
  // "goal" would replace the original objective in the worker's history.
  if (kind === 'cancel') return { ...base, expectedReportSeq };
  return { ...base, ...settings, kind, expectedReportSeq };
}

function acceptedFence(task, taskId, command, kind) {
  if (task?.taskId !== taskId || !Number.isSafeInteger(task.hop) || task.hop < 1 ||
      !Number.isSafeInteger(task.epoch) || task.epoch < command.expectedEpoch ||
      !Number.isSafeInteger(task.assignmentRev) || task.assignmentRev < command.expectedAssignmentRev ||
      (kind !== 'cancel' && task.assignmentRev === command.expectedAssignmentRev) ||
      (task.lastKind !== undefined && task.lastKind !== kind) ||
      (kind === 'cancel' ? task.status !== 'cancelled' : task.status === 'cancelled')) {
    throw swarmError('INVALID_PEER_RESPONSE', 'The worker did not acknowledge this task with a valid assignment.');
  }
  return { taskId, assignmentRev: task.assignmentRev, epoch: task.epoch, hop: task.hop };
}

async function waitForReport({ url, token, fence, afterReportSeq, timeoutSec, pollMs }) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const timeoutMs = Math.min(10000, Math.max(1, Math.ceil(deadline - Date.now())));
    let status;
    try {
      status = await fetchJson(url, { token, timeoutMs });
    } catch (err) {
      if (err.name === 'TimeoutError' && Date.now() >= deadline) break;
      throw err;
    }
    const task = taskAt(status, fence.taskId);
    if (!task || Object.keys(fence).some((key) => task[key] !== fence[key])) {
      throw swarmError('ASSIGNMENT_CHANGED', 'This assignment has been replaced or is no longer visible.');
    }
    const report = readTaskReport(task, afterReportSeq);
    if (report) return report;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  throw swarmError('WAIT_TIMEOUT', `No matching report within ${timeoutSec}s. Read status before sending another command.`);
}

/**
 * Start, steer, return or cancel one assignment. A successful POST confirms
 * command delivery. A matching report is still independent of acceptance.
 *
 * @param {{
 *   dir?: string, worker: string, task: string, goal?: string, text?: string,
 *   kind?: 'dispatch' | 'steer' | 'revise' | 'cancel',
 *   worktree?: boolean, repo?: string, assignmentRev?: number,
 *   expectedEpoch?: number, expectedAssignmentRev?: number, expectedReportSeq?: number,
 *   hop?: number, maxHops?: number, holdMs?: number, autoComplete?: boolean,
 *   wait?: boolean, timeoutSec?: number,
 *   peer?: { id: string, url: string, tokenFile: string }, cwd?: string,
 * }} options
 */
export async function dispatchTask(options) {
  const { dir, worker, task, kind = 'dispatch', worktree = false, repo, peer,
    wait = false, timeoutSec = 30, cwd = process.cwd() } = options;
  const workerId = assertValidWorkerId(worker);
  const taskId = String(task ?? '').trim();
  const goal = String(options.goal ?? options.text ?? '').trim();
  if (!ACTIONS.has(kind)) throw swarmError('INVALID_ARGS', 'Unknown --kind. Use dispatch, steer, revise or cancel.');
  if (!taskId) throw swarmError('INVALID_ARGS', '--task is required');
  if (!goal && kind !== 'cancel') throw swarmError('INVALID_ARGS', '--goal is required');
  if (kind !== 'dispatch' && (worktree || options.assignmentRev !== undefined)) {
    throw swarmError('INVALID_ARGS', 'Only new assignments create worktrees or set --assignment-rev.');
  }
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw swarmError('INVALID_ARGS', '--timeout-sec must be positive.');
  if (options.hop !== undefined && (!Number.isSafeInteger(options.hop) || options.hop < 1)) {
    throw swarmError('INVALID_ARGS', '--hop must be a positive integer.');
  }
  if (options.maxHops !== undefined && (!Number.isSafeInteger(options.maxHops) || options.maxHops < 0)) {
    throw swarmError('INVALID_ARGS', '--max-hops must be a nonnegative integer (0 = unset).');
  }

  const swarmDir = resolveSwarmDir(dir, cwd);
  const entry = peer ?? lookupWorker(swarmDir, workerId);
  const target = assertValidWorkerId(entry.id);
  const baseUrl = assertLoopbackUrl(entry.url, `worker ${target} url`);
  const tokenPath = resolveWithinSwarmDir(swarmDir, entry.tokenFile || '.secrets/peer-stream.token');
  if (!checkPrivateFileMode(tokenPath).ok) throw swarmError('INSECURE_OR_MISSING_TOKEN', 'Expected a private peer token file.');
  const token = readFileSync(tokenPath, 'utf8').trim();
  if (!token) throw swarmError('INSECURE_OR_MISSING_TOKEN', 'Empty peer token file.');

  const statusUrl = new URL('/v1/status', baseUrl);
  const snapshot = await fetchJson(statusUrl, { token });
  if (snapshot.id && snapshot.id !== target) throw swarmError('WRONG_WORKER', 'Unexpected worker identity.');
  const command = commandFor(snapshot, taskId, kind, goal, options);
  const afterReportSeq = command.expectedReportSeq ?? 0;
  const worktreeInfo = worktree ? createWorktree({ worker: target, repo: repo || cwd }) : null;
  if (worktreeInfo) command.workdir = worktreeInfo.worktreePath;
  const actionUrl = new URL(kind === 'cancel' ? '/v1/cancel' : '/v1/tasks', baseUrl);
  const { task: accepted } = await fetchJson(actionUrl, { method: 'POST', token, body: command });
  const fence = acceptedFence(accepted, taskId, command, kind);
  const workdir = accepted.workdir ?? command.workdir ?? null;
  const episodesPath = join(swarmDir, 'episodes.jsonl');
  const dispatch = {
    event: kind, kind, ts: new Date().toISOString(), ...fence, afterReportSeq,
    attempt: accepted.attempt ?? 1,
    maxHops: accepted.maxHops ?? command.maxHops ?? 0,
    target,
    ...(!peer && kind === 'dispatch' ? { goal } : {}),
    workdir, worktree: Boolean(worktreeInfo), status: accepted.status,
  };
  appendEpisode(episodesPath, dispatch);

  let completion = null;
  if (kind === 'cancel') {
    // Cancellation advances the assignment, not the report sequence. A
    // retained lastReportId identifies a previous report, not the cancel.
    completion = readTaskReport(accepted, afterReportSeq);
  } else if (wait) {
    completion = await waitForReport({ url: statusUrl, token, fence, afterReportSeq, timeoutSec, pollMs: peer ? 150 : 30 });
    appendEpisode(episodesPath, {
      event: REPORT_OUTCOMES.has(completion.status) ? 'complete' : 'waiting',
      kind, ts: new Date().toISOString(), ...fence, attempt: dispatch.attempt,
      reportSeq: completion.lastReportSeq, target, status: completion.status,
      ...(completion.awaitingAsync ? { awaitingAsync: true } : {}),
      workdir,
    });
  }

  return {
    ok: !['blocked', 'failed'].includes(completion?.status),
    swarmDir, worker: target, fence, worktree: worktreeInfo, episodesFile: episodesPath,
    dispatch, ...(completion ? { completion } : {}),
  };
}
