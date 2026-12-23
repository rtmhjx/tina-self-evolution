// Step 5 offline card-level Leave-One-Out & thickness ablation (L3 -> L2 -> L1 -> off)
// marginal-utility auditor for cortico-self-evo.

import { fileURLToPath } from 'node:url';
import { compactDirectiveText } from './evo-ledger.mjs';
import {
  estimateTokens,
  isProtectedRedline,
  loadCatalogFiles,
} from './reflex-store.mjs';
import { runShadowReplay } from './replay.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));

function buildVariantSummary(variantReplay, baseReport, targetReflexId) {
  const bs = baseReport.summary;
  const vs = variantReplay.summary;
  const baseSalvage = bs.preFlightSalvageableHits + bs.errorChannelRecoveries;
  const varSalvage = vs.preFlightSalvageableHits + vs.errorChannelRecoveries;

  const baseCard = baseReport.byReflex.find((r) => r.reflexId === targetReflexId);
  const varCard = variantReplay.byReflex.find((r) => r.reflexId === targetReflexId);
  const baseCardSalv = (baseCard?.preFlightSalvageable ?? 0) + (baseCard?.errorRecoveries ?? 0);
  const varCardSalv = (varCard?.preFlightSalvageable ?? 0) + (varCard?.errorRecoveries ?? 0);

  const tokensSaved = bs.totalEstTokens - vs.totalEstTokens;
  const charsSaved = (bs.totalEstChars ?? 0) - (vs.totalEstChars ?? 0);
  const cardTokensSaved = (baseCard?.estTokens ?? 0) - (varCard?.estTokens ?? 0);
  const cardCharsSaved = (baseCard?.estChars ?? 0) - (varCard?.estChars ?? 0);
  const salvageDelta = varSalvage - baseSalvage;
  const cardSalvageDelta = varCardSalv - baseCardSalv;
  const gateMissDelta = vs.gatedButFailedHits - bs.gatedButFailedHits;

  return {
    totalEstTokens: vs.totalEstTokens,
    totalEstChars: vs.totalEstChars ?? 0,
    tokensSaved,
    charsSaved,
    cardTokensSaved,
    cardCharsSaved,
    salvageSignals: varSalvage,
    salvageDelta,
    cardSalvageDelta,
    gateMissDelta,
    shellGravityNudges: vs.shellGravityNudges,
    salvagePreserved: salvageDelta >= 0 && cardSalvageDelta >= 0 && gateMissDelta <= 0,
  };
}

function makeCompactedL2Reflex(reflex) {
  const clone = structuredClone(reflex);
  const beforeTokens = (clone.levels?.L2?.tokens ?? 0) + estimateTokens(clone.overlapNote);
  const compactL2 = compactDirectiveText(clone.levels?.L2?.text || clone.levels?.L3?.text);
  const compactOverlap = clone.overlapNote ? compactDirectiveText(clone.overlapNote) : '';
  clone.levels.L2 = { text: compactL2, tokens: estimateTokens(compactL2) };
  clone.levels.L3 = { text: compactL2, tokens: estimateTokens(compactL2) };
  clone.overlapNote = compactOverlap;
  const afterTokens = clone.levels.L2.tokens + estimateTokens(clone.overlapNote);
  if (beforeTokens > 0 && afterTokens > beforeTokens * 0.80) {
    const leaner = compactDirectiveText(compactL2, { dropTrailingClause: true });
    clone.levels.L2 = { text: leaner, tokens: estimateTokens(leaner) };
    clone.levels.L3 = { text: leaner, tokens: estimateTokens(leaner) };
  }
  clone.cooldownRounds = (Number(clone.cooldownRounds ?? 4)) + 1;
  clone.preferLevel = 'L2';
  clone.maxLevel = 'L2';
  return clone;
}

function measureStaticCatalogChars(catalog) {
  let total = 0;
  for (const r of catalog) {
    if (r.status && r.status !== 'active') continue;
    total += (r.levels?.L3?.text?.length ?? 0)
      + (r.levels?.L2?.text?.length ?? 0)
      + (r.overlapNote?.length ?? 0);
  }
  return total;
}

/**
 * Runs offline card-level Leave-One-Out and thickness-reduction (`L3 -> L2 -> L1 -> off`)
 * ablation audit, computing per-card marginal utility and an empirically verified text-thinning report.
 */
export function runAblationAudit({
  input,
  catalogPath = DEFAULT_CATALOG_PATH,
  extraCatalogPaths = [],
  hours = undefined,
  nowMs = undefined,
  respectCooldowns = true,
  maxTokensPerSession = 2400,
  maxCardsPerRound = 2,
} = {}) {
  if (!input || (Array.isArray(input) && input.length === 0)) {
    throw new Error('runAblationAudit requires a valid input path or array of paths');
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const catalog = loadCatalogFiles([catalogPath, ...(extraCatalogPaths || [])], 'ablation');
  const catalogMap = new Map(catalog.map((r) => [r.id, r]));

  const replayOpts = {
    input,
    hours,
    nowMs: effectiveNowMs,
    respectCooldowns,
    maxTokensPerSession,
    maxCardsPerRound,
  };

  const baseline = runShadowReplay({ ...replayOpts, catalog });
  const baseSalvage = baseline.summary.preFlightSalvageableHits + baseline.summary.errorChannelRecoveries;

  const cards = [];
  const thinnedTransforms = new Map();

  for (const rb of baseline.byReflex) {
    if (rb.shadowTriggers <= 0) continue;
    const reflex = catalogMap.get(rb.reflexId);
    if (!reflex) continue;

    const salvageHits = rb.preFlightSalvageable + rb.errorRecoveries;
    const salvagePer1kTok = rb.estTokens > 0
      ? +((salvageHits / rb.estTokens) * 1000).toFixed(2)
      : 0;
    const protectedRedline = isProtectedRedline(reflex);

    if (protectedRedline) {
      cards.push({
        reflexId: reflex.id,
        stage: reflex.stage,
        worldId: reflex.worldId,
        protectedRedline: true,
        triggers: rb.shadowTriggers,
        estTokens: rb.estTokens,
        estChars: rb.estChars ?? 0,
        observedLevels: rb.levels ?? { L3: 0, L2: 0, L1: 0, L0: 0 },
        salvageHits,
        preFlightSalvageable: rb.preFlightSalvageable,
        errorRecoveries: rb.errorRecoveries,
        next1to3SameFailure: rb.next1to3SameFailure,
        salvagePer1kTok,
        leaveOneOut: null,
        thinToL2: null,
        thinToL1: null,
        netTokenSavedIfThinned: 0,
        netCharsSavedIfThinned: 0,
        ablationVerdict: 'protected_redline',
        verdictReason: 'Protected redline (pinned/noAblate): immune to automated thinning or retirement.',
      });
      continue;
    }

    const repOff = runShadowReplay({
      ...replayOpts,
      warmup: false,
      catalog: catalog.filter((c) => c.id !== reflex.id),
    });
    const repL1 = runShadowReplay({
      ...replayOpts,
      warmup: false,
      catalog: catalog.map((c) => (c.id === reflex.id ? { ...c, maxLevel: 'L1', preferLevel: 'L1' } : c)),
    });
    const repL2Raw = runShadowReplay({
      ...replayOpts,
      warmup: false,
      catalog: catalog.map((c) => (c.id === reflex.id ? { ...c, maxLevel: 'L2', preferLevel: 'L2' } : c)),
    });

    const vOff = buildVariantSummary(repOff, baseline, reflex.id);
    const vL1 = buildVariantSummary(repL1, baseline, reflex.id);
    let vL2 = buildVariantSummary(repL2Raw, baseline, reflex.id);
    let l2CandidateSpec = { ...reflex, maxLevel: 'L2', preferLevel: 'L2' };

    // If the card already triggers at L2 with high session token consumption, evaluate compact L2 + cooldown+1
    if (vL2.cardTokensSaved < 15 && rb.estTokens >= 300 && rb.shadowTriggers >= 4) {
      const compactSpec = makeCompactedL2Reflex(reflex);
      const repL2Compact = runShadowReplay({
        ...replayOpts,
        warmup: false,
        catalog: catalog.map((c) => (c.id === reflex.id ? compactSpec : c)),
      });
      const vL2Compact = buildVariantSummary(repL2Compact, baseline, reflex.id);
      if (vL2Compact.cardTokensSaved > vL2.cardTokensSaved) {
        vL2 = vL2Compact;
        l2CandidateSpec = compactSpec;
      }
    }

    const isBehavioralNudge = Boolean(
      reflex.triggers?.signalGate?.anyOfSignals?.includes('shell_gravity_streak'),
    ) && baseline.summary.shellGravityCalls >= 2;
    const hasErrorRx = Object.keys(reflex.errorRx || {}).length > 0;

    let ablationVerdict = 'keep';
    let netTokenSavedIfThinned = 0;
    let netCharsSavedIfThinned = 0;
    let verdictReason = 'Marginal salvage utility justifies current thickness.';

    if (isBehavioralNudge) {
      if (vL2.salvagePreserved && vL2.cardTokensSaved >= 15 && vL2.shellGravityNudges >= 1) {
        ablationVerdict = 'thin_to_L2';
        netTokenSavedIfThinned = vL2.cardTokensSaved;
        netCharsSavedIfThinned = vL2.cardCharsSaved;
        verdictReason = `Active behavioral nudge (${baseline.summary.shellGravityCalls} shell gravity reads); compact L2 + cooldown saves ${vL2.cardTokensSaved} tok while keeping nudging active.`;
        thinnedTransforms.set(reflex.id, { action: 'replace', card: l2CandidateSpec });
      }
    } else if (
      salvageHits === 0
      && !hasErrorRx
      && rb.shadowTriggers >= 2
      && vOff.salvagePreserved
      && vOff.cardTokensSaved > 0
    ) {
      ablationVerdict = 'retire_candidate';
      netTokenSavedIfThinned = vOff.cardTokensSaved;
      netCharsSavedIfThinned = vOff.cardCharsSaved;
      verdictReason = `0 salvage hits across ${rb.shadowTriggers} triggers with no errorRx fallback; safe to retire (-${vOff.cardTokensSaved} tok).`;
      thinnedTransforms.set(reflex.id, { action: 'retire' });
    } else if (
      vL1.salvagePreserved
      && vL1.cardTokensSaved >= 15
      && (salvageHits === 0 || salvagePer1kTok < 3.0)
    ) {
      ablationVerdict = 'thin_to_L1';
      netTokenSavedIfThinned = vL1.cardTokensSaved;
      netCharsSavedIfThinned = vL1.cardCharsSaved;
      verdictReason = `Proactive L3/L2 yielded ${salvageHits} salvage (${salvagePer1kTok}/1k tok); thinning to L1 error-only retains 100% salvage and saves ${vL1.cardTokensSaved} tok.`;
      thinnedTransforms.set(reflex.id, { action: 'replace', card: { ...reflex, maxLevel: 'L1', preferLevel: 'L1' } });
    } else if (vL2.salvagePreserved && vL2.cardTokensSaved >= 15) {
      ablationVerdict = 'thin_to_L2';
      netTokenSavedIfThinned = vL2.cardTokensSaved;
      netCharsSavedIfThinned = vL2.cardCharsSaved;
      verdictReason = `Downgrading L3 -> L2 retains 100% salvage (${salvageHits}/${salvageHits}) while saving ${vL2.cardTokensSaved} tok.`;
      thinnedTransforms.set(reflex.id, { action: 'replace', card: l2CandidateSpec });
    }

    cards.push({
      reflexId: reflex.id,
      stage: reflex.stage,
      worldId: reflex.worldId,
      protectedRedline: false,
      triggers: rb.shadowTriggers,
      estTokens: rb.estTokens,
      estChars: rb.estChars ?? 0,
      observedLevels: rb.levels ?? { L3: 0, L2: 0, L1: 0, L0: 0 },
      salvageHits,
      preFlightSalvageable: rb.preFlightSalvageable,
      errorRecoveries: rb.errorRecoveries,
      next1to3SameFailure: rb.next1to3SameFailure,
      salvagePer1kTok,
      leaveOneOut: vOff,
      thinToL2: vL2,
      thinToL1: vL1,
      netTokenSavedIfThinned,
      netCharsSavedIfThinned,
      ablationVerdict,
      verdictReason,
    });
  }

  const triggeredIds = new Set(cards.map((c) => c.reflexId));
  const untriggeredCards = catalog
    .filter((r) => !triggeredIds.has(r.id))
    .map((r) => ({
      reflexId: r.id,
      stage: r.stage,
      worldId: r.worldId,
      protectedRedline: isProtectedRedline(r),
      triggers: 0,
      ablationVerdict: isProtectedRedline(r) ? 'protected_redline' : 'keep',
    }));

  const thinnedCatalog = [];
  for (const r of catalog) {
    const tr = thinnedTransforms.get(r.id);
    if (!tr) {
      thinnedCatalog.push(r);
    } else if (tr.action === 'replace') {
      thinnedCatalog.push(tr.card);
    }
  }

  const thinnedReplay = runShadowReplay({ ...replayOpts, warmup: false, catalog: thinnedCatalog });
  const thinnedSalvage = thinnedReplay.summary.preFlightSalvageableHits + thinnedReplay.summary.errorChannelRecoveries;

  const baseTokens = baseline.summary.totalEstTokens;
  const thinnedTokens = thinnedReplay.summary.totalEstTokens;
  const netTokensSaved = baseTokens - thinnedTokens;
  const netTokenReductionPct = baseTokens > 0 ? +((netTokensSaved / baseTokens) * 100).toFixed(2) : 0;

  const baseChars = baseline.summary.totalEstChars ?? 0;
  const thinnedChars = thinnedReplay.summary.totalEstChars ?? 0;
  const netCharsSaved = baseChars - thinnedChars;
  const netCharReductionPct = baseChars > 0 ? +((netCharsSaved / baseChars) * 100).toFixed(2) : 0;

  const catalogStaticCharsBefore = measureStaticCatalogChars(catalog);
  const catalogStaticCharsAfter = measureStaticCatalogChars(
    thinnedCatalog.map((r) => {
      if (r.maxLevel === 'L2' || r.preferLevel === 'L2') {
        return { ...r, levels: { ...r.levels, L3: r.levels.L2 } };
      }
      if (r.maxLevel === 'L1') {
        return { ...r, levels: { ...r.levels, L3: { text: '', tokens: 0 }, L2: { text: '', tokens: 0 } } };
      }
      return r;
    }),
  );

  const verdictCounts = {
    keep: 0,
    thin_to_L2: 0,
    thin_to_L1: 0,
    retire_candidate: 0,
    protected_redline: 0,
  };
  for (const c of cards) {
    if (Object.hasOwn(verdictCounts, c.ablationVerdict)) {
      verdictCounts[c.ablationVerdict] += 1;
    }
  }

  return {
    generatedAt: new Date(effectiveNowMs).toISOString(),
    roundsSimulated: baseline.summary.totalRoundsSimulated,
    callsScanned: baseline.summary.totalCallsScanned,
    triggeredCardCount: cards.length,
    cards,
    untriggeredCards,
    textThinningReport: {
      baselineTotalTokens: baseTokens,
      thinnedTotalTokens: thinnedTokens,
      netTokensSaved,
      netTokenReductionPct,
      baselinePromptChars: baseChars,
      thinnedPromptChars: thinnedChars,
      netCharsSaved,
      netCharReductionPct,
      catalogStaticCharsBefore,
      catalogStaticCharsAfter,
      catalogStaticCharsSaved: catalogStaticCharsBefore - catalogStaticCharsAfter,
      salvageSignalsBefore: baseSalvage,
      salvageSignalsAfter: thinnedSalvage,
      salvagePreservedPct: baseSalvage > 0 ? +((Math.min(baseSalvage, thinnedSalvage) / baseSalvage) * 100).toFixed(2) : 100,
      allSalvagePreserved: thinnedSalvage >= baseSalvage && thinnedReplay.summary.gatedButFailedHits <= baseline.summary.gatedButFailedHits,
      verdictCounts,
    },
  };
}

export function formatAblationTerminal(report) {
  const tr = report.textThinningReport;
  const lines = [
    '=== cortico-self-evo Step 5 卡片边际效用消融裁判 ===',
    `模拟轮次: ${report.roundsSimulated} | 调用数: ${report.callsScanned} | 触发卡片数: ${report.triggeredCardCount}`,
    `净文本削薄: Token ${tr.baselineTotalTokens} -> ${tr.thinnedTotalTokens} (净省 ${tr.netTokensSaved >= 0 ? '+' : ''}${tr.netTokensSaved} tok, -${tr.netTokenReductionPct}%) | 字符 ${tr.baselinePromptChars} -> ${tr.thinnedPromptChars} (净省 ${tr.netCharsSaved} chars, -${tr.netCharReductionPct}%)`,
    `关键挽救保留: ${tr.salvageSignalsBefore} -> ${tr.salvageSignalsAfter} (${tr.salvagePreservedPct}%, allPreserved=${tr.allSalvagePreserved}) | 静态目录削薄: -${tr.catalogStaticCharsSaved} chars`,
    '',
    'Reflex ID                        | Trig | EstTok | Salv | Salv/1k | NetSaved | Verdict',
    '-'.repeat(98),
  ];

  for (const c of report.cards) {
    lines.push([
      c.reflexId.padEnd(32),
      String(c.triggers).padStart(4),
      String(c.estTokens).padStart(6),
      String(c.salvageHits).padStart(4),
      String(c.salvagePer1kTok).padStart(7),
      String(c.netTokenSavedIfThinned).padStart(8),
      c.ablationVerdict,
    ].join(' | '));
  }

  const protectedUntrig = report.untriggeredCards.filter((u) => u.protectedRedline);
  if (protectedUntrig.length > 0) {
    lines.push('', `未触发但受保护红线卡 (${protectedUntrig.length}): ${protectedUntrig.map((u) => u.reflexId).join(', ')}`);
  }
  return lines.join('\n');
}
