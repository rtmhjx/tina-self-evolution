import { decodeToolResult } from './subprocess-blobs.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DynamicWorldError, ERR } from './errors.mjs';

const WORKER_PATH = fileURLToPath(new URL('./subprocess-worker.mjs', import.meta.url));
const MAX_STDERR_LINES = 40;
const TS_ENTRY_RE = /\.[cm]?ts$/i;
const TSX_LOADER_RE = /(?:^|[\\/])tsx(?:[\\/]|$)/i;
const INHERIT_VALUE_FLAGS = new Set([
  '--import',
  '--loader',
  '--experimental-loader',
  '-r',
  '--require',
  '-C',
  '--conditions',
]);
const INHERIT_BOOL_FLAGS = new Set([
  '--experimental-strip-types',
  '--experimental-transform-types',
  '--no-experimental-strip-types',
]);

function readStoreCursor(host) {
  try {
    const cursor = host?.store?.latestCursor?.();
    return typeof cursor === 'number' && Number.isFinite(cursor) && cursor >= 0 ? cursor : 0;
  } catch {
    return 0;
  }
}

export function collectInheritedLoaderArgv(execArgv = process.execArgv) {
  if (!Array.isArray(execArgv) || execArgv.length === 0) return [];
  const out = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i];
    if (typeof arg !== 'string' || !arg) continue;
    if (INHERIT_BOOL_FLAGS.has(arg)) {
      out.push(arg);
      continue;
    }
    if (INHERIT_VALUE_FLAGS.has(arg)) {
      const next = execArgv[i + 1];
      if (typeof next === 'string' && next) {
        out.push(arg, next);
        i += 1;
      }
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0 && INHERIT_VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
      out.push(arg);
    }
  }
  return out;
}

function hasTsxLoader(argv) {
  return argv.some((arg) => typeof arg === 'string' && TSX_LOADER_RE.test(arg));
}

function findUpwards(startDirs, relPath, maxDepth = 5) {
  const visited = new Set();
  for (const raw of startDirs) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let cur = resolve(raw.trim());
    for (let depth = 0; depth <= maxDepth; depth += 1) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const candidate = join(cur, relPath);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return '';
}

export function resolveWorkerRuntimeHints({
  modulePath = '',
  cwd = undefined,
  botDir = undefined,
  repoRoot = undefined,
  execPath = process.execPath,
  execArgv = process.execArgv,
  env = process.env,
} = {}) {
  const loaderArgv = collectInheritedLoaderArgv(execArgv);
  const isTsEntry = TS_ENTRY_RE.test(modulePath);
  const execDir = execPath ? dirname(execPath) : '';
  const searchRoots = [
    env?.CORTICO_COMPANION_ROOT,
    execDir ? join(execDir, 'resources', 'app') : '',
    execDir,
    repoRoot,
    botDir,
    cwd,
    modulePath ? dirname(modulePath) : '',
  ].filter(Boolean);

  let frameworkRuntimePath = '';
  if (env?.CORTICO_COMPANION_ROOT) {
    const explicit = join(env.CORTICO_COMPANION_ROOT, 'src', 'extensions', 'runtime.ts');
    if (existsSync(explicit)) frameworkRuntimePath = explicit;
  }
  if (!frameworkRuntimePath) {
    frameworkRuntimePath = findUpwards(searchRoots, join('build', 'cortico', 'src', 'extensions', 'runtime.ts'), 3)
      || findUpwards(searchRoots, join('resources', 'app', 'build', 'cortico', 'src', 'extensions', 'runtime.ts'), 3)
      || findUpwards(searchRoots, join('src', 'extensions', 'runtime.ts'), 3);
  }

  if ((isTsEntry || frameworkRuntimePath) && !hasTsxLoader(loaderArgv)) {
    const tsxEntry = findUpwards(searchRoots, join('node_modules', 'tsx', 'dist', 'esm', 'index.mjs'), 5)
      || findUpwards(searchRoots, join('resources', 'app', 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs'), 3);
    if (tsxEntry) {
      loaderArgv.push('--import', pathToFileURL(tsxEntry).href);
    }
  }

  return {
    loaderArgv,
    frameworkRuntimePath: hasTsxLoader(loaderArgv) ? frameworkRuntimePath : '',
  };
}

export async function killProcessTree(proc, platform = process.platform, run = execFile) {
  const pid = proc?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    if (proc.exitCode != null || proc.signalCode != null) return;
    const killed = await new Promise(resolve => {
      run('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 },
        error => resolve(!error));
    });
    if (!killed) proc.kill();
  } else {
    try { process.kill(-pid, 'SIGKILL'); }
    catch { if (proc.exitCode == null && proc.signalCode == null) proc.kill('SIGKILL'); }
  }
}

function appendLogRing(ring, chunk) {
  const lines = String(chunk ?? '').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    ring.push(line);
    if (ring.length > MAX_STDERR_LINES) ring.shift();
  }
}

/**
 * Wraps an external API 6 ESM World module in an isolated child process.
 * Communicates via JSON-RPC 2.0 over Node IPC or stdio NDJSON, and reaps
 * the worker tree after shutdown or when the grace period expires.
 */
export function createSubprocessWorldFactory({
  id,
  label,
  summary = '',
  modulePath,
  envPromptTemplate = '',
  experienceCard = null,
  toolNames = [],
  ttlMs = undefined,
  protected: isProtected = false,
  transport = 'ipc',
  stopGraceMs = 1_500,
  cwd = undefined,
  env = undefined,
  dataDir = undefined,
  botDir = undefined,
  packageDir = undefined,
  repoRoot = undefined,
  timezone = undefined,
  secrets = undefined,
  source = undefined,
  onProcessExit = () => {},
} = {}) {
  if (!id || typeof id !== 'string') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, 'Subprocess world factory requires a string id');
  }
  if (!modulePath || typeof modulePath !== 'string') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Subprocess world "${id}" requires modulePath`);
  }
  if (transport !== 'ipc' && transport !== 'stdio') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Unsupported subprocess transport "${transport}" for "${id}"`);
  }
  if (ttlMs !== undefined && ttlMs !== null && (!Number.isSafeInteger(ttlMs) || ttlMs < 1)) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Subprocess world "${id}" ttlMs must be a positive integer; got ${ttlMs}`);
  }

  return {
    id,
    label: label ?? id,
    summary,
    modulePath,
    transport,
    toolNames: [...toolNames],
    ...(ttlMs !== undefined && ttlMs !== null ? { ttlMs } : {}),
    ...(source ? { source } : {}),
    protected: isProtected === true,
    envPromptTemplate,
    experienceCard,
    create({ cfg }) {
      let child = null;
      let toolSpecs = [];
      let envVars = {};
      let resolvedEnvPromptTemplate = envPromptTemplate;
      let exitInfo = null;
      let exited, stopping, killing;
      let forced = false;
      let workerBusy = false;
      let activeHost = null;
      let lastStoreCursor = 0;
      const reap = () => (killing ??= killProcessTree(child));
      const stderrTail = [];
      const pending = new Map();

      const rejectAll = (reason) => {
        for (const [reqId, waiter] of pending.entries()) {
          pending.delete(reqId);
          waiter.reject(new DynamicWorldError(ERR.SUBPROCESS_ERROR, reason));
        }
      };

      const sendRaw = (frame) => {
        if (!child) {
          throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Subprocess worker for "${id}" is not running`);
        }
        if (transport === 'stdio') {
          if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
            throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Subprocess stdin for "${id}" is closed`);
          }
          child.stdin.write(`${JSON.stringify(frame)}\n`);
          return;
        }
        if (!child.connected) {
          throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Subprocess IPC for "${id}" is disconnected`);
        }
        child.send(frame);
      };

      const syncStoreCursor = (host) => {
        const latestCursor = readStoreCursor(host);
        if (latestCursor === lastStoreCursor) return;
        lastStoreCursor = latestCursor;
        try {
          sendRaw({ jsonrpc: '2.0', method: 'host/storeSync', params: { latestCursor } });
        } catch {
          // ignore sync failure while the worker is closing
        }
      };

      const rpc = (method, params = {}, signal = undefined) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new DynamicWorldError(ERR.WORLD_UNMOUNTING, 'Call aborted'));
          return;
        }
        const reqId = randomUUID();
        const cleanupAbort = () => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          const waiter = pending.get(reqId);
          if (!waiter) return;
          pending.delete(reqId);
          cleanupAbort();
          try {
            sendRaw({
              jsonrpc: '2.0',
              method: 'world/cancel',
              params: { callId: params.callId ?? reqId, reason: String(signal.reason ?? 'aborted') },
            });
          } catch {
            // ignore notification failure if child already closed
          }
          reject(signal.reason instanceof Error
            ? signal.reason
            : new DynamicWorldError(ERR.WORLD_UNMOUNTING, `Subprocess call "${method}" aborted`));
        };

        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        pending.set(reqId, {
          resolve: (val) => { cleanupAbort(); resolve(val); },
          reject: (err) => { cleanupAbort(); reject(err); },
        });

        try {
          sendRaw({ jsonrpc: '2.0', id: reqId, method, params });
        } catch (err) {
          pending.delete(reqId);
          cleanupAbort();
          reject(err);
        }
      });

      const handleIncoming = (msg, host) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.jsonrpc !== '2.0') return;

        // Notification from worker
        if (msg.id === undefined && typeof msg.method === 'string') {
          if (msg.method === 'host/pushEvent') {
            void Promise.resolve(host.pushEvent(msg.params?.event, msg.params?.opts))
              .then(() => syncStoreCursor(host))
              .catch(() => {});
          } else if (msg.method === 'host/reportUsage') {
            host.reportUsage(msg.params?.usage, msg.params?.opts);
          } else if (msg.method === 'worker/busy') {
            workerBusy = msg.params?.busy === true;
            // A hold can postpone the next TTL probe for minutes. Publish the
            // transition before resolving the call that triggered it.
            host.setBusy?.(workerBusy);
          } else if (msg.method === 'worker/log') {
            const lvl = msg.params?.level;
            if (typeof host.log?.[lvl] === 'function') {
              host.log[lvl](msg.params.message);
            }
          }
          return;
        }

        const waiter = msg.id ? pending.get(msg.id) : null;
        if (!waiter) return;
        pending.delete(msg.id);
        if (msg.error) {
          const errCode = msg.error.data?.errorCode ?? ERR.SUBPROCESS_ERROR;
          waiter.reject(new DynamicWorldError(errCode, msg.error.message ?? 'Subprocess worker error'));
        } else {
          waiter.resolve(msg.result);
        }
      };

      const instance = {
        id,
        get envPromptTemplate() {
          return resolvedEnvPromptTemplate;
        },
        get pid() {
          return child?.pid ?? null;
        },
        get lastExitInfo() {
          return exitInfo;
        },
        envPromptVars: () => envVars,
        isBusy: () => workerBusy,
        tools: () => toolSpecs.map((spec) => ({
          ...spec,
          handler: async (args, ctx) => {
            ctx?.signal?.throwIfAborted?.();
            const callId = ctx?.callId || randomUUID();
            const storeCursor = readStoreCursor(activeHost);
            lastStoreCursor = storeCursor;
            const out = await rpc('world/call', { callId, name: spec.name, args, storeCursor }, ctx?.signal);
            return decodeToolResult(out?.result);
          },
        })),
        async start(host) {
          if (child) throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Worker "${id}" already started`);
          stopping = killing = null;
          forced = false;
          workerBusy = false;
          activeHost = host;
          stderrTail.length = 0;
          exitInfo = null;
          const workerFlag = transport === 'stdio' ? '--stdio' : '--ipc';
          const stdio = transport === 'stdio'
            ? ['pipe', 'pipe', 'pipe']
            : ['ignore', 'pipe', 'pipe', 'ipc'];
          const mergedEnv = env ? { ...process.env, ...env } : process.env;
          const runtimeHints = resolveWorkerRuntimeHints({
            modulePath,
            cwd: cwd || process.cwd(),
            botDir,
            repoRoot,
            env: mergedEnv,
          });

          const proc = spawn(process.execPath, [...runtimeHints.loaderArgv, WORKER_PATH, workerFlag], {
            detached: process.platform !== 'win32',
            windowsHide: true,
            stdio,
            cwd: cwd || process.cwd(),
            env: mergedEnv,
          });
          child = proc;
          const closed = Promise.withResolvers();
          exited = closed.promise;
          const onError = error => rejectAll(`Worker "${id}": ${error.message}`);
          proc.on('error', onError);
          proc.stdin?.on('error', onError);
          proc.once('close', closed.resolve); // also emitted when spawn fails without exit

          if (transport === 'stdio') {
            let stdoutBuf = '';
            proc.stdout.setEncoding('utf8');
            proc.stdout.on('data', (chunk) => {
              stdoutBuf += chunk;
              let idx;
              while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
                const line = stdoutBuf.slice(0, idx).trim();
                stdoutBuf = stdoutBuf.slice(idx + 1);
                if (!line) continue;
                try {
                  handleIncoming(JSON.parse(line), host);
                } catch (err) {
                  appendLogRing(stderrTail, `Malformed worker stdout frame: ${err instanceof Error ? err.message : String(err)}`);
                }
              }
            });
          } else {
            proc.stdout?.setEncoding('utf8');
            proc.stdout?.on('data', (chunk) => appendLogRing(stderrTail, chunk));
            proc.on('message', (msg) => handleIncoming(msg, host));
          }

          proc.stderr?.setEncoding('utf8');
          proc.stderr?.on('data', (chunk) => appendLogRing(stderrTail, chunk));

          proc.once('exit', (code, signal) => {
            const detail = stderrTail.length ? `; stderr: ${stderrTail.slice(-5).join(' | ')}` : '';
            rejectAll(`Worker "${id}" exited (code=${code}, signal=${signal})${detail}`);
            exitInfo = {
              id,
              pid: proc.pid ?? null,
              pgid: process.platform !== 'win32' ? (proc.pid ?? null) : null,
              code,
              signal,
              killedByGroup: forced,
            };
            closed.resolve();
            onProcessExit(exitInfo);
          });

          try {
            const initialStoreCursor = readStoreCursor(host);
            lastStoreCursor = initialStoreCursor;
            const ready = await rpc('world/init', {
              id,
              modulePath,
              frameworkRuntimePath: runtimeHints.frameworkRuntimePath || undefined,
              cfg,
              dataDir,
              botDir,
              packageDir,
              repoRoot,
              timezone,
              secrets,
              store: { latestCursor: initialStoreCursor },
            });
            toolSpecs = Array.isArray(ready?.tools) ? ready.tools : [];
            envVars = ready?.envVars ?? {};
            if (!resolvedEnvPromptTemplate && ready?.envPromptTemplate) {
              resolvedEnvPromptTemplate = ready.envPromptTemplate;
            }
          } catch (error) {
            await instance.stop();
            throw error;
          }
        },
        async forceStop() {
          if (!child) return;
          forced = true;
          await reap();
          await exited;
          await stopping;
        },
        stop() {
          if (stopping) return stopping;
          const proc = child;
          if (!proc) return Promise.resolve();
          stopping = (async () => {
            let timer;
            try {
              if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
                // On Windows the worker waits after its ACK so taskkill can still find descendants.
                const ack = rpc('world/stop');
                const graceful = process.platform === 'win32' ? ack : ack.then(() => exited);
                await Promise.race([
                  graceful.catch(() => { if (!exitInfo) forced = true; }),
                  exited,
                  new Promise(resolve => {
                    timer = setTimeout(() => { forced = true; resolve(); }, stopGraceMs);
                    timer.unref();
                  }),
                ]);
              }
              clearTimeout(timer);
              await reap();
              await exited;
            } finally {
              clearTimeout(timer);
              rejectAll(`Worker "${id}" stopped`);
              proc.stdin?.destroy();
              proc.stdout?.destroy();
              proc.stderr?.destroy();
              if (proc.connected) proc.disconnect();
              child = null;
              activeHost = null;
              lastStoreCursor = 0;
            }
          })();
          return stopping;
        },
      };

      return instance;
    },
  };
}
