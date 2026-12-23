import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  assertLoopbackUrl,
  assertValidWorkerId,
  resolveSwarmDir,
  resolveWithinSwarmDir,
  swarmError,
} from './platform.mjs';
import { createWorktree } from './worktree.mjs';

const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'blocked']);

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
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : { ok: res.ok };
  } catch {
    data = { ok: res.ok, raw: text };
  }
  return { res, data };
}

/**
 * Dispatch a task to a worker stream with 4-tuple commit fence metadata and append-only episodes.jsonl logging.
 *
 * @param {{
 *   dir?: string,
 *   worker: string,
 *   task: string,
 *   goal: string,
 *   text?: string,
 *   worktree?: boolean,
 *   repo?: string,
 *   assignmentRev?: number,
 *   expectedEpoch?: number,
 *   hop?: number,
 *   maxHops?: number,
 *   holdMs?: number,
 *   autoComplete?: boolean,
 *   wait?: boolean,
 *   timeoutSec?: number,
 *   peer?: { id: string, url: string, tokenFile: string },
 *   cwd?: string,
 * }} options
 */
export async function dispatchTask({
  dir,
  worker,
  task,
  goal,
  text,
  worktree = false,
  repo,
  assignmentRev,
  expectedEpoch,
  hop = 1,
  maxHops = 10,
  holdMs,
  autoComplete,
  wait = false,
  timeoutSec = 30,
  peer,
  cwd = process.cwd(),
}) {
  const workerId = assertValidWorkerId(worker);
  const taskId = String(task ?? '').trim();
  if (!taskId) throw swarmError('INVALID_ARGS', '--task is required');
  const goalText = String(goal ?? '').trim();
  if (!goalText) throw swarmError('INVALID_ARGS', '--goal is required');

  const swarmDir = resolveSwarmDir(dir, cwd);
  const workerEntry = peer ?? lookupWorker(swarmDir, workerId);
  const baseUrl = assertLoopbackUrl(workerEntry.url, `worker ${workerEntry.id} url`);
  const tokenPath = resolveWithinSwarmDir(swarmDir, workerEntry.tokenFile || '.secrets/peer-stream.token');
  const token = readFileSync(tokenPath, 'utf8').trim();

  let worktreeInfo = null;
  let workdir = null;
  if (worktree) {
    worktreeInfo = createWorktree({ worker: workerEntry.id, repo: repo || cwd });
    workdir = worktreeInfo.worktreePath;
  }

  const statusResp = await fetchJson(new URL('/v1/status', baseUrl), { method: 'GET', token });
  if (!statusResp.res.ok) {
    throw swarmError(
      statusResp.data?.error || 'WORKER_UNREACHABLE',
      `Failed to query worker ${workerEntry.id} status: HTTP ${statusResp.res.status}`,
    );
  }
  const currentEpoch = Number(statusResp.data.epoch ?? 0);
  const currentRev = Number(statusResp.data.globalAssignmentRev ?? statusResp.data.assignmentRev ?? 0);
  if (peer && statusResp.data.activeTask?.status === 'running') {
    throw swarmError('WORKER_BUSY', 'The previous assignment is still running. Use another worker.');
  }
  if (peer && Object.hasOwn(statusResp.data.tasks ?? {}, taskId)) {
    throw swarmError('TASK_EXISTS', 'Use a new task ID for this assignment.');
  }
  const effectiveExpectedEpoch = expectedEpoch !== undefined ? Number(expectedEpoch) : currentEpoch;
  const effectiveAssignmentRev = assignmentRev !== undefined ? Number(assignmentRev) : currentRev + 1;

  const payload = {
    taskId,
    kind: 'dispatch',
    goal: goalText,
    text: text || goalText,
    assignmentRev: effectiveAssignmentRev,
    expectedEpoch: effectiveExpectedEpoch,
    ...(peer ? { expectedAssignmentRev: effectiveAssignmentRev - 1 } : {}),
    hop: Number(hop),
    maxHops: Number(maxHops),
    ...(workdir ? { workdir } : {}),
    ...(holdMs !== undefined ? { holdMs: Number(holdMs) } : {}),
    ...(autoComplete !== undefined ? { autoComplete: Boolean(autoComplete) } : {}),
  };

  const dispatchResp = await fetchJson(new URL('/v1/tasks', baseUrl), {
    method: 'POST',
    token,
    body: payload,
  });
  if (!dispatchResp.res.ok) {
    throw swarmError(
      dispatchResp.data?.error || 'DISPATCH_FAILED',
      `Dispatch failed (${dispatchResp.res.status}): ${JSON.stringify(dispatchResp.data)}`,
    );
  }

  const dispatchedTask = dispatchResp.data.task || {};
  const fence = {
    taskId,
    assignmentRev: dispatchedTask.assignmentRev ?? effectiveAssignmentRev,
    epoch: dispatchedTask.epoch ?? currentEpoch + 1,
    hop: dispatchedTask.hop ?? Number(hop),
  };

  const episodesPath = join(swarmDir, 'episodes.jsonl');
  const dispatchEvent = {
    event: 'dispatch',
    ts: new Date().toISOString(),
    ...fence,
    maxHops: dispatchedTask.maxHops ?? Number(maxHops),
    target: workerEntry.id,
    ...(peer ? {} : { goal: goalText }),
    workdir: workdir || null,
    worktree: Boolean(worktree),
    status: dispatchedTask.status || 'running',
  };
  appendEpisode(episodesPath, dispatchEvent);

  let completion = null;
  if (wait) {
    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      const poll = await fetchJson(new URL('/v1/status', baseUrl), { method: 'GET', token });
      const t = poll.data?.tasks?.[taskId] ?? (poll.data?.activeTask?.taskId === taskId ? poll.data.activeTask : null);
      if (t && (t.epoch !== fence.epoch || t.assignmentRev !== fence.assignmentRev || t.hop !== fence.hop)) {
        throw swarmError('ASSIGNMENT_CHANGED', 'The peer has already replaced this assignment.');
      }
      const decision = peer && t?.lastReportStatus === 'need_decision';
      if (t && (TERMINAL_STATUSES.has(t.status) || decision)) {
        completion = decision ? { ...t, status: 'need_decision' } : t;
        appendEpisode(episodesPath, {
          event: 'complete',
          ts: new Date().toISOString(),
          taskId,
          assignmentRev: t.assignmentRev ?? fence.assignmentRev,
          epoch: t.epoch ?? fence.epoch,
          hop: t.hop ?? fence.hop,
          reportSeq: t.lastReportSeq ?? 0,
          target: workerEntry.id,
          status: completion.status,
          workdir: workdir || null,
        });
        break;
      }
      await sleep(peer ? 150 : 30);
    }
    if (!completion) {
      throw swarmError('WAIT_TIMEOUT', `Timed out waiting ${timeoutSec}s for task ${taskId} on ${workerEntry.id}`);
    }
  }

  return {
    ok: true,
    swarmDir,
    worker: workerEntry.id,
    fence,
    worktree: worktreeInfo,
    episodesFile: episodesPath,
    dispatch: dispatchEvent,
    ...(completion ? { completion } : {}),
  };
}
