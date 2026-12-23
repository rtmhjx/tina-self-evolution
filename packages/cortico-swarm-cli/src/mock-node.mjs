import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { assertLoopbackHost, assertLoopbackUrl } from './platform.mjs';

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

const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'blocked']);

async function postCallback(callbackUrl, callbackToken, payload) {
  if (!callbackUrl) return;
  assertLoopbackUrl(callbackUrl, 'callbackUrl');
  await fetch(callbackUrl, {
    method: 'POST',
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
    tasks: {},
    callbacks: [],
    allowSelfPatch: role === 'flagship',
    rounds: role === 'flagship' ? { soft: 48, hard: 64 } : { soft: 24, hard: 30 },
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

      if (role === 'worker' && req.method === 'POST' && url.pathname === '/v1/tasks') {
        const body = await readJsonBody(req);
        const kind = body.kind || 'dispatch';
        const taskId = String(body.taskId || '').trim();
        if (!taskId) {
          sendJson(res, 400, { ok: false, error: 'INVALID_TASK_ID', message: 'taskId is required' });
          return;
        }
        if (body.expectedEpoch !== undefined && Number(body.expectedEpoch) !== state.epoch) {
          sendJson(res, 409, {
            ok: false,
            error: 'STALE_EPOCH',
            expected: state.epoch,
            got: body.expectedEpoch,
          });
          return;
        }
        if (
          body.expectedAssignmentRev !== undefined &&
          Number(body.expectedAssignmentRev) !== state.assignmentRev
        ) {
          sendJson(res, 409, {
            ok: false,
            error: 'STALE_ASSIGNMENT_REV',
            expected: state.assignmentRev,
            got: body.expectedAssignmentRev,
          });
          return;
        }

        if (kind === 'dispatch') {
          if (state.activeTask && !TERMINAL_STATUSES.has(state.activeTask.status)) {
            sendJson(res, 409, {
              ok: false,
              error: 'WORKER_BUSY',
              activeTaskId: state.activeTask.taskId,
            });
            return;
          }
          state.epoch += 1;
          state.assignmentRev = body.assignmentRev !== undefined
            ? Number(body.assignmentRev)
            : state.assignmentRev + 1;
          const hop = Number.isSafeInteger(body.hop) ? body.hop : 1;
          const maxHops = Number.isSafeInteger(body.maxHops) ? body.maxHops : 10;
          const task = {
            taskId,
            status: 'running',
            goal: body.goal || '',
            text: body.text || body.goal || '',
            workdir: body.workdir || state.worktreePath || null,
            assignmentRev: state.assignmentRev,
            epoch: state.epoch,
            hop,
            maxHops,
            lastReportSeq: 0,
            lastReportStatus: null,
            startedAt: new Date().toISOString(),
          };
          state.activeTaskId = taskId;
          state.activeTask = task;
          state.tasks[taskId] = task;
          state.runPhase = { state: 'running', round: 1, enteredAt: new Date().toISOString() };

          if (body.autoComplete !== false) {
            const holdMs = Math.max(20, Math.min(10000, Number(body.holdMs ?? 80)));
            const timer = setTimeout(async () => {
              activeTimers.delete(timer);
              if (state.activeTask?.taskId !== taskId || state.activeTask.status !== 'running') return;
              task.lastReportSeq += 1;
              task.lastReportStatus = 'done';
              task.status = 'done';
              task.completedAt = new Date().toISOString();
              state.activeTaskId = null;
              state.activeTask = null;
              state.runPhase = { state: 'idle', round: 1 };
              await postCallback(callbackUrl, callbackToken, {
                type: 'peer_report',
                workerId: id,
                taskId,
                status: 'done',
                assignmentRev: task.assignmentRev,
                epoch: task.epoch,
                hop: task.hop,
                reportSeq: task.lastReportSeq,
                workdir: task.workdir,
                summary: `Completed task ${taskId}`,
              });
            }, holdMs);
            activeTimers.add(timer);
          }

          sendJson(res, 200, { ok: true, trigger: 'flush', alreadyTerminal: false, task });
          return;
        }

        if (kind === 'steer') {
          if (!state.activeTask || state.activeTask.taskId !== taskId) {
            sendJson(res, 404, { ok: false, error: 'TASK_NOT_FOUND', taskId });
            return;
          }
          state.unreadSteerCount += 1;
          state.activeTask.text = body.text || state.activeTask.text;
          sendJson(res, 200, { ok: true, trigger: 'interrupt', alreadyTerminal: false, task: state.activeTask });
          return;
        }
      }

      if (role === 'worker' && req.method === 'POST' && url.pathname === '/v1/report') {
        const body = await readJsonBody(req);
        const taskId = String(body.taskId || '').trim();
        const task = state.tasks[taskId];
        if (!task) {
          sendJson(res, 404, { ok: false, error: 'TASK_NOT_FOUND', taskId });
          return;
        }
        const rev = Number(body.assignmentRev ?? task.assignmentRev);
        const epoch = Number(body.epoch ?? task.epoch);
        const hop = Number(body.hop ?? task.hop);
        const seq = Number(body.reportSeq ?? task.lastReportSeq + 1);
        if (rev !== task.assignmentRev || epoch !== task.epoch || hop !== task.hop || seq <= task.lastReportSeq) {
          sendJson(res, 409, {
            ok: false,
            error: 'STALE_COMMIT_FENCE',
            expected: {
              assignmentRev: task.assignmentRev,
              epoch: task.epoch,
              hop: task.hop,
              minReportSeq: task.lastReportSeq + 1,
            },
          });
          return;
        }
        task.lastReportSeq = seq;
        task.lastReportStatus = body.status || 'progress';
        if (TERMINAL_STATUSES.has(body.status)) {
          task.status = body.status;
          if (state.activeTaskId === taskId) {
            state.activeTaskId = null;
            state.activeTask = null;
            state.runPhase = { state: 'idle', round: 0 };
          }
        }
        await postCallback(callbackUrl, callbackToken, {
          type: 'peer_report',
          workerId: id,
          taskId,
          status: task.status,
          assignmentRev: rev,
          epoch,
          hop,
          reportSeq: seq,
          summary: body.summary || '',
        });
        sendJson(res, 200, { ok: true, idempotent: false, taskId, status: task.status, assignmentRev: rev, epoch, hop, reportSeq: seq });
        return;
      }

      if (role === 'worker' && req.method === 'POST' && url.pathname === '/v1/cancel') {
        const body = await readJsonBody(req);
        if (body.expectedEpoch !== undefined && Number(body.expectedEpoch) !== state.epoch) {
          sendJson(res, 409, { ok: false, error: 'STALE_EPOCH', expected: state.epoch, got: body.expectedEpoch });
          return;
        }
        if (!state.activeTask) {
          sendJson(res, 404, { ok: false, error: 'NO_ACTIVE_TASK' });
          return;
        }
        const task = state.activeTask;
        task.status = 'cancelled';
        state.activeTaskId = null;
        state.activeTask = null;
        state.runPhase = { state: 'idle', round: 0 };
        sendJson(res, 200, { ok: true, trigger: 'interrupt', alreadyTerminal: false, task });
        return;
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
