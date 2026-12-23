import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSelfEvoHook, loadGroundTruthContracts } from '../packages/cortico-self-evo/src/index.mjs';
import { SelfMemPersona, createSelfMemHttpServer } from '../packages/cortico-self-mem/src/index.mjs';
import { initSwarm } from '../packages/cortico-swarm-cli/src/index.mjs';
import hotChangeWorldDef from '../packages/cortico-world-hot-change/src/world.mjs';
import peerWorldDef from '../packages/cortico-world-peer-stream/src/world.mjs';
import wseWorldDef from '../packages/cortico-world-self-evolution/src/world.mjs';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS_DIR, '..');

async function findFreePortBlock() {
  const isFree = (port) => new Promise((resolvePort) => {
    const srv = createNetServer();
    srv.unref();
    srv.once('error', () => resolvePort(false));
    srv.once('listening', () => srv.close(() => resolvePort(true)));
    srv.listen(port, '127.0.0.1');
  });
  for (let i = 0; i < 40; i += 1) {
    const base = 19000 + Math.floor(Math.random() * 20000);
    const checks = await Promise.all([0, 10, 11, 21, 22, 31, 32].map((off) => isFree(base + off)));
    if (checks.every(Boolean)) return base;
  }
  throw new Error('Unable to allocate free loopback port block');
}

function createMockWorldHost() {
  const pushed = [];
  return {
    pushed,
    async pushEvent(event, opts) {
      const rec = { cursor: pushed.length + 1, ...event };
      pushed.push({ event: rec, opts });
      return rec;
    },
    log: {
      info() {},
      warn() {},
      error() {},
    },
  };
}

test('cross-package contract: cortico-swarm init default config is seamlessly consumed by all 5 core packages', async (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), 'swarm-xpkg-contract-'));
  const cleanupStack = [];
  t.after(async () => {
    while (cleanupStack.length > 0) {
      const fn = cleanupStack.pop();
      try { await fn(); } catch {}
    }
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const swarmDir = join(workRoot, 'swarm');
  const unrelatedCwd = join(workRoot, 'unrelated-cwd');
  mkdirSync(unrelatedCwd, { recursive: true });

  const basePort = await findFreePortBlock();
  initSwarm({ dir: swarmDir, basePort, workers: 2, cwd: workRoot });

  const swarmCfg = JSON.parse(readFileSync(join(swarmDir, 'swarm.json'), 'utf8'));
  const flagshipBotDir = join(swarmDir, 'byok', 'deployments', 'flagship');
  const workerABotDir = join(swarmDir, 'byok', 'deployments', 'worker-a');
  const flagshipCfg = JSON.parse(readFileSync(join(flagshipBotDir, 'config.json'), 'utf8'));
  const workerACfg = JSON.parse(readFileSync(join(workerABotDir, 'config.json'), 'utf8'));

  const memToken = readFileSync(join(swarmDir, swarmCfg.selfMem.tokenFile), 'utf8').trim();
  const peerToken = readFileSync(join(swarmDir, swarmCfg.workers[0].tokenFile), 'utf8').trim();
  const callbackToken = 'xpkg-cb-token-from-env';

  t.mock.property(process, 'env', {
    ...process.env,
    [flagshipCfg.selfMem.tokenEnv]: memToken,
    PEER_STREAM_TOKEN: peerToken,
    PEER_CALLBACK_TOKEN: callbackToken,
  });
  t.mock.method(process, 'cwd', () => unrelatedCwd);

  // 1. cortico-self-mem consumes flagship (allowSelfPatch: true) & worker-a (allowSelfPatch: false) + tokenEnv
  const memSrv = createSelfMemHttpServer({
    dataDir: join(swarmDir, 'byok', 'self-mem'),
    token: memToken,
    ledgerMode: 'wal',
  });
  cleanupStack.push(() => memSrv.close());
  await memSrv.listen(swarmCfg.selfMem.port, swarmCfg.selfMem.host);

  const flagshipMemData = join(flagshipBotDir, flagshipCfg.paths.data);
  const workerAMemData = join(workerABotDir, workerACfg.paths.data);
  mkdirSync(flagshipMemData, { recursive: true });
  mkdirSync(workerAMemData, { recursive: true });

  const flagshipPersona = new SelfMemPersona({
    rootDir: flagshipBotDir,
    dataDir: flagshipMemData,
    config: flagshipCfg,
  });
  cleanupStack.push(() => flagshipPersona.dispose());
  assert.equal(flagshipPersona.allowSelfPatch, true);
  assert.equal(flagshipPersona.tools().some((d) => d.name === 'self_memory_patch'), true);
  const flagshipSegs = await flagshipPersona.systemSegments({});
  assert.ok(flagshipSegs.some((s) => s.sourceKey === 'selfMem.canvas'));

  const workerPersona = new SelfMemPersona({
    rootDir: workerABotDir,
    dataDir: workerAMemData,
    config: workerACfg,
  });
  cleanupStack.push(() => workerPersona.dispose());
  assert.equal(workerPersona.allowSelfPatch, false);
  assert.equal(workerPersona.tools().some((d) => d.name === 'self_memory_patch'), false);
  const workerSegs = await workerPersona.systemSegments({});
  assert.ok(workerSegs.some((s) => s.sourceKey === 'selfMem.canvas'));

  // 2. cortico-world-self-evolution resolves worker-a relative root="." & stateDir="data/wse-state" against botDir
  const wseWorld = wseWorldDef.create({
    cfg: workerACfg.worlds.workspace,
    botDir: workerABotDir,
    dataDir: join(workerABotDir, workerACfg.paths.data),
  });
  cleanupStack.push(() => wseWorld.stop());
  await wseWorld.start(createMockWorldHost());
  assert.equal(wseWorld.config.rootDir, resolve(workerABotDir));
  assert.equal(wseWorld.config.stateDir, resolve(workerABotDir, 'data', 'wse-state'));

  const wseTools = new Map(wseWorld.tools().map((tool) => [tool.name, tool]));
  await wseTools.get('workspace_write').handler({ path: 'probe.txt', text: 'xpkg-ok\n' });
  const readOut = await wseTools.get('workspace_read').handler({ paths: ['probe.txt'] });
  assert.match(readOut, /xpkg-ok/);
  assert.equal(existsSync(join(workerABotDir, 'probe.txt')), true);
  assert.equal(existsSync(join(unrelatedCwd, 'probe.txt')), false);

  // 3. cortico-world-peer-stream consumes worker-a peer-stream config & resolves callbackToken from env without ctx.secret
  const peerWorld = peerWorldDef.create({
    cfg: workerACfg.worlds['peer-stream'],
    botDir: workerABotDir,
    dataDir: join(workerABotDir, workerACfg.paths.data),
  });
  cleanupStack.push(() => peerWorld.stop());
  await peerWorld.start(createMockWorldHost());
  assert.equal(peerWorld.settings.inboundToken, peerToken);
  assert.equal(peerWorld.settings.callbackToken, callbackToken);

  // 4. cortico-world-hot-change + cortico-self-evo interoperate seamlessly on world_hot_change & ERR_WORLD_NOT_MOUNTED
  const hotWorld = hotChangeWorldDef.create({
    cfg: {
      ...hotChangeWorldDef.defaults(),
      enabled: true,
      defaultTtlMs: 30_000,
      registry: [
        {
          id: 'sample-dyn',
          toolNames: ['dyn_ping'],
          ttlMs: 30_000,
          create: () => ({
            id: 'sample-dyn',
            envPromptVars: () => ({}),
            tools: () => [
              {
                name: 'dyn_ping',
                description: 'Ping dynamic sample world.',
                parameters: { type: 'object', properties: {} },
                handler: async () => 'pong-xpkg',
              },
            ],
            async start() {},
            async stop() {},
          }),
        },
      ],
    },
    botDir: flagshipBotDir,
    dataDir: flagshipMemData,
  });
  cleanupStack.push(() => hotWorld.stop());
  await hotWorld.start(createMockWorldHost());
  const hotTool = hotWorld.tools().find((tool) => tool.name === 'world_hot_change');
  assert.ok(hotTool);

  const contracts = await loadGroundTruthContracts();
  assert.equal(contracts.tools.has('world_hot_change'), true);

  const evoHook = createSelfEvoHook({
    mode: 'active',
    maxTokensPerSession: flagshipCfg.selfEvo.maxTokensPerSession,
    maxCardsPerRound: flagshipCfg.selfEvo.maxCardsPerRound,
    dbPath: join(workRoot, 'self-evo.sqlite'),
    telemetryPath: join(workRoot, 'self-evo.jsonl'),
  });
  cleanupStack.push(() => evoHook.close());

  // Unmounted call yields ERR_WORLD_NOT_MOUNTED, which triggers world-operator-mount-discipline in SelfEvoHook
  const unmountedRes = await hotTool.handler({ action: 'call', id: 'sample-dyn', tool: 'dyn_ping', args: {} });
  assert.equal(unmountedRes.failed, true);
  const afterRes = evoHook.afterTool({
    sessionId: 'xpkg-sess',
    tool: 'world_hot_change',
    args: { action: 'call', id: 'sample-dyn', tool: 'dyn_ping', args: {} },
    receipt: unmountedRes.text,
    failed: true,
  });
  assert.equal(afterRes.errCode, 'ERR_WORLD_NOT_MOUNTED');

  const beforeRes = evoHook.beforeRequest({
    outbound: [
      { version: 2, item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'SYS' }] }, context: {} },
      { version: 2, item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] }, context: {} },
    ],
    sessionId: 'xpkg-sess',
    spec: { model: 'gpt-4.1', contextWindow: 200_000 },
    activeTools: ['world_hot_change', 'workspace_read', 'workspace_edit', 'peer_report'],
    estTokens: 15_000,
    round: 2,
  });
  assert.equal(beforeRes.mutated, true);
  assert.ok(beforeRes.tailText.includes('world-operator-mount-discipline'));

  // Mount with explicit ttlMs=5000, call dyn_ping, and verify ttlMs=5000 is preserved (not reset to 30000)
  const mountRes = JSON.parse(await hotTool.handler({ action: 'mount', id: 'sample-dyn', ttlMs: 5000 }));
  assert.equal(mountRes.ok, true);
  const callRes = JSON.parse(await hotTool.handler({ action: 'call', id: 'sample-dyn', tool: 'dyn_ping', args: {} }));
  assert.equal(callRes.ok, true);
  assert.equal(callRes.output, 'pong-xpkg');
  const statusRes = JSON.parse(await hotTool.handler({ action: 'status' }));
  assert.equal(statusRes.mounted[0].ttlMs, 5000);
  const unmountRes = JSON.parse(await hotTool.handler({ action: 'unmount', id: 'sample-dyn' }));
  assert.equal(unmountRes.unmounted, true);

  // Confirm repo root stays clean
  assert.equal(existsSync(join(REPO_ROOT, 'probe.txt')), false);
});

test('monorepo package contract: all 6 packages export ./package.json via createRequire and expose executable bin targets', (t) => {
  const packagesDir = join(REPO_ROOT, 'packages');
  // Validate only the six swarm packages. A host may also ship unrelated Worlds.
  const required = [
    'cortico-self-evo', 'cortico-self-mem', 'cortico-swarm-cli',
    'cortico-world-hot-change', 'cortico-world-peer-stream', 'cortico-world-self-evolution',
  ];
  const pkgDirs = readdirSync(packagesDir, { withFileTypes: true })
    .filter((d) => required.includes(d.name))
    .filter((d) => d.isDirectory() && existsSync(join(packagesDir, d.name, 'package.json')))
    .map((d) => d.name)
    .sort();

  assert.deepEqual(pkgDirs, required);

  const consumerDir = mkdtempSync(join(tmpdir(), 'swarm-pkg-exports-'));
  const nmDir = join(consumerDir, 'node_modules');
  mkdirSync(nmDir, { recursive: true });
  t.after(() => {
    rmSync(consumerDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const requireFromConsumer = createRequire(join(consumerDir, 'probe.mjs'));

  for (const dirName of pkgDirs) {
    const pkgRoot = join(packagesDir, dirName);
    const pkgJsonPath = join(pkgRoot, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    assert.ok(pkg.name, `missing package name in ${pkgJsonPath}`);

    const exportsField = pkg.exports;
    assert.equal(
      typeof exportsField === 'object' && exportsField !== null && !Array.isArray(exportsField),
      true,
      `${pkg.name} exports must be an object map`,
    );
    assert.equal(
      exportsField['./package.json'],
      './package.json',
      `${pkg.name} exports must expose "./package.json": "./package.json"`,
    );

    symlinkSync(pkgRoot, join(nmDir, pkg.name), process.platform === 'win32' ? 'junction' : 'dir');
    const resolvedPkgJson = requireFromConsumer.resolve(`${pkg.name}/package.json`);
    assert.equal(
      realpathSync(resolvedPkgJson),
      realpathSync(pkgJsonPath),
      `${pkg.name}/package.json must resolve via createRequire to package manifest`,
    );

    const binMap = typeof pkg.bin === 'string'
      ? { [pkg.name]: pkg.bin }
      : (pkg.bin && typeof pkg.bin === 'object' ? pkg.bin : {});
    for (const [binName, relTarget] of Object.entries(binMap)) {
      const binAbs = resolve(pkgRoot, relTarget);
      assert.equal(existsSync(binAbs), true, `${pkg.name} bin "${binName}" missing: ${relTarget}`);
      const st = statSync(binAbs);
      assert.equal(st.isFile(), true, `${pkg.name} bin "${binName}" must be a file: ${relTarget}`);
      if (process.platform !== 'win32') {
        assert.notEqual(
          st.mode & 0o111,
          0,
          `${pkg.name} bin "${binName}" (${relTarget}) must have executable bit (mode=0${(st.mode & 0o777).toString(8)})`,
        );
      }
    }
  }
});
