import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import {
  DEFAULT_ROUNDS, DEFAULT_WORKER_ROUNDS, buildByokLaunchPlan, collectBoardSnapshot,
  downSwarm, initSwarm, loadPreset, loadSwarmConfig, renderBoardHtml,
  resolveReasoning, resolveRounds, serviceEnv, statusSwarm, upSwarm, validateSwarmConfig,
} from '../src/index.mjs';
import { createCleanup, findFreeBasePort } from './_helpers.mjs';

const cli = fileURLToPath(new URL('../bin/cortico-swarm.mjs', import.meta.url));
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, JSON.stringify(value), 'utf8');

function fixture(t, customize, options = {}) {
  const root = createCleanup(t).tempDir('swarm-options-');
  const dir = join(root, 'fleet');
  const preset = join(root, 'custom.json');
  const template = loadPreset();
  delete template._presetPath;
  customize?.(template);
  write(preset, template);
  const result = initSwarm({ dir, preset, ...options });
  const file = join(dir, 'swarm.json');
  return { dir, result, file, cfg: read(file) };
}

test('local services keep OS startup fields and a private home, without ambient keys', () => {
  const env = serviceEnv('local-home', {
    Path: 'example-path', TMPDIR: 'local-temp', LANG: 'C', HOME: 'operator', USERPROFILE: 'operator',
    NODE_OPTIONS: '--trace-warnings', OPENAI_API_KEY: 'placeholder', SELF_MEM_TOKEN: 'placeholder',
    PEER_STREAM_TOKEN: 'placeholder', CUSTOM_SECRET: 'placeholder',
  });
  assert.equal(env.Path, 'example-path');
  assert.equal(env.TMPDIR, 'local-temp');
  assert.equal(env.HOME, 'local-home');
  assert.equal(env.USERPROFILE, 'local-home');
  assert.equal('NODE_OPTIONS' in env, false);
  assert.equal(JSON.stringify(env).includes('placeholder'), false);
});

test('no default reminder or stop, with independent overrides and no legacy ceiling', (t) => {
  const { cfg, result } = fixture(t);
  assert.deepEqual(DEFAULT_ROUNDS, { soft: 0, hard: 0 });
  assert.equal(DEFAULT_WORKER_ROUNDS, DEFAULT_ROUNDS);
  for (const node of [cfg.flagship, ...cfg.workers, result.flagship, ...result.workers]) {
    assert.deepEqual(node.rounds, DEFAULT_ROUNDS);
    assert.equal('thinking' in node || 'reasoningEffort' in node, false);
  }
  assert.deepEqual(resolveRounds(), DEFAULT_ROUNDS);
  assert.deepEqual(resolveRounds({ soft: 76 }), { soft: 76, hard: 0 });
  assert.deepEqual(resolveRounds({ hard: 125 }), { soft: 0, hard: 125 });
  assert.deepEqual(resolveRounds({ soft: 24, hard: 30 }), { soft: 24, hard: 30 });
  assert.deepEqual(resolveRounds({ soft: 501, hard: 501 }), { soft: 501, hard: 501 });

  for (const node of [cfg.flagship, ...cfg.workers]) {
    for (const bad of [null, [], 0, { soft: null }, { hard: '2' }, { hard: -1 }, { soft: 2.5 },
      { soft: 7, hard: 6 }, { soft: NaN }, { hard: Infinity }, { hard: 2 ** 53 }]) {
      node.rounds = bad;
      const { ok, errors } = validateSwarmConfig(cfg);
      assert.equal(ok, false);
      assert.match(errors.join(), /rounds/);
    }
    delete node.rounds;
    assert.equal(validateSwarmConfig(cfg).ok, true);
    assert.equal('rounds' in node, false, 'validation leaves original config intact');
  }
});

test('reasoning follows provider-specific tiers and never forces a tier on unsupported endpoints', (t) => {
  assert.deepEqual(resolveReasoning(), {});
  assert.deepEqual(resolveReasoning({ thinking: true }), { thinking: true });
  const tier = 'native/v2-experimental';
  assert.deepEqual(resolveReasoning({ reasoningEffort: tier }), { thinking: true, reasoningEffort: tier });
  assert.deepEqual(resolveReasoning({ thinking: false, reasoningEffort: tier }), { thinking: false });
  assert.equal(resolveReasoning({ reasoningEffort: 'x'.repeat(64) }).reasoningEffort.length, 64);
  const { cfg } = fixture(t);
  for (const node of [cfg.flagship, ...cfg.workers]) {
    for (const invalid of [null, '', 10, false, 'x\ty', 'high\n', 'a b', 'a\u0000b', 'x'.repeat(65)]) {
      node.reasoningEffort = invalid;
      assert.equal(validateSwarmConfig(cfg).ok, false);
    }
    delete node.reasoningEffort;
    node.thinking = 'false';
    assert.equal(validateSwarmConfig(cfg).ok, false);
    delete node.thinking;
    assert.equal(validateSwarmConfig(cfg).ok, true);
  }
});

test('custom settings reach both deployments and BYOK plan, including legacy aliases', (t) => {
  const { dir, cfg, result } = fixture(t, (p) => {
    Object.assign(p.flagship, { rounds: { soft: 101, hard: 150 }, reasoningEffort: 'native-high', allowSelfPatch: false });
    p.security.workerRounds = { soft: 24, hard: 30 };
    Object.assign(p.workerTemplates[0], { rounds: { hard: 0 }, thinking: false, reasoningEffort: 'unused' });
    delete p.workerTemplates[1].rounds;
    p.workerTemplates[1].selfEvoMode = 'off';
    p.selfEvo.maxTokensPerSession = null;
    p.selfEvo.maxCardsPerRound = 0;
  });
  const plan = buildByokLaunchPlan({ swarmDir: dir, cfg });
  const registry = Object.values(read(join(dir, 'workers.json')).workers);
  const nodes = [cfg.flagship, ...cfg.workers];
  const expected = [{ soft: 101, hard: 150 }, { soft: 24, hard: 0 }, { soft: 24, hard: 30 }];
  const reasoning = [{ thinking: true, reasoningEffort: 'native-high' }, { thinking: false }, {}];
  for (const [idx, node] of nodes.entries()) {
    const deployment = read(join(dir, 'byok', 'deployments', node.id, 'config.json'));
    const planned = plan.nodes.find((n) => n.id === node.id);
    const evo = { mode: ['active', 'shadow', 'off'][idx], maxTokensPerSession: null, maxCardsPerRound: 0 };
    assert.deepEqual(deployment.selfEvo, evo);
    assert.deepEqual(planned.selfEvo, evo);
    assert.equal(planned.selfEvoMode, evo.mode);
    assert.equal(deployment.selfMem.allowSelfPatch, false);
    assert.deepEqual(deployment.selfMem.rounds, expected[idx]);
    assert.deepEqual(deployment.loop, { softCap: expected[idx].soft, hardCap: expected[idx].hard });
    const entries = [node, idx ? result.workers[idx - 1] : result.flagship, deployment, planned];
    if (idx) entries.push(registry.find((n) => n.id === node.id));
    for (const copy of entries) {
      assert.deepEqual(copy.rounds, expected[idx]);
      for (const key of ['thinking', 'reasoningEffort']) {
        assert.equal(copy[key], reasoning[idx][key]);
        assert.equal(key in copy, key in reasoning[idx]);
      }
    }
  }
});

test('invalid presets fail before creating tokens, manifests or deployment files', (t) => {
  const root = createCleanup(t).tempDir('swarm-invalid-');
  const preset = join(root, 'preset.json');
  const dir = join(root, 'fleet');
  const p = loadPreset();
  p.flagship.rounds = { soft: -1 };
  write(preset, p);
  assert.throws(() => initSwarm({ dir, preset }), { code: 'INVALID_ROUNDS' });
  delete p.flagship.rounds;
  p.workerTemplates[0].reasoningEffort = 'not a tier';
  write(preset, p);
  assert.throws(() => initSwarm({ dir, preset }), { code: 'INVALID_REASONING' });
  delete p.workerTemplates[0].reasoningEffort;
  // The untouched preset copy also contains unused templates.
  p.workerTemplates.push({ model: 'sk-' + 'x'.repeat(40) });
  write(preset, p);
  assert.throws(() => initSwarm({ dir, preset }), { code: 'INVALID_PRESET' });
  assert.equal(existsSync(dir), false);
});

test('loading a legacy or partial file normalizes in memory, and disabled Self-Evo stays off', async (t) => {
  const { dir, file, cfg } = fixture(t, (p) => { p.selfEvo.enabled = false; });
  cfg.flagship.rounds = { soft: 48, hard: 64 };
  cfg.flagship.reasoningEffort = 'custom';
  cfg.workers[0].rounds = { soft: 24, hard: 30 };
  Object.assign(cfg.workers[0], { thinking: false, reasoningEffort: 'ignored' });
  cfg.workers[1].rounds = { hard: 75 };
  write(file, cfg);
  const loaded = loadSwarmConfig(dir);
  assert.equal(loaded.flagship.thinking, true);
  assert.equal('reasoningEffort' in loaded.workers[0], false);
  assert.deepEqual(loaded.workers[1].rounds, { soft: 0, hard: 75 });
  const board = await collectBoardSnapshot({ dir });
  for (const node of board.fleet) {
    const deployment = read(join(dir, 'byok', 'deployments', node.id, 'config.json'));
    assert.deepEqual(deployment.rounds, DEFAULT_ROUNDS, 'a read cannot rewrite an existing deployment');
    assert.equal(deployment.selfEvo.mode, 'off');
    assert.equal(node.selfEvoMode, 'off');
    assert.equal(node.roundsSource, 'config');
  }
  assert.equal(board.swarm.workerRoundsMixed, true);
  assert.deepEqual(read(file), cfg);
  assert.equal(validateSwarmConfig({ ...cfg, bindHost: '0.0.0.0' }).ok, false);
  assert.equal(validateSwarmConfig({ ...cfg, selfEvo: { maxCardsPerRound: -1 } }).ok, false);
  assert.equal(validateSwarmConfig({ ...cfg, selfEvo: { maxTokensPerSession: '200' } }).ok, false);
  cfg.workers[0].allowSelfPatch = true;
  assert.equal(validateSwarmConfig(cfg).ok, false);
});

// Run the real polling script once with an in-memory DOM and a known snapshot.
// This checks the second render, which previously formatted limits separately.
async function pollBoard(html, snapshot) {
  class Element {
    nodeType = 1;
    style = {};
    textContent = '';
    children = [];
    addEventListener() {}
    appendChild(node) { this.children.push(node); }
    replaceChildren(...nodes) { this.children = nodes; }
    text() { return [this.textContent, ...this.children.map((n) => n.text())].join(' '); }
  }
  const roots = {};
  let nextPoll;
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { createElement: () => new Element(), getElementById: (id) => roots[id] ??= new Element() },
    fetch: async () => ({ ok: true, json: async () => snapshot }),
    setTimeout: (fn) => { nextPoll = fn; },
  }, { timeout: 1000 });
  await nextPoll();
  assert.equal(roots['error-banner'].textContent, '');
  return roots['overview-root'].text() + ' ' + roots['fleet-body'].text();
}

test('mock, status, board and polling separate startup settings from edits until restart', async (t) => {
  const { dir, file, cfg } = fixture(t, (p) => {
    p.flagship.rounds = { soft: 61, hard: 0 };
    p.workerTemplates[0].rounds = { soft: 0, hard: 143 };
    p.workerTemplates[1].rounds = { soft: 24, hard: 30 };
  }, { basePort: await findFreeBasePort() });
  createCleanup(t).defer(() => downSwarm({ dir }));
  const humanStatus = () => execFileSync(process.execPath, [cli, 'status', '--dir', dir], { encoding: 'utf8' });
  assert.match(humanStatus(), /worker-a rounds soft unset \/ hard 143 \(config\)/);
  const started = await upSwarm({ dir });
  const status = await statusSwarm({ dir });
  for (const item of [cfg.flagship, ...cfg.workers]) {
    const current = status.nodes.find((n) => n.id === item.id);
    assert.deepEqual(started.services[item.id].rounds, item.rounds);
    assert.deepEqual(current.live.rounds, item.rounds);
    assert.deepEqual(current.rounds, item.rounds);
    assert.equal(current.roundsSource, 'live');
  }
  cfg.workers[0].rounds = { soft: 33, hard: 35 };
  write(file, cfg);
  const drift = /soft unset \/ hard 143 \(live\) · config soft 33 \/ hard 35/;
  assert.match(humanStatus(), drift);
  const snapshot = await collectBoardSnapshot({ dir });
  assert.equal(snapshot.swarm.workerRounds, null);
  assert.equal(snapshot.swarm.workerRoundsMixed, true);
  const html = renderBoardHtml({ snapshot });
  for (const output of [html.split('<script>')[0], await pollBoard(html, snapshot)]) {
    assert.match(output, drift);
    assert.match(output, /worker rounds vary by node/);
  }
  const probe = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, rounds: { soft: 15 } }));
  try {
    const fallback = (await statusSwarm({ dir })).nodes.find((n) => n.id === 'worker-a');
    assert.equal(fallback.roundsSource, 'startup');
    assert.deepEqual(fallback.rounds, { soft: 0, hard: 143 });
  } finally {
    probe.mock.restore();
  }

  await downSwarm({ dir });
  await upSwarm({ dir });
  const restarted = (await statusSwarm({ dir })).nodes.find((n) => n.id === 'worker-a');
  assert.deepEqual(restarted.rounds, cfg.workers[0].rounds);
  assert.equal(restarted.roundsSource, 'live');
});
