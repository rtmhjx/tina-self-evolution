import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLoopbackUrl,
  atomicWriteJson,
  checkPrivateFileMode,
  findNodeModulesPackageDir,
  isPidAlive,
  isPortAvailable,
  resolveSwarmDir,
  resolveWithinSwarmDir,
  serviceEnv,
  swarmError,
} from './platform.mjs';
import {
  readRuntimeState,
  spawnManagedService,
  terminateProcessTree,
  waitForHttpEndpoint,
  writeRuntimeState,
} from './process-tree.mjs';
import { resolveReasoning, resolveRounds, resolveSelfEvo, validateSwarmConfig } from './schema.mjs';
import { createWorktree } from './worktree.mjs';

const require = createRequire(import.meta.url);
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const MOCK_NODE_SCRIPT = resolve(SRC_DIR, 'mock-node.mjs');

export function loadSwarmConfig(swarmDir) {
  const swarmPath = join(swarmDir, 'swarm.json');
  if (!existsSync(swarmPath)) {
    throw swarmError(
      'SWARM_NOT_INITIALIZED',
      `Missing ${swarmPath}. Run "cortico-swarm init --dir ${swarmDir}" first.`,
    );
  }
  const cfg = JSON.parse(readFileSync(swarmPath, 'utf8'));
  const check = validateSwarmConfig(cfg);
  if (!check.ok) {
    throw swarmError('INVALID_SWARM_CONFIG', `Invalid swarm.json: ${check.errors.join('; ')}`);
  }
  // Normalize in memory only. Keep the operator's original file and any
  // unrecognized node options intact across status, doctor and restart.
  for (const node of [cfg.flagship, ...cfg.workers]) {
    const reasoning = resolveReasoning(node);
    delete node.reasoningEffort;
    Object.assign(node, reasoning, { rounds: resolveRounds(node.rounds) });
  }
  return cfg;
}

function resolvePackageDir(pkgName, envVar, entryRel) {
  const fromEnv = process.env[envVar]?.trim();
  if (fromEnv) {
    const abs = resolve(fromEnv);
    if (existsSync(resolve(abs, entryRel))) return abs;
  }
  try {
    const pkgJson = require.resolve(`${pkgName}/package.json`, { paths: [process.cwd(), resolve(SRC_DIR, '..')] });
    const dir = dirname(pkgJson);
    if (existsSync(resolve(dir, entryRel))) return dir;
  } catch {
    // Fall back to direct node_modules walk when exports omit ./package.json.
  }
  const fallbackDir = findNodeModulesPackageDir(pkgName, [process.cwd(), resolve(SRC_DIR, '..')]);
  if (fallbackDir && existsSync(resolve(fallbackDir, entryRel))) return fallbackDir;
  return null;
}

/**
 * Prepare BYOK launch manifest and verify prerequisites for real Cortico + Self-Mem + Peer-Stream run.
 *
 * @param {{ swarmDir: string, cfg: object, worktreeMap?: Record<string, string> }} params
 */
export function buildByokLaunchPlan({ swarmDir, cfg, worktreeMap = {} }) {
  const selfMemDir = resolvePackageDir('cortico-self-mem', 'CORTICO_SELF_MEM_DIR', 'bin/self-mem.mjs');
  const corticoDir = resolvePackageDir('cortico', 'CORTICO_DIR', 'package.json');

  const missingEnv = [];
  const requiredEnvs = new Set([cfg.flagship.apiKeyEnv, ...cfg.workers.map((w) => w.apiKeyEnv)].filter(Boolean));
  for (const key of requiredEnvs) {
    if (!process.env[key]?.trim()) missingEnv.push(key);
  }

  const missingPackages = [];
  if (!selfMemDir) missingPackages.push({ name: 'cortico-self-mem', envVar: 'CORTICO_SELF_MEM_DIR' });
  if (!corticoDir) missingPackages.push({ name: 'cortico', envVar: 'CORTICO_DIR' });

  function settings(node) {
    const selfEvo = resolveSelfEvo(cfg, node);
    return {
      ...resolveReasoning(node),
      rounds: resolveRounds(node.rounds),
      selfEvo,
      selfEvoMode: selfEvo.mode,
    };
  }

  const plan = {
    schemaVersion: 1,
    mode: 'byok',
    generatedAt: new Date().toISOString(),
    ready: missingPackages.length === 0 && missingEnv.length === 0,
    missingPackages,
    missingApiKeyEnvs: missingEnv,
    nodes: [
      {
        id: 'self-mem',
        role: 'self-mem',
        host: cfg.selfMem.host,
        port: cfg.selfMem.port,
        dataDir: 'byok/self-mem',
        tokenFile: cfg.selfMem.tokenFile,
        command: selfMemDir ? process.execPath : 'node',
        args: [
          selfMemDir ? join(selfMemDir, 'bin', 'self-mem.mjs') : '<CORTICO_SELF_MEM_DIR>/bin/self-mem.mjs',
          'serve',
          '--dir',
          resolveWithinSwarmDir(swarmDir, 'byok/self-mem'),
          '--host',
          cfg.selfMem.host,
          '--port',
          String(cfg.selfMem.port),
          '--ledger-mode',
          'wal',
        ],
      },
      {
        id: cfg.flagship.id,
        role: 'flagship',
        host: cfg.flagship.host,
        port: cfg.flagship.webPort,
        deploymentDir: 'byok/deployments/flagship',
        apiKeyEnv: cfg.flagship.apiKeyEnv,
        ...settings(cfg.flagship),
      },
      ...cfg.workers.map((w) => ({
        id: w.id,
        role: 'worker',
        host: w.host,
        port: w.peerPort,
        webPort: w.webPort,
        deploymentDir: `byok/deployments/${w.id}`,
        apiKeyEnv: w.apiKeyEnv,
        allowSelfPatch: false,
        ...settings(w),
        ...(worktreeMap[w.id] ? { worktreePath: worktreeMap[w.id] } : {}),
      })),
    ],
  };

  atomicWriteJson(join(swarmDir, 'byok', 'launch-plan.json'), plan);
  return plan;
}

/**
 * Start the swarm processes (mock loopback nodes or real BYOK stack).
 *
 * @param {{
 *   dir?: string,
 *   mode?: 'mock' | 'byok',
 *   mockEnv?: NodeJS.ProcessEnv,
 *   worktree?: boolean,
 *   repo?: string,
 *   cwd?: string,
 * }} [options]
 */
export async function upSwarm({
  dir,
  mode = 'mock',
  mockEnv,
  worktree = false,
  repo,
  cwd = process.cwd(),
} = {}) {
  if (mode !== 'mock' && mode !== 'byok') {
    throw swarmError('INVALID_ARGS', `--mode must be "mock" or "byok"; got ${mode}`);
  }

  const swarmDir = resolveSwarmDir(dir, cwd);
  const cfg = loadSwarmConfig(swarmDir);

  const peerTokenFile = resolveWithinSwarmDir(swarmDir, '.secrets/peer-stream.token');
  const memTokenFile = resolveWithinSwarmDir(swarmDir, cfg.selfMem.tokenFile || '.secrets/self-mem.token');
  for (const [label, tokPath] of [['peer-stream', peerTokenFile], ['self-mem', memTokenFile]]) {
    const check = checkPrivateFileMode(tokPath);
    if (!check.ok) {
      throw swarmError(
        'INSECURE_OR_MISSING_TOKEN',
        `${label} token check failed (${check.reason}): ${check.fix || tokPath}`,
      );
    }
  }

  const existingState = readRuntimeState(swarmDir);
  if (existingState?.services) {
    const alive = Object.values(existingState.services).filter((s) => isPidAlive(s.pid));
    if (alive.length > 0) {
      throw swarmError(
        'SWARM_ALREADY_RUNNING',
        `Swarm already has ${alive.length} running process(es). Run "cortico-swarm down --dir ${swarmDir}" first.`,
      );
    }
  }

  const portsToCheck = [
    { name: 'self-mem', host: cfg.selfMem.host, port: cfg.selfMem.port },
    { name: 'flagship', host: cfg.flagship.host, port: cfg.flagship.callbackPort },
    ...cfg.workers.map((w) => ({ name: w.id, host: w.host, port: w.peerPort })),
  ];
  for (const target of portsToCheck) {
    const res = await isPortAvailable(target.port, target.host);
    if (!res.available) {
      throw swarmError(
        'PORT_IN_USE',
        `Port ${target.host}:${target.port} (${target.name}) is already in use (${res.code}).`,
      );
    }
  }

  const worktreeMap = {};
  if (worktree) {
    const repoPath = repo || cwd;
    for (const w of cfg.workers) {
      const wt = createWorktree({ worker: w.id, repo: repoPath });
      worktreeMap[w.id] = wt.worktreePath;
    }
  }

  if (mode === 'byok') {
    const plan = buildByokLaunchPlan({ swarmDir, cfg, worktreeMap });
    if (!plan.ready) {
      throw swarmError(
        'BYOK_PREREQUISITES_MISSING',
        [
          'BYOK launch plan written to byok/launch-plan.json, but required runtime prerequisites are missing:',
          ...(plan.missingPackages.length
            ? [`- Missing packages: ${plan.missingPackages.map((p) => `${p.name} (${p.envVar})`).join(', ')}`]
            : []),
          ...(plan.missingApiKeyEnvs.length
            ? [`- Missing API key env vars: ${plan.missingApiKeyEnvs.join(', ')}`]
            : []),
          'Tip: run with "--mode mock" for zero-dependency offline verification.',
        ].join('\n'),
        { plan },
      );
    }

    const spawned = [];
    try {
      const memToken = readFileSync(memTokenFile, 'utf8').trim();
      const memNode = plan.nodes.find((n) => n.id === 'self-mem');
      const memLog = join(swarmDir, 'logs', 'self-mem.log');
      const memProc = spawnManagedService({
        id: 'self-mem',
        role: 'self-mem',
        command: memNode.command,
        args: memNode.args,
        cwd: swarmDir,
        env: { ...serviceEnv(swarmDir), SELF_MEM_TOKEN: memToken },
        logFile: memLog,
      });
      spawned.push(memProc);
      await waitForHttpEndpoint(`http://${cfg.selfMem.host}:${cfg.selfMem.port}/v1/health`, {
        headers: { authorization: `Bearer ${memToken}` },
        pid: memProc.pid,
        logFile: memLog,
      });

      const state = {
        schemaVersion: 1,
        mode: 'byok',
        startedAt: new Date().toISOString(),
        swarmDir,
        basePort: cfg.basePort,
        worktreeEnabled: Boolean(worktree),
        services: {
          'self-mem': {
            ...memProc,
            host: cfg.selfMem.host,
            port: cfg.selfMem.port,
            url: cfg.selfMem.url,
            tokenFile: cfg.selfMem.tokenFile,
            status: 'running',
          },
        },
        byokPlanPath: 'byok/launch-plan.json',
      };
      writeRuntimeState(swarmDir, state);
      return { ok: true, mode: 'byok', swarmDir, services: state.services, plan };
    } catch (err) {
      for (const proc of spawned.reverse()) {
        await terminateProcessTree(proc.pid).catch(() => {});
      }
      throw err;
    }
  }

  // Only a caller-supplied mock environment can opt into extra variables.
  const childEnv = mockEnv ?? serviceEnv(swarmDir);
  // Mock loopback fleet startup
  const spawned = [];
  const services = {};
  const peerToken = readFileSync(peerTokenFile, 'utf8').trim();
  const memToken = readFileSync(memTokenFile, 'utf8').trim();

  try {
    // 1. Start mock self-mem
    const memLog = join(swarmDir, 'logs', 'self-mem.log');
    const memProc = spawnManagedService({
      id: 'self-mem',
      role: 'self-mem',
      env: childEnv,
      args: [
        MOCK_NODE_SCRIPT,
        '--role', 'self-mem',
        '--id', 'self-mem',
        '--host', cfg.selfMem.host,
        '--port', String(cfg.selfMem.port),
        '--token-file', memTokenFile,
      ],
      cwd: swarmDir,
      logFile: memLog,
    });
    spawned.push(memProc);
    await waitForHttpEndpoint(`http://${cfg.selfMem.host}:${cfg.selfMem.port}/v1/health`, {
      pid: memProc.pid,
      logFile: memLog,
    });
    services['self-mem'] = {
      ...memProc,
      host: cfg.selfMem.host,
      port: cfg.selfMem.port,
      url: cfg.selfMem.url,
      tokenFile: cfg.selfMem.tokenFile,
      status: 'running',
    };

    // 2. Start mock flagship
    const flagLog = join(swarmDir, 'logs', 'flagship.log');
    const flagProc = spawnManagedService({
      id: cfg.flagship.id,
      role: 'flagship',
      env: childEnv,
      args: [
        MOCK_NODE_SCRIPT,
        '--role', 'flagship',
        '--id', cfg.flagship.id,
        '--host', cfg.flagship.host,
        '--port', String(cfg.flagship.callbackPort),
        '--rounds', JSON.stringify(cfg.flagship.rounds),
        '--allow-self-patch', String(cfg.flagship.allowSelfPatch === true),
        '--token-file', peerTokenFile,
      ],
      cwd: swarmDir,
      logFile: flagLog,
    });
    spawned.push(flagProc);
    await waitForHttpEndpoint(`http://${cfg.flagship.host}:${cfg.flagship.callbackPort}/v1/health`, {
      pid: flagProc.pid,
      logFile: flagLog,
    });
    services[cfg.flagship.id] = {
      ...flagProc,
      host: cfg.flagship.host,
      port: cfg.flagship.callbackPort,
      url: cfg.flagship.url,
      tokenFile: cfg.flagship.tokenFile,
      rounds: cfg.flagship.rounds,
      status: 'running',
    };

    // 3. Start mock workers
    for (const w of cfg.workers) {
      const wLog = join(swarmDir, 'logs', `${w.id}.log`);
      const args = [
        MOCK_NODE_SCRIPT,
        '--role', 'worker',
        '--id', w.id,
        '--host', w.host,
        '--port', String(w.peerPort),
        '--rounds', JSON.stringify(w.rounds),
        '--token-file', peerTokenFile,
        '--callback-url', cfg.flagship.callbackUrl,
        '--callback-token-file', peerTokenFile,
      ];
      if (worktreeMap[w.id]) {
        args.push('--worktree', worktreeMap[w.id]);
      }
      const wProc = spawnManagedService({
        id: w.id,
        role: 'worker',
        env: childEnv,
        args,
        cwd: worktreeMap[w.id] || swarmDir,
        logFile: wLog,
      });
      spawned.push(wProc);
      await waitForHttpEndpoint(`http://${w.host}:${w.peerPort}/v1/health`, {
        pid: wProc.pid,
        logFile: wLog,
      });
      services[w.id] = {
        ...wProc,
        host: w.host,
        port: w.peerPort,
        url: w.url,
        tokenFile: w.tokenFile,
        allowSelfPatch: false,
        rounds: w.rounds,
        ...(worktreeMap[w.id] ? { worktreePath: worktreeMap[w.id] } : {}),
        status: 'running',
      };
    }

    // Verify authenticated /v1/status endpoints respond cleanly
    await waitForHttpEndpoint(`${cfg.flagship.url}/v1/status`, {
      headers: { authorization: `Bearer ${peerToken}` },
      pid: flagProc.pid,
      logFile: flagLog,
    });
    await waitForHttpEndpoint(`${cfg.selfMem.url}/v1/stats`, {
      headers: { authorization: `Bearer ${memToken}` },
      pid: memProc.pid,
      logFile: memLog,
    });

    const state = {
      schemaVersion: 1,
      mode: 'mock',
      startedAt: new Date().toISOString(),
      swarmDir,
      basePort: cfg.basePort,
      worktreeEnabled: Boolean(worktree),
      services,
    };
    writeRuntimeState(swarmDir, state);
    return { ok: true, mode: 'mock', swarmDir, services, worktrees: worktreeMap };
  } catch (err) {
    for (const proc of spawned.reverse()) {
      await terminateProcessTree(proc.pid).catch(() => {});
    }
    throw err;
  }
}

export async function fetchJsonStatus(url, token) {
  try {
    const res = await fetch(assertLoopbackUrl(url, 'status endpoint'), {
      method: 'GET',
      redirect: 'error',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(1500),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    return { reachable: res.ok, httpStatus: res.status, data };
  } catch (err) {
    return { reachable: false, error: err?.message || String(err) };
  }
}

// A status probe can race a config edit. Only a complete, valid pair from
// the running node outranks the startup record. Never infer a zero from a
// missing field in an older process's reply.
function reportedRounds(svc, live, configuredRounds) {
  if (svc.role === 'self-mem') return {};
  for (const [roundsSource, raw] of [['live', live?.rounds], ['startup', svc.rounds]]) {
    if (raw?.soft === undefined || raw?.hard === undefined) continue;
    try {
      return { rounds: resolveRounds(raw), roundsSource, configuredRounds };
    } catch {
      // A malformed peer response must not take down the full fleet view.
    }
  }
  return configuredRounds ? { rounds: configuredRounds, roundsSource: 'config', configuredRounds } : {};
}

/**
 * Inspect live process and HTTP status of all swarm nodes + episode summary.
 *
 * @param {{ dir?: string, cwd?: string }} [options]
 */
export async function statusSwarm({ dir, cwd = process.cwd() } = {}) {
  const swarmDir = resolveSwarmDir(dir, cwd);
  const cfg = loadSwarmConfig(swarmDir);
  const runtimeState = readRuntimeState(swarmDir);

  const peerTokenPath = resolveWithinSwarmDir(swarmDir, '.secrets/peer-stream.token');
  const memTokenPath = resolveWithinSwarmDir(swarmDir, cfg.selfMem.tokenFile || '.secrets/self-mem.token');
  const peerToken = existsSync(peerTokenPath) ? readFileSync(peerTokenPath, 'utf8').trim() : '';
  const memToken = existsSync(memTokenPath) ? readFileSync(memTokenPath, 'utf8').trim() : '';

  const configuredRounds = Object.fromEntries([cfg.flagship, ...cfg.workers].map((n) => [n.id, n.rounds]));
  const serviceEntries = runtimeState?.services ? Object.values(runtimeState.services) : [];
  const nodes = await Promise.all(
    serviceEntries.map(async (svc) => {
      const alive = isPidAlive(svc.pid);
      const token = svc.role === 'self-mem' ? memToken : peerToken;
      const endpoint = svc.role === 'self-mem' ? `${svc.url}/v1/stats` : `${svc.url}/v1/status`;
      const http = alive ? await fetchJsonStatus(endpoint, token) : { reachable: false, error: 'process_not_alive' };
      return {
        id: svc.id,
        role: svc.role,
        pid: svc.pid,
        alive,
        url: svc.url,
        port: svc.port,
        worktreePath: svc.worktreePath || null,
        httpReachable: http.reachable,
        ...reportedRounds(svc, http.reachable ? http.data : undefined, configuredRounds[svc.id]),
        ...(http.data ? { live: http.data } : {}),
        ...(http.error ? { error: http.error } : {}),
      };
    }),
  );

  const episodesFile = join(swarmDir, 'episodes.jsonl');
  let episodeCount = 0;
  let lastEpisode = null;
  if (existsSync(episodesFile)) {
    const lines = readFileSync(episodesFile, 'utf8').split(/\r?\n/).filter(Boolean);
    episodeCount = lines.length;
    if (lines.length > 0) {
      try {
        lastEpisode = JSON.parse(lines[lines.length - 1]);
      } catch {
        lastEpisode = null;
      }
    }
  }

  const runningCount = nodes.filter((n) => n.alive && n.httpReachable).length;
  return {
    ok: true,
    swarmDir,
    mode: runtimeState?.mode || 'stopped',
    running: runningCount > 0,
    runningCount,
    totalConfigured: 2 + cfg.workers.length,
    configuredRounds,
    nodes,
    episodes: {
      count: episodeCount,
      last: lastEpisode,
    },
  };
}

/**
 * Gracefully stop all running swarm child process trees and update runtime state.
 *
 * @param {{ dir?: string, cwd?: string }} [options]
 */
export async function downSwarm({ dir, cwd = process.cwd() } = {}) {
  const swarmDir = resolveSwarmDir(dir, cwd);
  const runtimeState = readRuntimeState(swarmDir);
  if (!runtimeState?.services) {
    return { ok: true, swarmDir, stopped: [], alreadyStopped: true };
  }

  const entries = Object.values(runtimeState.services).reverse();
  const stopped = [];
  for (const svc of entries) {
    const res = await terminateProcessTree(svc.pid);
    stopped.push({
      id: svc.id,
      role: svc.role,
      pid: svc.pid,
      ...res,
    });
  }

  writeRuntimeState(swarmDir, {
    ...runtimeState,
    stoppedAt: new Date().toISOString(),
    services: {},
  });

  const allClean = stopped.every((s) => s.alreadyDead || s.killed);
  return {
    ok: allClean,
    swarmDir,
    stopped,
    alreadyStopped: false,
  };
}
