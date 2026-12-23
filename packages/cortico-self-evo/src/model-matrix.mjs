// Step 5 cross-model "brain-swap" survival matrix for cortico-self-evo.
// Replays identical telemetry trajectories across weak / mid / strong model profiles
// to verify strong-clear 0-injection, strong error L1 rescue, and low-noise weak/mid escort.

import { fileURLToPath } from 'node:url';
import { loadReplayBatches, runShadowReplay } from './replay.mjs';
import { classifyModel, detectToolSurfaceOverlap } from './telemetry-signals.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));

export const DEFAULT_SWAP_PROFILES = Object.freeze([
  {
    id: 'weak',
    label: 'weak/deepseek-flash',
    modelFamily: 'deepseek-flash',
    modelTier: 'weak',
    wireFormat: 'openai-json',
    contextWindow: 128_000,
  },
  {
    id: 'mid',
    label: 'mid/gpt-4.1-mini',
    modelFamily: 'gpt-4.1-mini',
    modelTier: 'medium',
    wireFormat: 'openai-responses',
    contextWindow: 200_000,
  },
  {
    id: 'strong',
    label: 'strong/claude-sonnet-4',
    modelFamily: 'claude-sonnet-4',
    modelTier: 'strong',
    wireFormat: 'anthropic-messages',
    contextWindow: 350_000,
  },
]);

function normalizeTierName(rawTier) {
  const t = String(rawTier || '').trim().toLowerCase();
  if (t === 'mid' || t === 'medium') return 'medium';
  if (t === 'weak' || t === 'small' || t === 'flash') return 'weak';
  if (t === 'strong' || t === 'high' || t === 'frontier') return 'strong';
  return null;
}

/**
 * Normalizes a string shorthand (e.g. `mid/gpt-4.1-mini`) or profile object.
 */
export function normalizeSwapProfile(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const slashIdx = trimmed.indexOf('/');
    let explicitTier = null;
    let modelFamily = trimmed;
    if (slashIdx > 0) {
      explicitTier = normalizeTierName(trimmed.slice(0, slashIdx));
      modelFamily = trimmed.slice(slashIdx + 1).trim();
    }
    const inferred = classifyModel(modelFamily);
    const modelTier = explicitTier || inferred.modelTier;
    const tierTag = modelTier === 'medium' ? 'mid' : modelTier;
    return {
      id: tierTag,
      label: `${tierTag}/${modelFamily}`,
      modelFamily,
      modelTier,
      wireFormat: inferred.wireFormat,
      contextWindow: modelTier === 'strong' ? 350_000 : modelTier === 'medium' ? 200_000 : 128_000,
    };
  }
  if (raw && typeof raw === 'object') {
    const modelFamily = String(raw.modelFamily || raw.model || 'unknown').trim();
    const inferred = classifyModel(modelFamily, raw.provider || '');
    const modelTier = normalizeTierName(raw.modelTier || raw.tier) || inferred.modelTier;
    const tierTag = modelTier === 'medium' ? 'mid' : modelTier;
    return {
      id: raw.id || tierTag,
      label: raw.label || `${tierTag}/${modelFamily}`,
      modelFamily,
      modelTier,
      wireFormat: raw.wireFormat || inferred.wireFormat,
      contextWindow: Number.isFinite(raw.contextWindow)
        ? raw.contextWindow
        : (modelTier === 'strong' ? 350_000 : modelTier === 'medium' ? 200_000 : 128_000),
    };
  }
  throw new TypeError('Swap profile must be a string ("tier/model") or object');
}

function detectWorkspaceReadOrSearchAvailable(input, hours, nowMs) {
  const { batches } = loadReplayBatches({ input, hours, nowMs });
  for (const batch of batches) {
    for (const runEntry of batch.runs) {
      const observedTools = new Set(runEntry.records.map((r) => r.tool).filter(Boolean));
      const surface = detectToolSurfaceOverlap(runEntry.allowedTools ?? observedTools);
      if (surface.hasWorkspaceReadOrSearch) return true;
    }
  }
  return false;
}

/**
 * Replays the exact same input trajectory independently across multiple model tier profiles
 * (`weak`, `mid`, `strong`) and produces a cross-model brain-swap survival matrix.
 */
export function runModelSwapMatrix({
  input,
  catalogPath = DEFAULT_CATALOG_PATH,
  extraCatalogPaths = [],
  catalog = null,
  profiles = DEFAULT_SWAP_PROFILES,
  hours = undefined,
  nowMs = undefined,
  respectCooldowns = true,
  maxTokensPerSession = 2400,
  maxCardsPerRound = 2,
} = {}) {
  if (!input || (Array.isArray(input) && input.length === 0)) {
    throw new Error('runModelSwapMatrix requires a valid input path or array of paths');
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const normalizedProfiles = (Array.isArray(profiles) && profiles.length > 0 ? profiles : DEFAULT_SWAP_PROFILES)
    .map(normalizeSwapProfile);
  const canNudgeShellGravity = detectWorkspaceReadOrSearchAvailable(input, hours, effectiveNowMs);

  const matrix = normalizedProfiles.map((profile, idx) => {
    const rep = runShadowReplay({
      input,
      hours,
      catalogPath,
      extraCatalogPaths,
      catalog,
      nowMs: effectiveNowMs,
      respectCooldowns,
      maxTokensPerSession,
      maxCardsPerRound,
      warmup: idx === 0,
      modelOverride: {
        modelFamily: profile.modelFamily,
        modelTier: profile.modelTier,
        wireFormat: profile.wireFormat,
        contextWindow: profile.contextWindow,
      },
    });
    const s = rep.summary;
    return {
      profile: profile.label,
      modelFamily: profile.modelFamily,
      modelTier: profile.modelTier,
      wireFormat: profile.wireFormat,
      roundsSimulated: s.totalRoundsSimulated,
      callsScanned: s.totalCallsScanned,
      triggeredRounds: s.shadowTriggeredRounds,
      triggerRatePct: s.shadowTriggerRatePct,
      strongClearGatedRounds: s.strongClearGatedRounds,
      strongClearGateRatePct: s.strongClearGateRatePct,
      strongClearProactiveLeaks: s.strongClearProactiveLeaks ?? 0,
      strongErrorL3Count: s.strongErrorL3Count ?? 0,
      foggyTriggeredRounds: s.foggyTriggeredRounds ?? 0,
      estTokens: s.totalEstTokens,
      estChars: s.totalEstChars ?? 0,
      avgTokensPerRound: s.avgEstTokensPerAllRounds,
      byLevel: rep.byLevel ?? { L3: 0, L2: 0, L1: 0, L0: 0 },
      byChannel: rep.byChannel,
      preFlightSalvageableHits: s.preFlightSalvageableHits,
      errorChannelRecoveries: s.errorChannelRecoveries,
      realSalvage: s.preFlightSalvageableHits + s.errorChannelRecoveries,
      gatedButFailedHits: s.gatedButFailedHits,
      shellGravityCalls: s.shellGravityCalls,
      shellGravityNudges: s.shellGravityNudges,
      suppressed: {
        precisionGate: s.precisionGateSuppressed,
        cooldown: s.cooldownSuppressed,
        budget: s.budgetSuppressed,
      },
      latencyP50Ms: rep.latencyMs.p50Ms,
      latencyP95Ms: rep.latencyMs.p95Ms,
    };
  });

  const weakRows = matrix.filter((r) => r.modelTier === 'weak');
  const midRows = matrix.filter((r) => r.modelTier === 'medium');
  const strongRows = matrix.filter((r) => r.modelTier === 'strong');

  const strongClearZeroInjectionPass = strongRows.length > 0 && strongRows.every((r) => (
    r.strongClearProactiveLeaks === 0
    && (r.strongClearGatedRounds > 0 || r.triggeredRounds === 0 || r.byChannel.error > 0 || r.foggyTriggeredRounds > 0)
  ));

  const strongErrorL1PrecisionPass = strongRows.length > 0 && strongRows.every((r) => (
    r.strongErrorL3Count === 0
    && (r.byChannel.error === 0 || r.byLevel.L1 >= r.byChannel.error)
  ));

  const weakMidRows = [...weakRows, ...midRows];
  const weakMidEscortPass = weakMidRows.length > 0 && weakMidRows.every((r) => {
    const noGateMiss = r.gatedButFailedHits === 0;
    const gravityOk = !(canNudgeShellGravity && r.shellGravityCalls >= 2) || r.shellGravityNudges >= 1;
    return noGateMiss && gravityOk;
  });

  const maxStrongTok = strongRows.length ? Math.max(...strongRows.map((r) => r.estTokens)) : 0;
  const minMidTok = midRows.length ? Math.min(...midRows.map((r) => r.estTokens)) : Infinity;
  const maxMidTok = midRows.length ? Math.max(...midRows.map((r) => r.estTokens)) : 0;
  const minWeakTok = weakRows.length ? Math.min(...weakRows.map((r) => r.estTokens)) : Infinity;

  const monotonicTokenEfficiencyPass = (
    (!strongRows.length || !midRows.length || maxStrongTok <= minMidTok)
    && (!midRows.length || !weakRows.length || maxMidTok <= minWeakTok)
    && (!strongRows.length || !weakRows.length || maxStrongTok <= minWeakTok)
  );

  const latencySlaPass = matrix.every((r) => (
    r.roundsSimulated >= 20 ? r.latencyP95Ms < 2.0 : r.latencyP50Ms < 2.0
  ));

  const checks = {
    hasStrongAndSupportTiers: strongRows.length > 0 && weakMidRows.length > 0,
    strongClearZeroInjectionPass,
    strongErrorL1PrecisionPass,
    weakMidEscortPass,
    monotonicTokenEfficiencyPass,
    latencySlaPass,
  };

  return {
    generatedAt: new Date(effectiveNowMs).toISOString(),
    roundsSimulated: matrix[0]?.roundsSimulated ?? 0,
    callsScanned: matrix[0]?.callsScanned ?? 0,
    profileCount: matrix.length,
    matrix,
    checks,
    swapSurvivalPass: Object.values(checks).every(Boolean),
  };
}

export function formatModelMatrixTerminal(report) {
  const c = report.checks;
  const lines = [
    '=== cortico-self-evo Step 5 跨模型换脑存活矩阵 ===',
    `样本规模: ${report.callsScanned} 次调用 / ${report.roundsSimulated} 轮 | 画像档位: ${report.profileCount}`,
    '',
    'Profile                  | Tier   | Trig | Gated | EstTok | Tok/Rnd | L3/L2/L1 | GravNdg | Salv | p95(ms)',
    '-'.repeat(106),
  ];

  for (const r of report.matrix) {
    const lvlStr = `${r.byLevel.L3}/${r.byLevel.L2}/${r.byLevel.L1}`;
    lines.push([
      r.profile.padEnd(24),
      r.modelTier.padEnd(6),
      String(r.triggeredRounds).padStart(4),
      String(r.strongClearGatedRounds).padStart(5),
      String(r.estTokens).padStart(6),
      String(r.avgTokensPerRound).padStart(7),
      lvlStr.padStart(8),
      String(r.shellGravityNudges).padStart(7),
      String(r.realSalvage).padStart(4),
      String(r.latencyP95Ms).padStart(7),
    ].join(' | '));
  }

  lines.push(
    '',
    `生存判据: 强清晰0注入=${c.strongClearZeroInjectionPass ? 'PASS' : 'FAIL'} | 强报错L1精准=${c.strongErrorL1PrecisionPass ? 'PASS' : 'FAIL'} | 弱/中护航与轻推=${c.weakMidEscortPass ? 'PASS' : 'FAIL'} | Token单调=${c.monotonicTokenEfficiencyPass ? 'PASS' : 'FAIL'} | 延迟SLA=${c.latencySlaPass ? 'PASS' : 'FAIL'}`,
    `跨模型换脑存活裁决 (swapSurvivalPass): ${report.swapSurvivalPass ? 'PASS' : 'FAIL'}`,
  );
  return lines.join('\n');
}
