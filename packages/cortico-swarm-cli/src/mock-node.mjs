import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { assertLoopbackHost, assertLoopbackUrl } from './platform.mjs';
import { resolveRounds } from './schema.mjs';

function parseCliFlags(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    const val = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[++i];
    opts[key] = val;
  }
  return opts;
}

function timingSafeBearerEqual(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (typeof authHeader !== 'string') return false;
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeader);
  if (!m) return false;
  const a = createHash('sha256').update(m[1], 'utf8').digest();
  const b = createHash('sha256').update(expectedToken, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Payload too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

const FINAL_REPORTS = new Set(['done', 'failed', 'blocked']);

function rejectAction(code, status = 409) {
  throw Object.assign(new Error(code), { code, status });
}

function setActive(state, task) {
  state.activeTaskId = task?.taskId ?? null;
  state.activeTask = task;
  state.runPhase = task
    ? { state: 'running', round: 1, enteredAt: new Date().toISOString() }
    : { state: 'idle', round: 0 };
}

/** Simulate the Peer assignment counters, never a model's work or its acceptance. */
function assign(state, kind, body) {
  const taskId = String(body.taskId ?? (kind === 'cancel' ? state.activeTaskId : '') ?? '').trim();
  if (!taskId) rejectAction('INVALID_TASK_ID', 400);
  if (!['dispatch', 'steer', 'revise', 'cancel'].includes(kind)) rejectAction('INVALID_KIND', 400);
  const prior = state.tasks[taskId];
  const revise = kind === 'revise';
  const { expectedEpoch, expectedAssignmentRev, expectedReportSeq } = body;
  if (revise && [expectedEpoch, expectedAssignmentRev, expectedReportSeq].includes(undefined)) {
    rejectAction('REVISION_FENCE_REQUIRED', 400);
  }
  if (expectedEpoch !== undefined && expectedEpoch !== state.epoch) rejectAction('STALE_EPOCH');
  if (expectedAssignmentRev !== undefined && expectedAssignmentRev !== state.assignmentRev) rejectAction('STALE_ASSIGNMENT_REV');
  if (expectedReportSeq !== undefined && expectedReportSeq !== (prior?.lastReportSeq ?? 0)) rejectAction('STALE_REPORT_SEQ');
  if (kind !== 'dispatch' && !prior) rejectAction('TASK_NOT_FOUND', 404);

  if (kind === 'cancel') {
    if (prior.status === 'cancelled') return { task: prior, alreadyTerminal: true, trigger: null };
    if (prior.epoch !== state.epoch || prior !== state.activeTask) rejectAction('TASK_NOT_RUNNING');
    const task = {
      ...prior, status: 'cancelled', assignmentRev: ++state.assignmentRev,
      awaitingDecision: false, awaitingAsync: false, lastKind: kind, text: body.text,
    };
    state.tasks[taskId] = task;
    setActive(state, null);
    return { task, trigger: 'interrupt' };
  }

  if (kind === 'dispatch' && prior) rejectAction('TASK_EXISTS');
  if (kind === 'steer' && prior !== state.activeTask) rejectAction('TASK_NOT_RUNNING');
  if (revise && prior.status !== 'done') rejectAction('TASK_NOT_DONE');
  if (kind !== 'steer' && state.activeTask) rejectAction('WORKER_BUSY');
  if (body.maxHops !== undefined && (!Number.isSafeInteger(body.maxHops) || body.maxHops < 0)) {
    rejectAction('INVALID_MAX_HOPS', 400);
  }
  const hop = body.hop ?? (prior?.hop ?? 0) + 1;
  const maxHops = body.maxHops ?? prior?.maxHops ?? 0;
  if (!Number.isSafeInteger(hop) || hop <= (prior?.hop ?? 0)) rejectAction('NON_MONOTONIC_HOP');
  if (prior?.maxHops > 0 && (maxHops === 0 || maxHops > prior.maxHops)) rejectAction('MAX_HOPS_CANNOT_INCREASE', 400);
  if (maxHops > 0 && hop > maxHops) {
    // A failed revision leaves the old completion available for inspection.
    if (kind === 'steer') {
      prior.status = 'blocked';
      prior.blockedReason = 'HOP_LIMIT_EXCEEDED';
      prior.assignmentRev = ++state.assignmentRev;
      prior.awaitingDecision = prior.awaitingAsync = false;
      setActive(state, null);
    }
    rejectAction('HOP_LIMIT_EXCEEDED');
  }

  const previousAttempts = prior?.previousAttempts ?? [];
  if (revise) {
    const { attempt, assignmentRev, epoch, hop, lastReportSeq, lastReportId } = prior;
    previousAttempts.push({ attempt, assignmentRev, epoch, hop, lastReportSeq, lastReportId, status: prior.status });
  }
  const task = {
    taskId, status: 'running', lastKind: kind, hop, maxHops,
    goal: prior?.goal ?? body.goal ?? '',
    text: body.text || body.goal || '',
    workdir: prior?.workdir ?? body.workdir ?? state.worktreePath ?? null,
    assignmentRev: ++state.assignmentRev,
    epoch: kind === 'steer' ? state.epoch : ++state.epoch,
    attempt: (prior?.attempt ?? 1) + Number(revise),
    previousAttempts,
    lastReportSeq: prior?.lastReportSeq ?? 0,
    lastReportStatus: null, lastReportId: null,
    awaitingDecision: false, awaitingAsync: false,
    startedAt: new Date().toISOString(),
  };
  state.tasks[taskId] = task;
  setActive(state, task);
  state.unreadSteerCount = kind === 'dispatch' ? 0 : state.unreadSteerCount + 1;
  return { task, trigger: kind === 'dispatch' ? 'flush' : 'interrupt' };
}

function report(state, body) {
  const { taskId, assignmentRev, epoch, hop, reportSeq, status = 'progress' } = body;
  const task = state.tasks[taskId];
  if (!task) rejectAction('TASK_NOT_FOUND', 404);
  if (task !== state.activeTask || assignmentRev !== task.assignmentRev || epoch !== task.epoch ||
      hop !== task.hop || !Number.isSafeInteger(reportSeq) || reportSeq <= task.lastReportSeq) {
    rejectAction('STALE_COMMIT_FENCE');
  }
  if (!FINAL_REPORTS.has(status) && !['progress', 'need_decision'].includes(status)) rejectAction('INVALID_STATUS', 400);
  task.lastReportSeq = reportSeq;
  task.lastReportStatus = status;
  task.lastReportId = `mock:${state.id}:${taskId}:${assignmentRev}:${reportSeq}`;
  task.awaitingDecision = status === 'need_decision';
  task.awaitingAsync = status === 'progress' && body.awaitingAsync === true;
  if (FINAL_REPORTS.has(status)) {
    task.status = status;
    task.completedAt = new Date().toISOString();
    setActive(state, null);
  }
  return {
    type: 'peer_report', workerId: state.id, taskId, status, assignmentRev, epoch, hop, reportSeq,
    workdir: task.workdir, summary: body.summary || '', awaitingAsync: task.awaitingAsync,
  };
}

async function postCallback(callbackUrl, callbackToken, payload) {
  if (!callbackUrl) return;
  assertLoopbackUrl(callbackUrl, 'callbackUrl');
  await fetch(callbackUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(callbackToken ? { authorization: `Bearer ${callbackToken}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
}

async function main() {
  const opts = parseCliFlags(process.argv.slice(2));
  const role = String(opts.role || 'worker').trim();
  const id = String(opts.id || role).trim();
  const host = assertLoopbackHost(opts.host || '127.0.0.1', 'mock node host');
  const port = Number(opts.port || 0);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${opts.port}`);
  }
  const token = opts['token-file'] ? readFileSync(opts['token-file'], 'utf8').trim() : '';
  const callbackUrl = opts['callback-url'] || '';
  const callbackToken = opts['callback-token-file']
    ? readFileSync(opts['callback-token-file'], 'utf8').trim()
    : token;
  const worktreePath = opts.worktree || null;

  const state = {
    id,
    role,
    mode: 'mock',
    startedAt: new Date().toISOString(),
    epoch: 0,
    assignmentRev: 0,
    activeTaskId: null,
    activeTask: null,
    runPhase: { state: role === 'flagship' ? 'ready' : 'idle', round: 0 },
    unreadSteerCount: 0,
    idleWhileRunningMs: 0,
    needsContinue: false,
    tasks: Object.create(null),
    callbacks: [],
    allowSelfPatch: role === 'flagship' && opts['allow-self-patch'] !== 'false',
    // Mock status reports the launch settings. No model loop runs here.
    rounds: role === 'self-mem' ? undefined : resolveRounds(opts.rounds && JSON.parse(opts.rounds)),
    worktreePath,
  };

  const activeTimers = new Set();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}:${port || 80}`);
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        sendJson(res, 200, {
          ok: true,
          service: `cortico-${role}`,
          id,
          role,
          mode: 'mock',
          pid: process.pid,
          uptimeSec: Math.floor(process.uptime()),
        });
        return;
      }

      if (!timingSafeBearerEqual(req.headers.authorization, token)) {
        sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED', message: 'Valid Bearer token required' });
        return;
      }

      if (role === 'self-mem' && req.method === 'GET' && url.pathname === '/v1/stats') {
        sendJson(res, 200, {
          ok: true,
          mode: 'mock',
          service: 'cortico-self-mem',
          ledgerMode: 'wal',
          sources: 0,
          notes: 0,
          canvas: 'SELF.md',
        });
        return;
      }

      if (role === 'flagship' && req.method === 'POST' && url.pathname === '/v1/messages') {
        const body = await readJsonBody(req);
        state.callbacks.push({
          ts: new Date().toISOString(),
          ...body,
        });
        sendJson(res, 200, { ok: true, received: true, totalCallbacks: state.callbacks.length });
        return;
      }

      if (req.method === 'GET' && (url.pathname === '/v1/status' || url.pathname === '/status')) {
        sendJson(res, 200, {
          ok: true,
          id: state.id,
          role: state.role,
          mode: state.mode,
          pid: process.pid,
          nonBlocking: role === 'flagship',
          epoch: state.epoch,
          assignmentRev: state.assignmentRev,
          globalAssignmentRev: state.assignmentRev,
          awaitingDecision: state.activeTask?.awaitingDecision ?? false,
          awaitingAsync: state.activeTask?.awaitingAsync ?? false,
          activeTaskId: state.activeTaskId,
          activeTask: state.activeTask,
          runPhase: state.runPhase,
          unreadSteerCount: state.unreadSteerCount,
          idleWhileRunningMs: state.idleWhileRunningMs,
          needsContinue: state.needsContinue,
          lastReportSeq: state.activeTask?.lastReportSeq ?? 0,
          allowSelfPatch: state.allowSelfPatch,
          rounds: state.rounds,
          worktreePath: state.worktreePath,
          receivedCallbacksCount: state.callbacks.length,
          callbacks: state.callbacks.slice(-20),
          tasks: state.tasks,
        });
        return;
      }

      if (role === 'worker' && req.method === 'POST') {
        if (url.pathname === '/v1/report') {
          const receipt = report(state, await readJsonBody(req));
          await postCallback(callbackUrl, callbackToken, receipt);
          sendJson(res, 200, { ok: true, idempotent: false, ...receipt });
          return;
        }
        if (url.pathname === '/v1/tasks' || url.pathname === '/v1/cancel') {
          const body = await readJsonBody(req);
          const kind = url.pathname === '/v1/cancel' ? 'cancel' : body.kind ?? 'dispatch';
          const outcome = assign(state, kind, body);
          const { task } = outcome;
          if (task.status === 'running' && body.autoComplete !== false) {
            const baseline = task.lastReportSeq;
            const holdMs = Math.max(20, Math.min(10000, Number(body.holdMs ?? 80)));
            const timer = setTimeout(async () => {
              activeTimers.delete(timer);
              // A timer belongs to exactly one assignment. Steering, manual
              // reporting or cancellation invalidates this simulated result.
              if (state.activeTask !== task || task.lastReportSeq !== baseline) return;
              const { taskId, assignmentRev, epoch, hop } = task;
              const receipt = report(state, {
                taskId, assignmentRev, epoch, hop, reportSeq: baseline + 1,
                status: 'done', summary: `Completed task ${taskId}`,
              });
              await postCallback(callbackUrl, callbackToken, receipt);
            }, holdMs);
            activeTimers.add(timer);
          }
          sendJson(res, 200, { ok: true, alreadyTerminal: false, ...outcome });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', path: url.pathname });
    } catch (err) {
      sendJson(res, err.status || 500, {
        ok: false,
        error: err.code || 'INTERNAL_ERROR',
        message: err.message,
      });
    }
  });

  server.keepAliveTimeout = 2000;
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, resolveListen);
  });

  const addr = server.address();
  console.log(`[mock-node:${id}] listening on http://${host}:${addr.port} (role=${role})`);

  const shutdown = () => {
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`[mock-node] fatal: ${err.message}`);
  process.exit(1);
});
