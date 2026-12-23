import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  atomicWriteJson,
  atomicWriteText,
  assertLoopbackHost,
  assertValidWorkerId,
  isWindows,
  resolveSwarmDir,
  swarmError,
  windowsAclHint,
  writePrivateFile,
} from './platform.mjs';
import {
  DEFAULT_BASE_PORT,
  DEFAULT_MAX_CONCURRENT_NODES,
  DEFAULT_PRESET_ID,
  DEFAULT_WORKER_ROUNDS,
  PLACEHOLDER_API_KEY_ENVS,
  loadPreset,
  validateSwarmConfig,
} from './schema.mjs';

function buildWorkerId(index) {
  if (index < 26) return `worker-${String.fromCharCode(97 + index)}`;
  return `worker-${index + 1}`;
}

function buildWorkerEntries(workerCount, basePort, preset) {
  const templates = Array.isArray(preset.workerTemplates) && preset.workerTemplates.length > 0
    ? preset.workerTemplates
    : [
        {
          aliases: ['a'],
          tier: 'cheap',
          provider: 'deepseek',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          model: 'deepseek-chat',
        },
        {
          aliases: ['b'],
          tier: 'cheap',
          provider: 'gemini',
          apiKeyEnv: 'GEMINI_API_KEY',
          model: 'gemini-2.5-flash',
        },
      ];

  const bindHost = assertLoopbackHost(preset.security?.bindHost || '127.0.0.1');
  const peerBase = basePort + (preset.ports?.offsets?.workerPeerBase ?? 21);
  const webBase = basePort + (preset.ports?.offsets?.workerWebBase ?? 31);
  const workers = [];

  for (let i = 0; i < workerCount; i += 1) {
    const tpl = templates[i % templates.length];
    const id = assertValidWorkerId(buildWorkerId(i));
    const peerPort = peerBase + i;
    const webPort = webBase + i;
    const aliases = i < templates.length && Array.isArray(tpl.aliases)
      ? [...new Set([id, ...tpl.aliases])]
      : [id];

    workers.push({
      id,
      aliases,
      role: 'worker',
      tier: tpl.tier || 'cheap',
      host: bindHost,
      peerPort,
      webPort,
      url: `http://${bindHost}:${peerPort}`,
      tokenFile: '.secrets/peer-stream.token',
      provider: tpl.provider || 'deepseek',
      apiKeyEnv: tpl.apiKeyEnv || 'DEEPSEEK_API_KEY',
      model: tpl.model || 'deepseek-chat',
      // Workers are strictly bounded: no self-modifying persona edits, capped round budget.
      allowSelfPatch: false,
      rounds: { ...DEFAULT_WORKER_ROUNDS },
      selfEvoMode: preset.selfEvo?.workerMode || 'shadow',
    });
  }

  return workers;
}

function buildByokConfigs({ swarmDir, swarmConfig }) {
  const byokRoot = join(swarmDir, 'byok');
  const deploymentsDir = join(byokRoot, 'deployments');
  mkdirSync(join(byokRoot, 'self-mem'), { recursive: true });

  const flagshipDir = join(deploymentsDir, 'flagship');
  mkdirSync(flagshipDir, { recursive: true });
  atomicWriteJson(join(flagshipDir, 'deployment.json'), { bot: 'cortico-self-mem' });
  atomicWriteJson(join(flagshipDir, 'config.json'), {
    displayName: 'Cortico Swarm Flagship',
    activeProvider: swarmConfig.flagship.provider,
    apiKeyEnv: swarmConfig.flagship.apiKeyEnv,
    model: swarmConfig.flagship.model,
    web: {
      host: swarmConfig.bindHost,
      port: swarmConfig.flagship.webPort,
      allowedHosts: ['localhost', '127.0.0.1'],
    },
    paths: { memory: 'workspace', data: 'data' },
    loop: {
      softCap: swarmConfig.flagship.rounds.soft,
      hardCap: swarmConfig.flagship.rounds.hard,
    },
    selfEvo: {
      mode: swarmConfig.selfEvo.flagshipMode,
      maxTokensPerSession: swarmConfig.selfEvo.maxTokensPerSession,
      maxCardsPerRound: swarmConfig.selfEvo.maxCardsPerRound,
    },
    selfMem: {
      agentId: 'flagship',
      allowSelfPatch: true,
      remoteUrl: swarmConfig.selfMem.url,
      tokenEnv: swarmConfig.selfMem.tokenEnv,
      ledgerMode: 'wal',
    },
  });

  const files = [
    'byok/deployments/flagship/deployment.json',
    'byok/deployments/flagship/config.json',
  ];

  for (const worker of swarmConfig.workers) {
    const wDir = join(deploymentsDir, worker.id);
    mkdirSync(wDir, { recursive: true });
    atomicWriteJson(join(wDir, 'deployment.json'), { bot: 'cortico-self-mem' });
    atomicWriteJson(join(wDir, 'config.json'), {
      displayName: `Cortico Swarm Worker (${worker.id})`,
      activeProvider: worker.provider,
      apiKeyEnv: worker.apiKeyEnv,
      model: worker.model,
      web: {
        host: worker.host,
        port: worker.webPort,
        allowedHosts: ['localhost', '127.0.0.1'],
      },
      paths: { memory: 'workspace', data: 'data' },
      worlds: {
        'peer-stream': {
          enabled: true,
          host: worker.host,
          port: worker.peerPort,
          tokenSecret: 'PEER_STREAM_TOKEN',
          callbackUrl: swarmConfig.flagship.callbackUrl,
          callbackTokenSecret: 'PEER_CALLBACK_TOKEN',
        },
        workspace: {
          enabled: true,
          root: '.',
          stateDir: 'data/wse-state',
        },
      },
      loop: {
        softCap: DEFAULT_WORKER_ROUNDS.soft,
        hardCap: DEFAULT_WORKER_ROUNDS.hard,
      },
      selfEvo: {
        mode: worker.selfEvoMode,
        maxTokensPerSession: swarmConfig.selfEvo.maxTokensPerSession,
        maxCardsPerRound: swarmConfig.selfEvo.maxCardsPerRound,
      },
      selfMem: {
        agentId: worker.id,
        allowSelfPatch: false,
        remoteUrl: swarmConfig.selfMem.url,
        tokenEnv: swarmConfig.selfMem.tokenEnv,
        rounds: { ...DEFAULT_WORKER_ROUNDS },
        ledgerMode: 'wal',
      },
    });
    files.push(`byok/deployments/${worker.id}/deployment.json`, `byok/deployments/${worker.id}/config.json`);
  }

  const envExample = [
    '# Copy to your runtime environment (never commit real secrets).',
    'OPENAI_API_KEY=',
    'GEMINI_API_KEY=',
    'DEEPSEEK_API_KEY=',
    'SELF_MEM_TOKEN_FILE=.secrets/self-mem.token',
    'PEER_STREAM_TOKEN_FILE=.secrets/peer-stream.token',
    '',
  ].join('\n');
  atomicWriteText(join(byokRoot, 'env.example'), envExample);
  files.push('byok/env.example');

  return files;
}

/**
 * Scaffold a privacy-free Cortico swarm configuration directory.
 *
 * @param {{
 *   dir?: string,
 *   preset?: string,
 *   workers?: number,
 *   basePort?: number,
 *   force?: boolean,
 *   allowLargeFleet?: boolean,
 *   cwd?: string,
 * }} [options]
 */
export function initSwarm({
  dir,
  preset = DEFAULT_PRESET_ID,
  workers = 2,
  basePort,
  force = false,
  allowLargeFleet = false,
  cwd = process.cwd(),
} = {}) {
  const swarmDir = resolveSwarmDir(dir, cwd);
  const presetObj = loadPreset(preset);
  const workerCount = Number(workers);

  if (!Number.isSafeInteger(workerCount) || workerCount < 1 || workerCount > 32) {
    throw swarmError('INVALID_ARGS', `--workers must be an integer between 1 and 32; got ${workers}`);
  }

  const totalNodes = 1 + workerCount;
  if (totalNodes > DEFAULT_MAX_CONCURRENT_NODES && !allowLargeFleet) {
    throw swarmError(
      'FLEET_LIMIT_EXCEEDED',
      `Default concurrency limit is <= ${DEFAULT_MAX_CONCURRENT_NODES} nodes (1 flagship + 2 workers); requested ${totalNodes} (1 flagship + ${workerCount} workers). Pass --allow-large-fleet to override.`,
    );
  }

  const effectiveBasePort = basePort !== undefined ? Number(basePort) : (presetObj.ports?.basePort ?? DEFAULT_BASE_PORT);
  if (!Number.isSafeInteger(effectiveBasePort) || effectiveBasePort < 1024 || effectiveBasePort > 65000) {
    throw swarmError('INVALID_ARGS', `--base-port must be an integer in 1024..65000; got ${basePort}`);
  }

  const swarmConfigPath = join(swarmDir, 'swarm.json');
  if (existsSync(swarmConfigPath) && !force) {
    throw swarmError(
      'ALREADY_INITIALIZED',
      `Swarm config already exists at ${swarmConfigPath}; pass --force to overwrite.`,
    );
  }

  const bindHost = assertLoopbackHost(presetObj.security?.bindHost || '127.0.0.1');
  const selfMemPort = effectiveBasePort + (presetObj.ports?.offsets?.selfMem ?? 0);
  const flagshipWebPort = effectiveBasePort + (presetObj.ports?.offsets?.flagshipWeb ?? 10);
  const flagshipCallbackPort = effectiveBasePort + (presetObj.ports?.offsets?.flagshipCallback ?? 11);

  const workerEntries = buildWorkerEntries(workerCount, effectiveBasePort, presetObj);
  const swarmConfig = {
    schemaVersion: 1,
    presetId: presetObj.presetId || DEFAULT_PRESET_ID,
    bindHost,
    requireLoopback: true,
    allowLargeFleet: Boolean(allowLargeFleet),
    concurrencyLimit: allowLargeFleet ? totalNodes : DEFAULT_MAX_CONCURRENT_NODES,
    basePort: effectiveBasePort,
    placeholderApiKeyEnvs: [...PLACEHOLDER_API_KEY_ENVS],
    paths: {
      presetsDir: 'presets',
      secretsDir: '.secrets',
      runtimeState: '.runtime/state.json',
      episodesFile: 'episodes.jsonl',
      logsDir: 'logs',
    },
    selfMem: {
      enabled: true,
      host: bindHost,
      port: selfMemPort,
      url: `http://${bindHost}:${selfMemPort}`,
      ledgerMode: 'wal',
      dataDir: 'byok/self-mem',
      tokenFile: '.secrets/self-mem.token',
      tokenEnv: 'SELF_MEM_TOKEN',
    },
    selfEvo: {
      enabled: true,
      flagshipMode: presetObj.selfEvo?.flagshipMode || 'active',
      workerMode: presetObj.selfEvo?.workerMode || 'shadow',
      maxTokensPerSession: presetObj.selfEvo?.maxTokensPerSession ?? 2400,
      maxCardsPerRound: presetObj.selfEvo?.maxCardsPerRound ?? 2,
    },
    flagship: {
      id: 'flagship',
      role: 'flagship',
      tier: presetObj.flagship?.tier || 'strong',
      host: bindHost,
      webPort: flagshipWebPort,
      callbackPort: flagshipCallbackPort,
      url: `http://${bindHost}:${flagshipCallbackPort}`,
      callbackUrl: `http://${bindHost}:${flagshipCallbackPort}/v1/messages`,
      tokenFile: '.secrets/peer-stream.token',
      provider: presetObj.flagship?.provider || 'openai-compatible',
      apiKeyEnv: presetObj.flagship?.apiKeyEnv || 'OPENAI_API_KEY',
      model: presetObj.flagship?.model || 'gpt-4.1',
      allowSelfPatch: Boolean(presetObj.flagship?.allowSelfPatch ?? true),
      rounds: presetObj.flagship?.rounds || { soft: 48, hard: 64 },
    },
    workers: workerEntries,
    providers: presetObj.providers || {},
  };

  const validation = validateSwarmConfig(swarmConfig);
  if (!validation.ok) {
    throw swarmError('INVALID_CONFIG', `Generated swarm config failed validation: ${validation.errors.join('; ')}`);
  }

  const workersRegistry = {
    schemaVersion: 1,
    workers: Object.fromEntries(
      workerEntries.map((w) => [
        String(w.peerPort),
        {
          id: w.id,
          url: w.url,
          tokenFile: w.tokenFile,
          aliases: w.aliases,
          allowSelfPatch: false,
          rounds: w.rounds,
        },
      ]),
    ),
  };

  mkdirSync(swarmDir, { recursive: true });
  mkdirSync(join(swarmDir, 'presets'), { recursive: true });
  mkdirSync(join(swarmDir, '.runtime'), { recursive: true });
  mkdirSync(join(swarmDir, 'logs'), { recursive: true });

  const { _presetPath, ...cleanPreset } = presetObj;
  atomicWriteJson(join(swarmDir, 'presets', `swarm.${swarmConfig.presetId}.json`), cleanPreset);
  atomicWriteJson(swarmConfigPath, swarmConfig);
  atomicWriteJson(join(swarmDir, 'workers.json'), workersRegistry);

  const episodesPath = join(swarmDir, 'episodes.jsonl');
  if (!existsSync(episodesPath)) {
    writeFileSync(episodesPath, '', 'utf8');
  }

  const peerSecretInfo = writePrivateFile(
    join(swarmDir, '.secrets', 'peer-stream.token'),
    `${randomBytes(32).toString('hex')}\n`,
  );
  const memSecretInfo = writePrivateFile(
    join(swarmDir, '.secrets', 'self-mem.token'),
    `${randomBytes(32).toString('hex')}\n`,
  );

  const byokFiles = buildByokConfigs({ swarmDir, swarmConfig });

  const windowsAclHints = isWindows()
    ? [
        windowsAclHint(peerSecretInfo.path),
        windowsAclHint(memSecretInfo.path),
      ]
    : [];

  return {
    ok: true,
    swarmDir,
    presetId: swarmConfig.presetId,
    bindHost,
    basePort: effectiveBasePort,
    totalNodes,
    workerCount: workerEntries.length,
    allowLargeFleet: Boolean(allowLargeFleet),
    workers: workerEntries.map((w) => ({
      id: w.id,
      url: w.url,
      allowSelfPatch: w.allowSelfPatch,
      rounds: w.rounds,
      apiKeyEnv: w.apiKeyEnv,
    })),
    secrets: [
      { name: 'peer-stream.token', bytes: 32, mode: peerSecretInfo.mode, path: '.secrets/peer-stream.token' },
      { name: 'self-mem.token', bytes: 32, mode: memSecretInfo.mode, path: '.secrets/self-mem.token' },
    ],
    windowsAclHints,
    files: [
      'swarm.json',
      'workers.json',
      `presets/swarm.${swarmConfig.presetId}.json`,
      '.secrets/peer-stream.token',
      '.secrets/self-mem.token',
      'episodes.jsonl',
      ...byokFiles,
    ],
  };
}
