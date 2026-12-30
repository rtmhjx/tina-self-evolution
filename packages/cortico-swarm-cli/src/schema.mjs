import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLoopbackHost, assertLoopbackUrl, isLoopbackHost, swarmError } from './platform.mjs';

export const DEFAULT_PRESET_ID = '1-flagship-2-workers';
export const DEFAULT_BASE_PORT = 4310;
export const DEFAULT_MAX_CONCURRENT_NODES = 3; // 1 flagship + 2 workers
export const DEFAULT_ROUNDS = Object.freeze({ soft: 0, hard: 0 });
// Keep the public worker-specific name for consumers of the v1 scaffold.
export const DEFAULT_WORKER_ROUNDS = DEFAULT_ROUNDS;
export const PLACEHOLDER_API_KEY_ENVS = Object.freeze([
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
]);

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_PRESETS_DIR = resolve(PKG_ROOT, 'presets');

const SECRET_VALUE_RX = new RegExp(
  '(?:' + [
    'sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}',
    'tv' + 'ly-[A-Za-z0-9_-]{12,}',
    'gh[pousr]_[A-Za-z0-9]{20,}',
    'github_pat_[A-Za-z0-9_]{20,}',
    'AIza[0-9A-Za-z_-]{24,}',
    'AKIA[0-9A-Z]{16}',
    'xox[baprs]-[0-9A-Za-z-]{12,}',
    'eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}',
  ].join('|') + ')',
);

/**
 * Zero leaves that setting unset, independently of the other field. Preserve
 * the JSON representation here. Only the bot translates zeros at run time.
 */
export function resolveRounds(value = {}, field = 'rounds', defaults = DEFAULT_ROUNDS) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw swarmError('INVALID_ROUNDS', `${field} must be an object`);
  }
  const { soft = defaults.soft, hard = defaults.hard } = value;
  if (!Number.isSafeInteger(soft) || soft < 0 || !Number.isSafeInteger(hard) || hard < 0) {
    throw swarmError('INVALID_ROUNDS', `${field}.soft and .hard must be nonnegative safe integers (0 = unset)`);
  }
  if (hard > 0 && soft > hard) {
    throw swarmError('INVALID_ROUNDS', `${field}.soft cannot exceed a positive hard limit`);
  }
  return { soft, hard };
}

/**
 * Provider tiers are open-ended. Omit both fields for an untouched endpoint.
 * Disabling thinking suppresses any stale effort, including in launch plans.
 */
export function resolveReasoning({ thinking, reasoningEffort } = {}, field = 'node') {
  if (thinking !== undefined && typeof thinking !== 'boolean') {
    throw swarmError('INVALID_REASONING', `${field}.thinking must be a boolean`);
  }
  if (reasoningEffort !== undefined) {
    if (typeof reasoningEffort !== 'string' || !/^[^\s\p{Cc}\p{Cf}]{1,64}$/u.test(reasoningEffort)) {
      throw swarmError('INVALID_REASONING', `${field}.reasoningEffort must be a provider tier of 1–64 characters without whitespace`);
    }
    if (thinking !== false) return { thinking: true, reasoningEffort };
  }
  return thinking === undefined ? {} : { thinking };
}

// Keep the default hint sizes in one place. Explicit null means no
// session token budget in the Self-Evo hook, so it must survive round trips.
export function resolveEvolutionDefaults(evo = {}) {
  const { enabled = true, flagshipMode = 'active', workerMode = 'shadow',
    maxTokensPerSession = 2400, maxCardsPerRound = 2 } = evo ?? {};
  return { enabled, flagshipMode, workerMode, maxTokensPerSession, maxCardsPerRound };
}

export function resolveSelfEvo(cfg, node) {
  const evo = resolveEvolutionDefaults(cfg.selfEvo);
  const mode = node === cfg.flagship || node.role === 'flagship'
    ? evo.flagshipMode : node.selfEvoMode ?? evo.workerMode;
  return {
    mode: evo.enabled === false ? 'off' : mode,
    maxTokensPerSession: evo.maxTokensPerSession,
    maxCardsPerRound: evo.maxCardsPerRound,
  };
}

function checkNodeOptions(errors, node, field) {
  try {
    resolveRounds(node.rounds, `${field}.rounds`);
  } catch (err) {
    errors.push(err.message);
  }
  try {
    resolveReasoning(node, field);
  } catch (err) {
    errors.push(err.message);
  }
}

/**
 * Load a preset definition by built-in id (e.g. "1-flagship-2-workers") or JSON file path.
 *
 * @param {string} [presetNameOrPath=DEFAULT_PRESET_ID]
 * @returns {object}
 */
export function loadPreset(presetNameOrPath = DEFAULT_PRESET_ID) {
  const raw = String(presetNameOrPath || DEFAULT_PRESET_ID).trim();
  const candidates = raw.endsWith('.json')
    ? [resolve(raw), resolve(BUILTIN_PRESETS_DIR, raw)]
    : [resolve(BUILTIN_PRESETS_DIR, `swarm.${raw}.json`), resolve(BUILTIN_PRESETS_DIR, `${raw}.json`)];

  let lastErr = null;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        // A copy of the whole preset is saved, including unused templates.
        const hits = scanObjectForSecrets(parsed);
        if (hits.length) throw swarmError('INVALID_PRESET', hits.join('; '));
        return { ...parsed, _presetPath: candidate };
      }
    } catch (err) {
      if (err.code === 'INVALID_PRESET') throw err;
      lastErr = err;
    }
  }
  throw swarmError(
    'PRESET_NOT_FOUND',
    `Unable to load preset "${raw}"${lastErr ? `: ${lastErr.message}` : ''}`,
  );
}

function scanObjectForSecrets(value, path = 'root', out = []) {
  if (typeof value === 'string') {
    if (SECRET_VALUE_RX.test(value)) {
      out.push(`Potential hardcoded credential detected at ${path}`);
    }
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanObjectForSecrets(item, `${path}[${idx}]`, out));
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      scanObjectForSecrets(v, `${path}.${k}`, out);
    }
  }
  return out;
}

/**
 * Validate a parsed swarm.json configuration against schema and security guardrails.
 *
 * @param {object} cfg
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateSwarmConfig(cfg) {
  const errors = [];
  const warnings = [];

  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return { ok: false, errors: ['swarm.json must be a JSON object'], warnings };
  }
  if (cfg.schemaVersion !== 1) {
    errors.push(`Unsupported schemaVersion: ${JSON.stringify(cfg.schemaVersion)} (expected 1)`);
  }

  try {
    assertLoopbackHost(cfg.bindHost, 'bindHost');
  } catch (err) {
    errors.push(err.message);
  }

  if (!cfg.flagship || typeof cfg.flagship !== 'object') {
    errors.push('Missing "flagship" configuration object');
  } else {
    checkNodeOptions(errors, cfg.flagship, 'flagship');
    if (cfg.flagship.host && !isLoopbackHost(cfg.flagship.host)) {
      errors.push(`flagship.host must be loopback; got ${cfg.flagship.host}`);
    }
    if (!Number.isSafeInteger(cfg.flagship.webPort) || cfg.flagship.webPort < 1 || cfg.flagship.webPort > 65535) {
      errors.push(`Invalid flagship.webPort: ${cfg.flagship.webPort}`);
    }
    if (cfg.flagship.callbackUrl) {
      try {
        assertLoopbackUrl(cfg.flagship.callbackUrl, 'flagship.callbackUrl');
      } catch (err) {
        errors.push(err.message);
      }
    }
  }

  if (!Array.isArray(cfg.workers) || cfg.workers.length === 0) {
    errors.push('"workers" must be a non-empty array');
  } else {
    const seenIds = new Set();
    const seenPorts = new Set();
    if (cfg.flagship?.webPort) seenPorts.add(cfg.flagship.webPort);
    if (cfg.flagship?.callbackPort) seenPorts.add(cfg.flagship.callbackPort);
    if (cfg.selfMem?.port) seenPorts.add(cfg.selfMem.port);

    for (const w of cfg.workers) {
      if (!w || typeof w !== 'object') {
        errors.push('Each worker entry must be an object');
        continue;
      }
      if (!w.id || typeof w.id !== 'string') {
        errors.push('Worker missing string "id"');
      } else if (seenIds.has(w.id)) {
        errors.push(`Duplicate worker id: ${w.id}`);
      } else {
        seenIds.add(w.id);
      }

      if (w.allowSelfPatch !== false) {
        errors.push(`Worker "${w.id}" violates security guardrail: allowSelfPatch must be false`);
      }
      checkNodeOptions(errors, w, `workers[${w.id}]`);
      if (!isLoopbackHost(w.host || cfg.bindHost)) {
        errors.push(`Worker "${w.id}" host must be loopback; got ${w.host}`);
      }
      if (!Number.isSafeInteger(w.peerPort) || w.peerPort < 1 || w.peerPort > 65535) {
        errors.push(`Worker "${w.id}" invalid peerPort: ${w.peerPort}`);
      } else if (seenPorts.has(w.peerPort)) {
        errors.push(`Port conflict on ${w.peerPort} for worker "${w.id}"`);
      } else {
        seenPorts.add(w.peerPort);
      }
      if (w.url) {
        try {
          assertLoopbackUrl(w.url, `workers[${w.id}].url`);
        } catch (err) {
          errors.push(err.message);
        }
      }
    }

    const totalNodes = 1 + cfg.workers.length;
    if (!cfg.allowLargeFleet && totalNodes > DEFAULT_MAX_CONCURRENT_NODES) {
      errors.push(
        `Fleet size ${totalNodes} exceeds default concurrency limit ${DEFAULT_MAX_CONCURRENT_NODES} without allowLargeFleet`,
      );
    }
    if (Number.isSafeInteger(cfg.concurrencyLimit) && totalNodes > cfg.concurrencyLimit) {
      errors.push(`Fleet size ${totalNodes} exceeds configured concurrencyLimit ${cfg.concurrencyLimit}`);
    }
  }

  if (cfg.selfEvo?.enabled !== undefined && typeof cfg.selfEvo.enabled !== 'boolean') {
    errors.push('selfEvo.enabled must be a boolean');
  }
  const { maxTokensPerSession, maxCardsPerRound } = resolveEvolutionDefaults(cfg.selfEvo);
  if (maxTokensPerSession !== null && (!Number.isSafeInteger(maxTokensPerSession) || maxTokensPerSession < 0)) {
    errors.push('selfEvo.maxTokensPerSession must be a nonnegative safe integer or null');
  }
  if (!Number.isSafeInteger(maxCardsPerRound) || maxCardsPerRound < 0) {
    errors.push('selfEvo.maxCardsPerRound must be a nonnegative safe integer');
  }
  if (cfg.selfMem?.enabled) {
    if (!isLoopbackHost(cfg.selfMem.host || cfg.bindHost)) {
      errors.push(`selfMem.host must be loopback; got ${cfg.selfMem.host}`);
    }
    if (!Number.isSafeInteger(cfg.selfMem.port) || cfg.selfMem.port < 1 || cfg.selfMem.port > 65535) {
      errors.push(`Invalid selfMem.port: ${cfg.selfMem.port}`);
    }
  }

  const secretHits = scanObjectForSecrets(cfg);
  errors.push(...secretHits);

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Validate built-in preset templates (used by lint/prepack and tests).
 *
 * @returns {{ ok: boolean, presetId: string }}
 */
export function validateBuiltInPresets() {
  const preset = loadPreset(DEFAULT_PRESET_ID);
  if (preset.schemaVersion !== 1) {
    throw swarmError('INVALID_PRESET', `Preset ${DEFAULT_PRESET_ID} has invalid schemaVersion`);
  }
  if (preset.security?.bindHost !== '127.0.0.1') {
    throw swarmError('INVALID_PRESET', 'Preset security.bindHost must be 127.0.0.1');
  }
  if (preset.security?.workerAllowSelfPatch !== false) {
    throw swarmError('INVALID_PRESET', 'Preset security.workerAllowSelfPatch must be false');
  }
  // Keep the shipped defaults explicit on every role. User presets may set
  // any valid budgets and are checked while generating the requested nodes.
  const templates = preset.workerTemplates;
  if (!Array.isArray(templates) || !templates.length) {
    throw swarmError('INVALID_PRESET', 'Preset workerTemplates must be a non-empty array');
  }
  const defaults = [preset.security.workerRounds, preset.flagship?.rounds, ...templates.map((w) => w?.rounds)];
  if (defaults.some((r) => r?.soft !== DEFAULT_ROUNDS.soft || r?.hard !== DEFAULT_ROUNDS.hard)) {
    throw swarmError('INVALID_PRESET', 'Built-in flagship and worker round settings must both be unset (0)');
  }
  return { ok: true, presetId: preset.presetId };
}
