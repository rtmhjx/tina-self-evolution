import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertValidWorkerId, checkPrivateFileMode, loadSwarmConfig, resolveReasoning, resolveRounds, resolveSelfEvo, swarmError } from 'cortico-swarm-cli';
import { atomicWriteJson } from 'cortico-swarm-cli/platform';

export const HOST = '127.0.0.1';
export const RUNTIME = 'tina-core';
export const url = (port) => 'http://' + HOST + ':' + port;
export const runWorkspace = (home, run) => join(home, 'data', 'sessions', run, 'workspace');
export const stopFile = (root, run) => join(root, '.runtime', 'stop-' + run);

export { serviceEnv } from 'cortico-swarm-cli';

export function token(root, name) {
  const file = join(root, '.secrets', name + '.token');
  if (!existsSync(file) || !lstatSync(file).isFile() || !checkPrivateFileMode(file).ok) {
    throw swarmError('INSECURE_OR_MISSING_TOKEN', 'Check the private ' + name + ' token created by swarm init.');
  }
  const value = readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw swarmError('INVALID_TOKEN', 'Expected a 32-byte ' + name + ' token from swarm init.');
  }
  return value;
}

function privateDir(root, path) {
  const dir = join(root, path);
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) {
    throw swarmError('INVALID_DIRECTORY', path + ' must be a local directory.');
  }
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return dir;
}

function checkPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw swarmError('INVALID_PORT', 'Invalid local port.');
  return port;
}

export function topology(root) {
  const cfg = loadSwarmConfig(root);
  if (cfg.flagship?.id !== 'flagship' || !cfg.selfMem?.enabled || cfg.bindHost !== HOST) {
    throw swarmError('INVALID_SWARM_CONFIG', 'Tina requires a flagship, shared SelfMem and 127.0.0.1.');
  }
  const nodes = [cfg.flagship, ...cfg.workers].map((item, index) => {
    const id = assertValidWorkerId(item.id);
    const role = index === 0 ? 'flagship' : 'worker';
    if (index && !/^worker-[a-z0-9-]+$/.test(id)) throw swarmError('INVALID_WORKER_ID', 'Expected worker-<id>.');
    const port = checkPort(index ? item.peerPort : item.callbackPort);
    if (item.host !== HOST || item.url !== url(port)) throw swarmError('INVALID_NODE', 'Invalid local address for ' + id);
    if (index && item.strictFence !== undefined && typeof item.strictFence !== 'boolean') {
      throw swarmError('INVALID_NODE', 'strictFence for ' + id + ' must be true or false.');
    }
    return {
      ...(index ? { strictFence: item.strictFence === true } : {}),
      id, role, port, url: url(port), aliases: item.aliases ?? [], model: item.model, provider: item.provider,
      rounds: resolveRounds(item.rounds),
      spec: { thinking: false, ...resolveReasoning(item) },
      selfEvo: resolveSelfEvo(cfg, item),
    };
  });
  const memPort = checkPort(cfg.selfMem.port);
  if (new Set([memPort, ...nodes.map(n => n.port)]).size !== nodes.length + 1
    || cfg.selfMem.url !== url(memPort) || cfg.selfMem.host !== HOST
    || cfg.flagship.callbackUrl !== nodes[0].url + '/v1/messages') {
    throw swarmError('INVALID_SWARM_CONFIG', 'Local services require distinct ports and matching loopback URLs.');
  }
  const memory = { id: 'self-mem', role: 'self-mem', port: memPort, url: url(memPort) };
  return { cfg, nodes, memory };
}

// Never attach an ambient provider key to an address taken from a project file.
const services = {
  'openai-compatible': ['https://api.openai.com/v1', 'OPENAI_API_KEY', 'responses'],
  deepseek: ['https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY', 'chat'],
  gemini: ['https://generativelanguage.googleapis.com/v1beta', 'GEMINI_API_KEY', 'gemini'],
};

export function prepare(root, { modelUrl, model, ttlSec = 900 }) {
  const { cfg, memory, nodes } = topology(root);
  if (!Number.isInteger(ttlSec) || ttlSec < 5 || ttlSec > 86400) {
    throw swarmError('INVALID_ARGS', '--ttl-sec must be between 5 and 86400.');
  }
  if (modelUrl !== undefined) {
    const endpoint = URL.parse(modelUrl);
    if (!endpoint || endpoint.protocol !== 'http:' || endpoint.hostname !== HOST || endpoint.username
      || endpoint.password || endpoint.search || endpoint.hash || !endpoint.port) {
      throw swarmError('INVALID_MODEL_URL', 'Use http://127.0.0.1:<port>/v1 for a local Responses endpoint.');
    }
    modelUrl = endpoint.href.replace(/\/+$/, '');
  }
  privateDir(root, '.runtime');
  privateDir(root, '.secrets');
  const byok = privateDir(root, 'byok');
  const ignore = join(byok, '.gitignore');
  if (!existsSync(ignore)) {
    writeFileSync(ignore, '/self-mem/\n/deployments/*/data/\n/deployments/*/workspace/\n/deployments/*/providers/\n', { flag: 'wx' });
  }
  privateDir(byok, 'self-mem');
  const deployments = privateDir(byok, 'deployments');
  const missing = new Set();
  for (const node of nodes) {
    const home = privateDir(deployments, node.id);
    for (const dir of ['workspace', 'data', 'providers']) privateDir(home, dir);
    node.model = model ?? node.model;
    if (typeof node.model !== 'string' || !node.model.trim()) throw swarmError('MODEL_REQUIRED', 'Select a model.');
    if (modelUrl) {
      node.endpoint = { baseUrl: modelUrl, protocol: 'responses', local: true };
      continue;
    }
    const preset = Object.hasOwn(services, node.provider) && services[node.provider];
    if (!preset || cfg.providers?.[node.provider]?.baseUrl !== preset[0]) {
      throw swarmError('UNKNOWN_PROVIDER', 'Use a built-in provider address or an explicit local --model-url.');
    }
    const [baseUrl, keyName, protocol] = preset;
    const key = process.env[keyName]?.trim();
    if (!key) missing.add(keyName);
    node.endpoint = { baseUrl, protocol, key };
  }
  atomicWriteJson(join(byok, 'launch-plan.json'), {
    mode: 'byok', runtime: RUNTIME, ttlSec, ready: missing.size === 0, missingApiKeyEnvs: [...missing],
    nodes: [memory, ...nodes.map(({ id, role, port }) => ({ id, role, port }))],
  });
  if (missing.size) {
    throw swarmError('BYOK_PREREQUISITES_MISSING', 'Set ' + [...missing].join(', ') + ' or pass a local --model-url.');
  }
  return { root, memory, nodes, ttlSec, peerToken: token(root, 'peer-stream'), memoryToken: token(root, 'self-mem') };
}
