// Human-readable & JSON observability reporter for cortico-self-evo Reflex lifecycle & shadow telemetry.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { empiricalFailPosterior, isProtectedRedline, loadCatalogFiles, ReflexStore } from './reflex-store.mjs';
import { runShadowReplay } from './replay.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));

export function buildObservabilityReport(store, { modelFamily = null } = {}) {
  const reflexes = new Map(store.listReflexes({ status: null }).map((r) => [r.id, r]));
  const masteryRows = store.listMastery(modelFamily);
  const masteryKeys = new Set(masteryRows.map((m) => `${m.modelFamily}::${m.reflexId}`));

  const rows = [...masteryRows];
  if (modelFamily) {
    for (const r of reflexes.values()) {
      if (!masteryKeys.has(`${modelFamily}::${r.id}`)) {
        rows.push(store.getMastery(modelFamily, r.id, 'L1'));
      }
    }
  }

  const items = rows.map((m) => {
    const r = reflexes.get(m.reflexId);
    const pFail = r ? empiricalFailPosterior(m, r.baseFailPrior) : 0;
    const rescueRate = m.injectedTurns > 0 ? +(m.rescues / m.injectedTurns).toFixed(3) : 0;
    const netTokens = m.tokensSavedEst - m.tokensSpent;
    return {
      reflexId: m.reflexId,
      stage: r?.stage ?? 'unknown',
      ruleStatus: r?.status ?? 'missing',
      matchedOutcomes: m.exposures,
      measuredBenefit: null,
      worldId: r?.worldId ?? 'unknown',
      protectedRedline: r ? isProtectedRedline(r) : false,
      modelFamily: m.modelFamily,
      activeLevel: m.activeLevel,
      triggers: m.exposures,
      injectedTurns: m.injectedTurns,
      bareExposures: m.bareExposures,
      probes: `${m.probeViolations}/${m.probeExposures}`,
      effectiveSamples: m.effectiveSamples ?? 0,
      rescues: m.rescues,
      rescueRate,
      injectedViolations: m.injectedViolations,
      tokensSpent: m.tokensSpent,
      tokensSavedEst: m.tokensSavedEst,
      netTokens,
      shadowTriggers: m.shadowTriggers ?? 0,
      shadowGated: m.shadowGated ?? 0,
      shadowEstTokens: m.shadowEstTokens ?? 0,
      shadowSalvageable: m.shadowSalvageable ?? 0,
      failPosteriorPct: +(pFail * 100).toFixed(1),
      recommendation: m.recommendation || 'keep',
      reason: m.reason || '',
    };
  });

  const activeByLevel = { L3: 0, L2: 0, L1: 0, L0: 0 };
  let totalTriggers = 0;
  let totalInjectedTurns = 0;
  let totalRescues = 0;
  let totalTokensSpent = 0;
  let totalTokensSavedEst = 0;
  let totalShadowTriggers = 0;
  let totalShadowGated = 0;
  let totalShadowEstTokens = 0;
  let totalShadowSalvageable = 0;

  for (const it of items) {
    if (Object.hasOwn(activeByLevel, it.activeLevel)) activeByLevel[it.activeLevel] += 1;
    totalTriggers += it.triggers;
    totalInjectedTurns += it.injectedTurns;
    totalRescues += it.rescues;
    totalTokensSpent += it.tokensSpent;
    totalTokensSavedEst += it.tokensSavedEst;
    totalShadowTriggers += it.shadowTriggers;
    totalShadowGated += it.shadowGated;
    totalShadowEstTokens += it.shadowEstTokens;
    totalShadowSalvageable += it.shadowSalvageable;
  }

  const actionableRecommendations = items
    .filter((it) => it.recommendation && it.recommendation !== 'keep')
    .map((it) => ({
      reflexId: it.reflexId,
      modelFamily: it.modelFamily,
      activeLevel: it.activeLevel,
      recommendation: it.recommendation,
      reason: it.reason,
    }));

  return {
    generatedAt: new Date().toISOString(),
    modelFilter: modelFamily,
    measuredBenefit: null,
    summary: {
      trackedPairs: items.length,
      totalTriggers,
      totalInjectedTurns,
      totalRescues,
      totalTokensSpent,
      totalTokensSavedEst,
      netTokens: totalTokensSavedEst - totalTokensSpent,
      totalShadowTriggers,
      totalShadowGated,
      totalShadowEstTokens,
      totalShadowSalvageable,
      activeByLevel,
      actionableCount: actionableRecommendations.length,
    },
    actionableRecommendations,
    reflexes: items,
  };
}

function pad(val, len, right = false) {
  const s = String(val);
  return s.length >= len ? s : (right ? ' '.repeat(len - s.length) + s : s + ' '.repeat(len - s.length));
}

export function formatObservabilityTerminal(report) {
  const s = report.summary;
  const lines = [
    `=== cortico-self-evo Reflex 可观测性看板 (${report.modelFilter || 'all-models'}) ===`,
    `主动统计: 已归因结果=${s.totalTriggers} | 注入轮=${s.totalInjectedTurns} | 同目标重试成功=${s.totalRescues} | 花费tok=${s.totalTokensSpent} | 估算省回=${s.totalTokensSavedEst} | 估算净差=${s.netTokens >= 0 ? '+' : ''}${s.netTokens}`,
    `影子观测: 影子触发=${s.totalShadowTriggers} | 强清晰态拦截=${s.totalShadowGated} | 预计tok=${s.totalShadowEstTokens} | 重复失败信号=${s.totalShadowSalvageable}`,
    `当前厚度分布: L3=${s.activeByLevel.L3}  L2=${s.activeByLevel.L2}  L1=${s.activeByLevel.L1}  L0=${s.activeByLevel.L0} | 待处理演化建议: ${s.actionableCount}`,
    '',
    [
      pad('Reflex ID', 32),
      pad('Stage', 7),
      pad('Model', 18),
      pad('Tier', 4),
      pad('Trig', 5, true),
      pad('Shad', 5, true),
      pad('Gate', 5, true),
      pad('Retry', 5, true),
      pad('NetTok', 8, true),
      'Advice',
    ].join(' | '),
    '-'.repeat(128),
  ];

  for (const r of report.reflexes) {
    lines.push([
      pad(r.reflexId, 32),
      pad(r.stage, 7),
      pad(r.modelFamily, 18),
      pad(r.activeLevel, 4),
      pad(r.triggers, 5, true),
      pad(r.shadowTriggers, 5, true),
      pad(r.shadowGated, 5, true),
      pad(r.rescues, 5, true),
      pad((r.netTokens >= 0 ? '+' : '') + r.netTokens, 8, true),
      r.protectedRedline ? `${r.recommendation} [pinned]` : r.recommendation,
    ].join(' | '));
  }

  if (report.actionableRecommendations.length > 0) {
    lines.push('', '演化/淘汰建议:');
    for (const a of report.actionableRecommendations) {
      lines.push(`- [${a.modelFamily}] ${a.reflexId} (${a.activeLevel}) => ${a.recommendation}: ${a.reason}`);
    }
  }
  return lines.join('\n');
}

export function buildDemoReport() {
  const store = new ReflexStore(':memory:');
  store.seedCatalog(loadCatalogFiles([DEFAULT_CATALOG_PATH], 'demo-schema'));

  for (let i = 0; i < 16; i++) {
    store.recordOutcome({
      modelFamily: 'fixture-a',
      reflexId: 'workspace-edit-anchor-refresh',
      injectedLevel: 'L3',
      tokensInjected: 82,
      triggerScore: 0.85,
      utility: 240,
      rescued: i < 8,
      nowMs: 1_700_000_000_000 + i * 60_000,
    });
  }
  for (let i = 0; i < 20; i++) {
    store.recordOutcome({
      modelFamily: 'fixture-c',
      reflexId: 'workspace-job-wait-discipline',
      injectedLevel: 'L2',
      wasProbe: true,
      tokensInjected: 42,
      triggerScore: 0.78,
      utility: 30,
      violation: false,
      defaultLevel: 'L3',
      nowMs: 1_700_000_000_000 + i * 60_000,
    });
  }
  const report = buildObservabilityReport(store);
  store.close();
  return report;
}

/**
 * Loads an existing SQLite DB or runs a read-only shadow replay over `--input` / `streamDirs`
 * to build an observability report.
 */
export function buildLiveObservabilityReport({
  dbPath = null,
  input = null,
  catalogPath = DEFAULT_CATALOG_PATH,
  extraCatalogPaths = [],
  hours = undefined,
  stream = 'all',
  modelFamily = null,
  streamDirs,
  usageFiles,
} = {}) {
  const scoped = stream !== 'all' || Boolean(input) || Boolean(streamDirs);
  // An existing aggregate cannot establish which stream earned its samples.
  const liveStore = new ReflexStore(scoped ? ':memory:' : dbPath || ':memory:');
  try {
    if (!scoped && dbPath && existsSync(dbPath)) {
      return buildObservabilityReport(liveStore, { modelFamily });
    }
    const replay = runShadowReplay({
      input,
      hours,
      stream,
      catalogPath,
      extraCatalogPaths,
      store: liveStore,
      streamDirs,
      usageFiles,
      persistShadowToStore: true,
    });
    const report = buildObservabilityReport(liveStore, { modelFamily });
    return { ...report, replaySummary: replay.summary, latencyMs: replay.latencyMs };
  } finally {
    liveStore.close();
  }
}
