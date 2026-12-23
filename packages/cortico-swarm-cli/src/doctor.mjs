import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLoopbackUrl,
  checkPrivateFileMode,
  findNodeModulesPackageDir,
  isPidAlive,
  isPortAvailable,
  resolveSwarmDir,
  resolveWithinSwarmDir,
} from './platform.mjs';
import { validateSwarmConfig } from './schema.mjs';

const require = createRequire(import.meta.url);
const CLI_PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function checkOptionalPackage({ name, envVar, subpath = 'package.json', searchDirs = [process.cwd(), CLI_PKG_ROOT], missingHint }) {
  const fromEnv = process.env[envVar]?.trim();
  if (fromEnv) {
    const candidate = resolve(fromEnv, subpath);
    if (existsSync(candidate)) {
      const pkgMeta = readJsonSafe(resolve(fromEnv, 'package.json'));
      const version = pkgMeta.ok && typeof pkgMeta.data?.version === 'string' ? pkgMeta.data.version : null;
      return {
        name,
        found: true,
        optional: true,
        status: 'found',
        source: `env:${envVar}`,
        ...(version ? { version } : {}),
      };
    }
    return {
      name,
      found: false,
      optional: true,
      status: 'optional',
      source: `env:${envVar}`,
      hint: `Optional: ${envVar} is set but ${candidate} was not found`,
    };
  }
  const uniquePaths = [...new Set(searchDirs.filter(Boolean).map((p) => resolve(p)))];
  try {
    const resolvedPkg = require.resolve(`${name}/package.json`, { paths: uniquePaths });
    const pkgMeta = readJsonSafe(resolvedPkg);
    const version = pkgMeta.ok && typeof pkgMeta.data?.version === 'string' ? pkgMeta.data.version : null;
    return {
      name,
      found: true,
      optional: true,
      status: 'found',
      source: 'node_modules',
      ...(version ? { version } : {}),
    };
  } catch {
    const pkgDir = findNodeModulesPackageDir(name, uniquePaths);
    if (pkgDir && existsSync(resolve(pkgDir, subpath))) {
      const pkgMeta = readJsonSafe(resolve(pkgDir, 'package.json'));
      const version = pkgMeta.ok && typeof pkgMeta.data?.version === 'string' ? pkgMeta.data.version : null;
      return {
        name,
        found: true,
        optional: true,
        status: 'found',
        source: 'node_modules',
        ...(version ? { version } : {}),
      };
    }
    return {
      name,
      found: false,
      optional: true,
      status: 'optional',
      source: 'missing',
      hint: missingHint || `Optional for mock mode; for byok mode install "${name}" or set ${envVar}`,
    };
  }
}

function readJsonSafe(filePath) {
  try {
    return { ok: true, data: JSON.parse(readFileSync(filePath, 'utf8')) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function collectActiveRuntimePids(swarmDir) {
  const statePath = join(swarmDir, '.runtime', 'state.json');
  if (!existsSync(statePath)) return new Map();
  const parsed = readJsonSafe(statePath);
  if (!parsed.ok || !parsed.data?.services) return new Map();
  const activePorts = new Map();
  for (const svc of Object.values(parsed.data.services)) {
    if (svc && Number.isSafeInteger(svc.port) && Number.isSafeInteger(svc.pid) && isPidAlive(svc.pid)) {
      activePorts.set(svc.port, svc);
    }
  }
  return activePorts;
}

/**
 * Run environment, schema, token permission, port, and companion-package diagnostics.
 *
 * @param {{ dir?: string, cwd?: string, explicitDir?: boolean, probePorts?: boolean }} [options]
 */
export async function runDoctor({
  dir,
  cwd = process.cwd(),
  explicitDir = Boolean(dir),
  probePorts = true,
} = {}) {
  const swarmDir = resolveSwarmDir(dir, cwd);
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  const nodeOk = Number.isSafeInteger(nodeMajor) && nodeMajor >= 24;

  let gitOk = false;
  let gitVersion = null;
  let gitError = null;
  try {
    gitVersion = execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
    gitOk = Boolean(gitVersion);
  } catch (err) {
    gitError = err.message;
  }

  const checks = {
    node: {
      ok: nodeOk,
      version: process.version,
      required: '>=24.0.0',
      ...(nodeOk ? {} : { fix: 'Install Node.js 24+ (https://nodejs.org/)' }),
    },
    git: {
      ok: gitOk,
      ...(gitVersion ? { version: gitVersion } : {}),
      ...(gitOk ? {} : { error: gitError, fix: 'Install git for --worktree isolation support' }),
    },
  };

  const swarmJsonPath = join(swarmDir, 'swarm.json');
  const workersJsonPath = join(swarmDir, 'workers.json');
  const hasSwarmJson = existsSync(swarmJsonPath);
  const warnings = [];
  let swarmOk = true;

  if (!hasSwarmJson) {
    if (explicitDir) {
      swarmOk = false;
      checks.swarmConfig = {
        ok: false,
        swarmDir,
        reason: 'NOT_INITIALIZED',
        fix: `Run: cortico-swarm init --dir "${swarmDir}"`,
      };
    } else {
      checks.swarmConfig = {
        ok: true,
        initialized: false,
        swarmDir,
        fix: `Optional: run "cortico-swarm init --dir "${swarmDir}"" to initialize a fleet`,
      };
      warnings.push(`Swarm directory not initialized at ${swarmDir}`);
    }
  } else {
    const parsedSwarm = readJsonSafe(swarmJsonPath);
    if (!parsedSwarm.ok) {
      swarmOk = false;
      checks.swarmConfig = {
        ok: false,
        reason: 'INVALID_JSON',
        error: parsedSwarm.error,
        fix: `Fix JSON syntax in ${swarmJsonPath} or re-run cortico-swarm init --force`,
      };
    } else {
      const schemaRes = validateSwarmConfig(parsedSwarm.data);
      const workersErrors = [];
      if (!existsSync(workersJsonPath)) {
        workersErrors.push(`Missing ${workersJsonPath}`);
      } else {
        const parsedWorkers = readJsonSafe(workersJsonPath);
        if (!parsedWorkers.ok) {
          workersErrors.push(`Invalid workers.json: ${parsedWorkers.error}`);
        } else if (!parsedWorkers.data?.workers || typeof parsedWorkers.data.workers !== 'object') {
          workersErrors.push('workers.json must contain a "workers" object');
        } else {
          for (const [k, entry] of Object.entries(parsedWorkers.data.workers)) {
            try {
              assertLoopbackUrl(entry?.url, `workers.json[${k}].url`);
            } catch (err) {
              workersErrors.push(err.message);
            }
          }
        }
      }

      const allErrors = [...schemaRes.errors, ...workersErrors];
      const configOk = allErrors.length === 0;
      if (!configOk) swarmOk = false;
      checks.swarmConfig = {
        ok: configOk,
        initialized: true,
        swarmDir,
        errors: allErrors,
        ...(configOk ? {} : { fix: `Fix configuration errors or re-run: cortico-swarm init --dir "${swarmDir}" --force` }),
      };

      const peerTokenPath = resolveWithinSwarmDir(
        swarmDir,
        parsedSwarm.data?.paths?.secretsDir ? join(parsedSwarm.data.paths.secretsDir, 'peer-stream.token') : '.secrets/peer-stream.token',
      );
      const memTokenPath = resolveWithinSwarmDir(
        swarmDir,
        parsedSwarm.data?.selfMem?.tokenFile || '.secrets/self-mem.token',
      );

      const peerTokCheck = checkPrivateFileMode(peerTokenPath);
      const memTokCheck = checkPrivateFileMode(memTokenPath);
      const tokensOk = peerTokCheck.ok && memTokCheck.ok;
      if (!tokensOk) swarmOk = false;
      checks.tokens = {
        ok: tokensOk,
        peerStream: peerTokCheck,
        selfMem: memTokCheck,
      };

      if (probePorts && configOk) {
        const activeByPort = collectActiveRuntimePids(swarmDir);
        const portTargets = [
          { name: 'self-mem', host: parsedSwarm.data.selfMem?.host || '127.0.0.1', port: parsedSwarm.data.selfMem?.port },
          { name: 'flagship-callback', host: parsedSwarm.data.flagship?.host || '127.0.0.1', port: parsedSwarm.data.flagship?.callbackPort },
          ...(parsedSwarm.data.workers || []).map((w) => ({
            name: w.id,
            host: w.host || '127.0.0.1',
            port: w.peerPort,
          })),
        ].filter((t) => Number.isSafeInteger(t.port));

        const probes = await Promise.all(
          portTargets.map(async (t) => {
            const active = activeByPort.get(t.port);
            if (active) {
              return { name: t.name, host: t.host, port: t.port, ok: true, state: 'active_swarm', pid: active.pid };
            }
            const res = await isPortAvailable(t.port, t.host);
            return {
              name: t.name,
              host: t.host,
              port: t.port,
              ok: res.available,
              state: res.available ? 'free' : 'occupied',
              ...(res.available ? {} : {
                code: res.code,
                fix: `Stop process on ${t.host}:${t.port} or re-init with a free --base-port`,
              }),
            };
          }),
        );
        const portsOk = probes.every((p) => p.ok);
        if (!portsOk) swarmOk = false;
        checks.ports = { ok: portsOk, probes };
      }
    }
  }

  const packageSearchDirs = [cwd, process.cwd(), swarmDir, dirname(swarmDir), CLI_PKG_ROOT];
  const optionalPackages = [
    checkOptionalPackage({ name: 'cortico', envVar: 'CORTICO_DIR', searchDirs: packageSearchDirs }),
    checkOptionalPackage({ name: 'cortico-world-self-evolution', envVar: 'CORTICO_WSE_DIR', searchDirs: packageSearchDirs }),
    checkOptionalPackage({ name: 'cortico-world-peer-stream', envVar: 'CORTICO_PEER_STREAM_DIR', searchDirs: packageSearchDirs }),
    checkOptionalPackage({ name: 'cortico-self-evo', envVar: 'CORTICO_SELF_EVO_DIR', searchDirs: packageSearchDirs }),
    checkOptionalPackage({ name: 'cortico-self-mem', envVar: 'CORTICO_SELF_MEM_DIR', searchDirs: packageSearchDirs }),
    checkOptionalPackage({
      name: 'cortico-world-device-hands',
      envVar: 'CORTICO_DEVICE_HANDS_DIR',
      searchDirs: packageSearchDirs,
      missingHint: 'Optional companion World (not required for 6-package standalone mode); install "cortico-world-device-hands" or set CORTICO_DEVICE_HANDS_DIR',
    }),
  ];

  const ok = nodeOk && gitOk && swarmOk;
  return {
    ok,
    status: ok ? 'PASS' : 'FAIL',
    platform: process.platform,
    arch: process.arch,
    checks,
    optionalPackages,
    warnings,
  };
}
