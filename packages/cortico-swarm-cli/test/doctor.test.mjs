import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { initSwarm, runDoctor } from '../src/index.mjs';
import { createCleanup, findFreeBasePort } from './_helpers.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(fileURLToPath(import.meta.url), '../../bin/cortico-swarm.mjs');

test('doctor passes on healthy swarm dir and diagnoses uninitialized, insecure token, schema, and port conflicts', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-doctor-');
  const missingDir = join(root, 'not-init');
  const swarmDir = join(root, 'fleet');
  const basePort = await findFreeBasePort();

  // 1. Missing / uninitialized explicit dir
  const uninit = await runDoctor({ dir: missingDir, explicitDir: true });
  assert.equal(uninit.ok, false);
  assert.equal(uninit.checks.swarmConfig.reason, 'NOT_INITIALIZED');
  assert.match(uninit.checks.swarmConfig.fix, /cortico-swarm init/);

  // 2. Healthy initialized dir
  initSwarm({ dir: swarmDir, basePort });
  const healthy = await runDoctor({ dir: swarmDir, explicitDir: true });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.status, 'PASS');
  assert.equal(healthy.checks.node.ok, true);
  assert.equal(healthy.checks.git.ok, true);
  assert.equal(healthy.checks.swarmConfig.ok, true);
  assert.equal(healthy.checks.tokens.ok, true);
  assert.equal(healthy.checks.ports.ok, true);

  // 3. Port conflict detection
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(basePort, '127.0.0.1', resolve));
  cleanup.defer(() => new Promise((resolve) => blocker.close(resolve)));

  const portBusy = await runDoctor({ dir: swarmDir, explicitDir: true });
  assert.equal(portBusy.ok, false);
  assert.equal(portBusy.checks.ports.ok, false);
  const memProbe = portBusy.checks.ports.probes.find((p) => p.name === 'self-mem');
  assert.equal(memProbe.ok, false);
  assert.equal(memProbe.state, 'occupied');
  assert.match(memProbe.fix, /--base-port/);

  // Close blocker so next check isolates token permission failure
  await new Promise((resolve) => blocker.close(resolve));

  // 4. Insecure token mode on POSIX
  const tokPath = join(swarmDir, '.secrets', 'peer-stream.token');
  if (process.platform !== 'win32') {
    chmodSync(tokPath, 0o644);
    const badPerm = await runDoctor({ dir: swarmDir, explicitDir: true });
    assert.equal(badPerm.ok, false);
    assert.equal(badPerm.checks.tokens.peerStream.ok, false);
    assert.equal(badPerm.checks.tokens.peerStream.reason, 'INSECURE_MODE');
    assert.match(badPerm.checks.tokens.peerStream.fix, /chmod 600/);
    chmodSync(tokPath, 0o600);
  }

  // 5. Security guardrail violation in swarm.json (allowSelfPatch: true or non-loopback bindHost)
  const swarmPath = join(swarmDir, 'swarm.json');
  const cfg = JSON.parse(readFileSync(swarmPath, 'utf8'));
  cfg.bindHost = '0.0.0.0';
  cfg.workers[0].allowSelfPatch = true;
  writeFileSync(swarmPath, JSON.stringify(cfg, null, 2), 'utf8');

  const badCfg = await runDoctor({ dir: swarmDir, explicitDir: true });
  assert.equal(badCfg.ok, false);
  assert.equal(badCfg.checks.swarmConfig.ok, false);
  assert.ok(badCfg.checks.swarmConfig.errors.some((e) => /NON_LOOPBACK|loopback/i.test(e)));
  assert.ok(badCfg.checks.swarmConfig.errors.some((e) => /allowSelfPatch/i.test(e)));
});

test('doctor probes optional cortico-world-device-hands across missing, CORTICO_DEVICE_HANDS_DIR env, and node_modules without failing 6-pkg deployments', async (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-doctor-dh-');
  const swarmDir = join(root, 'fleet');
  const cleanCwd = join(root, 'clean-cwd');
  mkdirSync(cleanCwd, { recursive: true });
  const basePort = await findFreeBasePort();
  initSwarm({ dir: swarmDir, basePort });

  const prevDhEnv = process.env.CORTICO_DEVICE_HANDS_DIR;
  t.after(() => {
    if (prevDhEnv === undefined) delete process.env.CORTICO_DEVICE_HANDS_DIR;
    else process.env.CORTICO_DEVICE_HANDS_DIR = prevDhEnv;
  });

  // 1. Missing (uninstalled) -> optional hint, does NOT fail 6-package standalone deployment
  delete process.env.CORTICO_DEVICE_HANDS_DIR;
  const missingDiag = await runDoctor({ dir: swarmDir, cwd: cleanCwd, explicitDir: true });
  assert.equal(missingDiag.ok, true);
  assert.equal(missingDiag.status, 'PASS');
  const missingDh = missingDiag.optionalPackages.find((p) => p.name === 'cortico-world-device-hands');
  assert.ok(missingDh);
  assert.equal(missingDh.found, false);
  assert.equal(missingDh.optional, true);
  assert.equal(missingDh.status, 'optional');
  assert.equal(missingDh.source, 'missing');
  assert.match(missingDh.hint, /optional/i);

  // Even when CORTICO_DEVICE_HANDS_DIR points to a non-existent path, doctor stays PASS
  process.env.CORTICO_DEVICE_HANDS_DIR = join(root, 'does-not-exist');
  const missingEnvDiag = await runDoctor({ dir: swarmDir, cwd: cleanCwd, explicitDir: true });
  assert.equal(missingEnvDiag.ok, true);
  const missingEnvDh = missingEnvDiag.optionalPackages.find((p) => p.name === 'cortico-world-device-hands');
  assert.equal(missingEnvDh.found, false);
  assert.equal(missingEnvDh.optional, true);
  assert.equal(missingEnvDh.status, 'optional');
  assert.equal(missingEnvDh.source, 'env:CORTICO_DEVICE_HANDS_DIR');

  // 2. CORTICO_DEVICE_HANDS_DIR points to valid cortico-world-device-hands directory
  const envPkgDir = join(root, 'custom-device-hands');
  mkdirSync(envPkgDir, { recursive: true });
  writeFileSync(
    join(envPkgDir, 'package.json'),
    JSON.stringify({ name: 'cortico-world-device-hands', version: '0.2.0', exports: { '.': './src/world.mjs' } }),
    'utf8',
  );
  process.env.CORTICO_DEVICE_HANDS_DIR = envPkgDir;
  const envDiag = await runDoctor({ dir: swarmDir, cwd: cleanCwd, explicitDir: true });
  assert.equal(envDiag.ok, true);
  const envDh = envDiag.optionalPackages.find((p) => p.name === 'cortico-world-device-hands');
  assert.equal(envDh.found, true);
  assert.equal(envDh.optional, true);
  assert.equal(envDh.source, 'env:CORTICO_DEVICE_HANDS_DIR');
  assert.equal(envDh.version, '0.2.0');

  // Verify CLI --json & human output with CORTICO_DEVICE_HANDS_DIR set
  const cliJsonRes = await execFileAsync(process.execPath, [CLI_PATH, 'doctor', '--dir', swarmDir, '--json'], {
    cwd: cleanCwd,
    env: { ...process.env, CORTICO_DEVICE_HANDS_DIR: envPkgDir },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  const cliJson = JSON.parse(cliJsonRes.stdout);
  assert.equal(cliJson.ok, true);
  assert.equal(
    cliJson.optionalPackages.find((p) => p.name === 'cortico-world-device-hands')?.source,
    'env:CORTICO_DEVICE_HANDS_DIR',
  );

  // 3. Installed in node_modules (first without ./package.json export fallback, then with ./package.json export)
  delete process.env.CORTICO_DEVICE_HANDS_DIR;
  const nmPkgDir = join(cleanCwd, 'node_modules', 'cortico-world-device-hands');
  mkdirSync(nmPkgDir, { recursive: true });
  writeFileSync(
    join(nmPkgDir, 'package.json'),
    JSON.stringify({ name: 'cortico-world-device-hands', version: '0.2.0', exports: { '.': './src/world.mjs' } }),
    'utf8',
  );
  const nmDiag = await runDoctor({ dir: swarmDir, cwd: cleanCwd, explicitDir: true });
  assert.equal(nmDiag.ok, true);
  const nmDh = nmDiag.optionalPackages.find((p) => p.name === 'cortico-world-device-hands');
  assert.equal(nmDh.found, true);
  assert.equal(nmDh.source, 'node_modules');
  assert.equal(nmDh.version, '0.2.0');

  writeFileSync(
    join(nmPkgDir, 'package.json'),
    JSON.stringify({
      name: 'cortico-world-device-hands',
      version: '0.2.0',
      exports: { '.': './src/world.mjs', './package.json': './package.json' },
    }),
    'utf8',
  );
  const nmDirectDiag = await runDoctor({ dir: swarmDir, cwd: cleanCwd, explicitDir: true });
  assert.equal(nmDirectDiag.ok, true);
  const nmDirectDh = nmDirectDiag.optionalPackages.find((p) => p.name === 'cortico-world-device-hands');
  assert.equal(nmDirectDh.found, true);
  assert.equal(nmDirectDh.source, 'node_modules');
  assert.equal(nmDirectDh.version, '0.2.0');

  // Also test human CLI output when uninstalled
  const cleanEnv = { ...process.env };
  delete cleanEnv.CORTICO_DEVICE_HANDS_DIR;
  const humanRes = await execFileAsync(process.execPath, [CLI_PATH, 'doctor', '--dir', swarmDir], {
    cwd: root,
    env: cleanEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  assert.match(humanRes.stdout, /cortico-world-device-hands: optional/);
});
