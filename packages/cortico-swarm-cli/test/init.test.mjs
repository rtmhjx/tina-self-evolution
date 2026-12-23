import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_WORKER_ROUNDS,
  initSwarm,
  validateBuiltInPresets,
  validateSwarmConfig,
  windowsAclHint,
} from '../src/index.mjs';
import { createCleanup } from './_helpers.mjs';

test('init scaffolds privacy-free 1-flagship-2-workers directory with 0600 tokens and security guardrails', (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-init-');
  const swarmDir = join(root, 'fleet');

  const presetCheck = validateBuiltInPresets();
  assert.equal(presetCheck.ok, true);

  const res = initSwarm({ dir: swarmDir, basePort: 14500 });
  assert.equal(res.ok, true);
  assert.equal(res.totalNodes, 3);
  assert.equal(res.workerCount, 2);
  assert.equal(res.bindHost, '127.0.0.1');

  const swarmJsonRaw = readFileSync(join(swarmDir, 'swarm.json'), 'utf8');
  const workersJsonRaw = readFileSync(join(swarmDir, 'workers.json'), 'utf8');
  const swarmCfg = JSON.parse(swarmJsonRaw);
  const workersCfg = JSON.parse(workersJsonRaw);

  assert.equal(validateSwarmConfig(swarmCfg).ok, true);
  assert.equal(swarmCfg.bindHost, '127.0.0.1');
  assert.equal(swarmCfg.concurrencyLimit, 3);
  assert.equal(swarmCfg.workers.length, 2);
  assert.deepEqual(swarmCfg.placeholderApiKeyEnvs, ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY']);

  for (const w of swarmCfg.workers) {
    assert.equal(w.allowSelfPatch, false);
    assert.deepEqual(w.rounds, DEFAULT_WORKER_ROUNDS);
    assert.equal(w.host, '127.0.0.1');
    assert.ok(w.url.startsWith('http://127.0.0.1:'));
  }

  for (const entry of Object.values(workersCfg.workers)) {
    assert.equal(entry.allowSelfPatch, false);
    assert.deepEqual(entry.rounds, DEFAULT_WORKER_ROUNDS);
    assert.equal(entry.tokenFile, '.secrets/peer-stream.token');
  }

  // Ensure generated configs never leak host temp paths or real credentials.
  assert.equal(swarmJsonRaw.includes(root), false);
  assert.equal(workersJsonRaw.includes(root), false);

  for (const tokName of ['peer-stream.token', 'self-mem.token']) {
    const tokPath = join(swarmDir, '.secrets', tokName);
    assert.equal(existsSync(tokPath), true);
    const token = readFileSync(tokPath, 'utf8').trim();
    assert.match(token, /^[a-f0-9]{64}$/);
    if (process.platform !== 'win32') {
      const mode = statSync(tokPath).mode & 0o777;
      assert.equal(mode, 0o600, `${tokName} must have mode 0600, got 0${mode.toString(8)}`);
    }
    assert.match(windowsAclHint(tokPath), /icacls/i);
  }

  assert.equal(existsSync(join(swarmDir, 'presets', 'swarm.1-flagship-2-workers.json')), true);
  assert.equal(existsSync(join(swarmDir, 'byok', 'deployments', 'worker-a', 'config.json')), true);
  const byokWorker = JSON.parse(readFileSync(join(swarmDir, 'byok', 'deployments', 'worker-a', 'config.json'), 'utf8'));
  assert.equal(byokWorker.selfMem.allowSelfPatch, false);
  assert.deepEqual(byokWorker.selfMem.rounds, DEFAULT_WORKER_ROUNDS);
});

test('init blocks >3 concurrent nodes unless --allow-large-fleet is passed and requires --force on re-init', (t) => {
  const cleanup = createCleanup(t);
  const root = cleanup.tempDir('swarm-guard-');
  const swarmDir = join(root, 'fleet');

  assert.throws(
    () => initSwarm({ dir: swarmDir, workers: 3 }),
    (err) => err.code === 'FLEET_LIMIT_EXCEEDED' && /--allow-large-fleet/.test(err.message),
  );

  const large = initSwarm({ dir: swarmDir, workers: 4, allowLargeFleet: true, basePort: 14700 });
  assert.equal(large.ok, true);
  assert.equal(large.totalNodes, 5);
  assert.equal(large.workerCount, 4);

  assert.throws(
    () => initSwarm({ dir: swarmDir, workers: 2 }),
    (err) => err.code === 'ALREADY_INITIALIZED' && /--force/.test(err.message),
  );

  const beforeTok = readFileSync(join(swarmDir, '.secrets', 'peer-stream.token'), 'utf8').trim();
  const forced = initSwarm({ dir: swarmDir, workers: 2, force: true, basePort: 14800 });
  assert.equal(forced.totalNodes, 3);
  const afterTok = readFileSync(join(swarmDir, '.secrets', 'peer-stream.token'), 'utf8').trim();
  assert.notEqual(beforeTok, afterTok);
});
