// Step 4 offline deterministic proposer & counterfactual replay comparator for cortico-self-evo.
// Zero third-party dependencies, zero network calls, zero private paths or user identifiers.

import { taskIdentity } from './evidence.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  isProtectedRedline,
  loadCatalogFiles,
} from './reflex-store.mjs';
import {
  loadReplayBatches,
  runShadowReplay,
} from './replay.mjs';
import {
  deviceResult,
  transportFailed,
  detectCrossWorkspaceWriteMismatches,
  detectShellGravity,
  detectToolSurfaceOverlap,
  extractBadSmells,
  extractPreFlightSignals,
  extractToolErrorCode,
  isBusinessAssertionFailure,
  isToolCallFailed,
} from './telemetry-signals.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));

const IMMUTABLE_GUARDRAIL_BOUNDARIES = Object.freeze([
  'never_mutate_system_prompt_or_session_history',
  'never_ablate_or_retire_pinned_redline_cards',
  'do_not_deploy_on_shadow_evidence',
  'never_auto_edit_auth_or_approval_boundaries',
  'require_schema_lint_and_replay_acceptance_gate',
]);

const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };

function detectLegacyUncooledCatalog(catalogPath) {
  try {
    const parsed = JSON.parse(readFileSync(catalogPath, 'utf8'));
    const items = Array.isArray(parsed) ? parsed : parsed?.reflexes;
    if (!Array.isArray(items)) return false;
    const version = Number(parsed?.schemaVersion ?? 1);
    if (version >= 2) return false;
    return !items.some((r) => (
      r && (
        r.cooldownRounds !== undefined
        || r.triggers?.signalGate !== undefined
      )
    ));
  } catch {
    return false;
  }
}

function collectAnonymizedTelemetry(batches) {
  const toolBuckets = new Map();
  let totalCalls = 0;
  let totalFailed = 0;
  let totalAssertionFailures = 0;
  let crossWorkspaceWriteRuns = 0;
  const crossWorkspaceWriteEvents = [];
  let shellGravityCalls = 0;
  let maxShellGravityStreak = 0;
  let streaksGe2 = 0;
  let heredocCalls = 0;
  let heredocFailures = 0;
  let multilineRunCalls = 0;
  let multilineLenSum = 0;
  let toolSurfaceOverlap = false;
  let builtinFileToolsCount = 0;
  let workspaceToolsCount = 0;
  let hasWorkspaceReadOrSearch = false;
  const shellReadCommandCounts = new Map();
  const deviceResults = {};
  let transportFailures = 0;

  const ensureTool = (name) => {
    if (!toolBuckets.has(name)) {
      toolBuckets.set(name, {
        tool: name,
        failedTasks: new Set(),
        calls: 0,
        failures: 0,
        assertionFailures: 0,
        errorCodes: new Map(),
        smells: new Map(),
      });
    }
    return toolBuckets.get(name);
  };

  for (const batch of batches) {
    for (const runEntry of batch.runs) {
      const observedTools = new Set(runEntry.records.map((r) => r.tool).filter(Boolean));
      const surface = detectToolSurfaceOverlap(runEntry.allowedTools ?? observedTools);
      if (surface.overlap) toolSurfaceOverlap = true;
      const crossWorkspace = detectCrossWorkspaceWriteMismatches(runEntry.records);
      if (crossWorkspace.detected) {
        crossWorkspaceWriteRuns += 1;
        crossWorkspaceWriteEvents.push(...crossWorkspace.events);
      }
      builtinFileToolsCount = Math.max(builtinFileToolsCount, surface.builtinFileTools.length);
      workspaceToolsCount = Math.max(workspaceToolsCount, surface.workspaceTools.length);
      if (surface.hasWorkspaceReadOrSearch) hasWorkspaceReadOrSearch = true;

      let streak = 0;
      let countedCurrentStreak = false;

      for (const rec of runEntry.records) {
        const tool = String(rec.tool || 'unknown');
        totalCalls += 1;
        const tb = ensureTool(tool);
        tb.calls += 1;
        const task = taskIdentity(rec);
        const device = deviceResult(rec);
        if (transportFailed(rec)) transportFailures++;
        if (device) deviceResults[device] = (deviceResults[device] ?? 0) + 1;

        const failed = isToolCallFailed(rec);
        const errCode = extractToolErrorCode(rec.receipt, failed);
        const smells = extractBadSmells(tool, rec.args, rec.receipt, failed);
        const preSignals = extractPreFlightSignals(tool, rec.args);

        if (failed) {
          totalFailed += 1;
          tb.failures += 1;
          if (task) tb.failedTasks.add(task);
        } else if (isBusinessAssertionFailure(rec)) {
          totalAssertionFailures += 1;
          tb.assertionFailures += 1;
        }
        if (errCode) {
          tb.errorCodes.set(errCode, (tb.errorCodes.get(errCode) ?? 0) + 1);
        } else if (failed && tool === 'workspace_run') {
          tb.errorCodes.set('NONZERO_EXIT', (tb.errorCodes.get('NONZERO_EXIT') ?? 0) + 1);
        }
        for (const sm of smells) {
          tb.smells.set(sm, (tb.smells.get(sm) ?? 0) + 1);
        }

        if (tool === 'workspace_run') {
          const scriptText = typeof rec.args?.script === 'string' ? rec.args.script : '';
          if (scriptText.includes('\n')) {
            multilineRunCalls += 1;
            multilineLenSum += scriptText.length;
          }
          if (preSignals.includes('wire_heredoc_or_quote_risk')) {
            heredocCalls += 1;
            if (failed) heredocFailures += 1;
          }
          const grav = detectShellGravity(tool, rec.args);
          if (grav.isShellGravity) {
            shellGravityCalls += 1;
            streak += 1;
            if (streak > maxShellGravityStreak) maxShellGravityStreak = streak;
            if (streak >= 2 && !countedCurrentStreak) {
              streaksGe2 += 1;
              countedCurrentStreak = true;
            }
            for (const cmd of grav.commands) {
              shellReadCommandCounts.set(cmd, (shellReadCommandCounts.get(cmd) ?? 0) + 1);
            }
          } else {
            streak = 0;
            countedCurrentStreak = false;
          }
        } else if (tool === 'workspace_read' || tool === 'workspace_search' || tool === 'workspace_edit' || tool === 'workspace_write') {
          streak = 0;
          countedCurrentStreak = false;
        }
      }
    }
  }

  const tools = [...toolBuckets.values()]
    .map((tb) => ({
      tool: tb.tool,
      independentFailedTasks: tb.failedTasks.size,
      calls: tb.calls,
      failures: tb.failures,
      assertionFailures: tb.assertionFailures,
      failureRatePct: tb.calls > 0 ? +((tb.failures / tb.calls) * 100).toFixed(2) : 0,
      errorCodes: Object.fromEntries([...tb.errorCodes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
      smells: Object.fromEntries([...tb.smells.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    }))
    .sort((a, b) => (b.failures - a.failures) || (b.calls - a.calls) || a.tool.localeCompare(b.tool));

  const workspaceRunCalls = toolBuckets.get('workspace_run')?.calls ?? 0;
  const workspaceReadCalls = toolBuckets.get('workspace_read')?.calls ?? 0;
  const workspaceSearchCalls = toolBuckets.get('workspace_search')?.calls ?? 0;

  const topShellReadCommands = [...shellReadCommandCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([command, count]) => ({ command, count }));

  return {
    totalCalls,
    deviceResults,
    transportFailures,
    totalFailed,
    totalAssertionFailures,
    assertionFailures: totalAssertionFailures,
    businessCheckFailures: totalAssertionFailures,
    failureLayers: {
      toolFailures: totalFailed,
      assertionFailures: totalAssertionFailures,
      businessCheckFailures: totalAssertionFailures,
    },
    crossWorkspaceWrite: {
      detected: crossWorkspaceWriteRuns > 0,
      runs: crossWorkspaceWriteRuns,
      count: crossWorkspaceWriteEvents.length,
      signal: crossWorkspaceWriteEvents.length > 0 ? 'cross_workspace_write_mismatch' : null,
      hint: crossWorkspaceWriteEvents.length > 0 ? crossWorkspaceWriteEvents[0].hint : '',
      events: crossWorkspaceWriteEvents,
    },
    tools,
    shellGravity: {
      calls: shellGravityCalls,
      workspaceRunCalls,
      workspaceRunSharePct: totalCalls > 0 ? +((workspaceRunCalls / totalCalls) * 100).toFixed(2) : 0,
      gravityShareOfRunsPct: workspaceRunCalls > 0 ? +((shellGravityCalls / workspaceRunCalls) * 100).toFixed(2) : 0,
      workspaceReadCalls,
      workspaceSearchCalls,
      maxStreak: maxShellGravityStreak,
      streaksGe2,
      topShellReadCommands,
      toolSurfaceOverlap,
      builtinFileToolsCount,
      workspaceToolsCount,
      hasWorkspaceReadOrSearch,
    },
    scriptSolidification: {
      heredocCalls,
      heredocFailures,
      multilineRunCalls,
      avgMultilineChars: multilineRunCalls > 0 ? Math.round(multilineLenSum / multilineRunCalls) : 0,
    },
  };
}

/**
 * Generates deterministic, offline improvement proposals with quantified evidence,
 * pre-registered falsifiable predictions, and immutable guardrail markers.
 */
export function proposeImprovements({
  input,
  stream = 'all',
  catalogPath = DEFAULT_CATALOG_PATH,
  extraCatalogPaths = [],
  hours = undefined,
  nowMs = undefined,
  respectCooldowns = true,
  maxTokensPerSession = 2400,
  maxCardsPerRound = 2,
} = {}) {
  if (!input || (Array.isArray(input) && input.length === 0)) {
    throw new Error('proposeImprovements requires a valid input path or array of paths');
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const catalogPaths = [catalogPath, ...(extraCatalogPaths || [])].filter(Boolean);
  const catalog = loadCatalogFiles(catalogPaths, 'propose');
  const catalogMap = new Map(catalog.map((r) => [r.id, r]));

  const { batches } = loadReplayBatches({ input, stream, hours, nowMs: effectiveNowMs });
  const telemetry = collectAnonymizedTelemetry(batches);
  const replay = runShadowReplay({
    input,
    stream,
    hours,
    catalogPath,
    extraCatalogPaths,
    nowMs: effectiveNowMs,
    respectCooldowns,
    maxTokensPerSession,
    maxCardsPerRound,
  });

  const proposals = [];
  const totalRounds = Math.max(1, replay.summary.totalRoundsSimulated);

  // 1) Noisy reflex tightening / cooldown proposals
  for (const rb of replay.byReflex) {
    const reflex = catalogMap.get(rb.reflexId);
    if (!reflex) continue;

    const triggerRatePct = +((rb.shadowTriggers / totalRounds) * 100).toFixed(2);
    const tokenSharePct = replay.summary.totalEstTokens > 0
      ? +((rb.estTokens / replay.summary.totalEstTokens) * 100).toFixed(2)
      : 0;
    const salvageEvents = rb.matchedErrorFacts;
    const salvageRatePct = rb.shadowTriggers > 0
      ? +((salvageEvents / rb.shadowTriggers) * 100).toFixed(2)
      : 0;
    const hasSignalGate = Boolean(reflex.triggers?.signalGate);
    const protectedRedline = isProtectedRedline(reflex);

    const isUnGatedNoisy = !hasSignalGate && rb.shadowTriggers >= Math.max(3, Math.ceil(totalRounds * 0.15)) && salvageRatePct < 25;
    const isHighTokenDensity = rb.shadowTriggers >= 5 && rb.estTokens >= 360 && salvageRatePct < 20;

    if (protectedRedline || reflex.triggers.signalGate?.errorOnly
        || (!isUnGatedNoisy && !isHighTokenDensity)) continue;

    const targetCooldown = Math.max(reflex.cooldownRounds || 0, reflex.stage === 'caution' ? 6 : 4);
    const recommendedAction = !hasSignalGate
        ? 'add_precision_gate_and_cooldown'
        : 'increase_cooldown_or_thin_to_L2';
    const priority = !hasSignalGate && triggerRatePct >= 40 ? 'P0' : (!hasSignalGate || rb.estTokens >= 450 ? 'P1' : 'P2');
    const expectedReductionPct = !hasSignalGate ? 70 : 30;
    const expectedTargetTokens = Math.round(rb.estTokens * (1 - expectedReductionPct / 100));

    proposals.push({
      id: `prop-noise-${rb.reflexId}`,
      category: 'noisy_reflex_tightening',
      priority,
      title: `Measure the cost of frequent hints from "${rb.reflexId}"`,
      target: {
        reflexId: rb.reflexId,
        tool: reflex.triggers?.tools?.[0] || null,
        worldId: reflex.worldId,
        protectedRedline,
      },
      recommendedAction,
      rationale: !hasSignalGate
        ? `Triggered ${rb.shadowTriggers}/${totalRounds} rounds (${triggerRatePct}%) without a precision signalGate while yielding ${salvageRatePct}% error fact coverage (${rb.estTokens} tok).`
        : `Consumed ${rb.estTokens} tok (${tokenSharePct}% of session injection) across ${rb.shadowTriggers} triggers; increasing cooldown (${reflex.cooldownRounds} -> ${targetCooldown}) or defaulting to L2 can be evaluated offline.`,
      evidence: {
        independentTasks: rb.independentTasks,
        shadowTriggers: rb.shadowTriggers,
        totalRounds,
        triggerRatePct,
        estTokens: rb.estTokens,
        tokenSharePct,
        preFlightSalvageable: rb.preFlightSalvageable,
        next1to3SameFailure: rb.next1to3SameFailure,
        errorRecoveries: rb.errorRecoveries,
        salvageRatePct,
        currentCooldownRounds: reflex.cooldownRounds ?? 0,
        hasSignalGate,
      },
      prediction: {
        metric: 'reflex_est_tokens',
        baselineValue: rb.estTokens,
        expectedTarget: `<= ${expectedTargetTokens} tok (-${expectedReductionPct}%)`,
        expectedDeltaPct: -expectedReductionPct,
        acceptanceGate: {
          minTokenReductionPct: !hasSignalGate ? 60 : 20,
          maxSalvageDrop: 0,
          maxGateMissIncrease: 0,
        },
        rollbackThreshold: {
          maxSalvageDrop: 1,
          maxGateMissIncrease: 1,
          maxLatencyP95Ms: 2.0,
        },
      },
      guardrails: {
        protectedRedline,
        autoApplyAllowed: false,
        offlineTrialAllowed: rb.independentTasks > 0,
        requiresLintPass: true,
        requiresCompareAcceptance: true,
        immutableBoundaries: [...IMMUTABLE_GUARDRAIL_BOUNDARIES],
      },
      suggestedPatch: {
        reflexId: rb.reflexId,
        cooldownRounds: targetCooldown,
        ...(!hasSignalGate ? { recommendSignalGate: true } : { preferLevel: 'L2' }),
      },
    });
  }

  // Counts of shell reads describe activity, not an error or a preferred route.
  const cw = telemetry.crossWorkspaceWrite;
  if (cw.detected) {
    proposals.push({
      id: 'prop-cross-workspace-write-mismatch',
      category: 'tool_surface_confusion_and_path_scope',
      priority: 'P1',
      title: 'Prevent write_file (persona dir) vs workspace_* (workspace dir) cross-directory mismatch',
      target: { reflexId: null, tool: 'write_file', worldId: null, protectedRedline: false },
      recommendedAction: 'compare_write_and_verification_roots',
      rationale: `Detected ${cw.count} write_file -> workspace_* verify mismatch event(s) across ${cw.runs} run(s); write_file writes to the persona directory while workspace_* tools read/write the workspace directory. ${cw.hint}`,
      evidence: { runs: cw.runs, count: cw.count, signal: cw.signal, reasons: cw.events.map((e) => e.reason) },
      prediction: {
        metric: 'cross_workspace_write_mismatch_events',
        baselineValue: cw.count,
        expectedTarget: '0 cross-directory write/verify mismatches',
        expectedDeltaPct: -100,
        acceptanceGate: { maxMismatchEvents: 0, requireToolScopeHintCoverage: true },
        rollbackThreshold: { mismatchEventsIncrease: 1, maxLatencyP95Ms: 2.0 },
      },
      guardrails: {
        protectedRedline: false,
        autoApplyAllowed: false,
        requiresLintPass: true,
        requiresCompareAcceptance: true,
        immutableBoundaries: [...IMMUTABLE_GUARDRAIL_BOUNDARIES],
      },
    });
  }

  // 3) High-failure tool root-cause & pre-flight / kit solidification proposals
  for (const tb of telemetry.tools) {
    if (tb.failures === 0) continue;
    // Retries explain cost. Only independently identified tasks increase priority.
    const priority = tb.independentFailedTasks >= 3 ? 'P0' : tb.independentFailedTasks >= 2 ? 'P1' : 'P2';
    const topCodes = Object.keys(tb.errorCodes);
    const topSmells = Object.keys(tb.smells);

    const recommendedAction = 'inspect_failed_receipts';
    const rationale = `Tool "${tb.tool}" returned ${tb.failures} failures in ${tb.calls} calls across ${tb.independentFailedTasks} identified failed tasks. No cause is established.`;
    const targetFailures = Math.max(0, Math.floor(tb.failures * 0.5));
    proposals.push({
      id: `prop-fail-${tb.tool}`,
      category: 'failure_root_cause_and_kit',
      priority,
      title: `Review "${tb.tool}" failures (${topCodes.join(', ') || topSmells.join(', ') || 'execution_error'})`,
      target: {
        reflexId: null,
        tool: tb.tool,
        worldId: null,
        protectedRedline: false,
      },
      recommendedAction,
      rationale,
      evidence: {
        tool: tb.tool,
        independentFailedTasks: tb.independentFailedTasks,
        calls: tb.calls,
        failures: tb.failures,
        failureRatePct: tb.failureRatePct,
        errorCodes: tb.errorCodes,
        smells: tb.smells,
        ...(tb.tool === 'workspace_run' ? telemetry.scriptSolidification : {}),
      },
      prediction: {
        metric: `${tb.tool}_failures`,
        baselineValue: tb.failures,
        expectedTarget: `<= ${targetFailures} failures (-50% or better)`,
        expectedDeltaPct: -50,
        acceptanceGate: {
          maxFailuresAllowed: targetFailures,
          requireObservedOutcome: true,
        },
        rollbackThreshold: {
          failureRateIncreasePct: 10,
          maxLatencyP95Ms: 2.0,
        },
      },
      guardrails: {
        protectedRedline: false,
        autoApplyAllowed: false,
        requiresLintPass: true,
        requiresCompareAcceptance: true,
        immutableBoundaries: [...IMMUTABLE_GUARDRAIL_BOUNDARIES],
      },
    });
  }

  for (const proposal of proposals) {
    proposal.prediction.acceptanceGate.targetStream = stream;
    proposal.evidence.evidenceKind = 'shadow_replay';
    proposal.evidence.measuredBenefit = null;
  }
  proposals.sort((a, b) => (
    (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9)
    || a.category.localeCompare(b.category)
    || a.id.localeCompare(b.id)
  ));

  return {
    generatedAt: new Date(effectiveNowMs).toISOString(),
    evidenceKind: 'shadow_replay',
    measuredBenefit: null,
    streamFilter: stream,
    catalogCount: catalog.length,
    replaySummary: replay.summary,
    latencyMs: replay.latencyMs,
    telemetry,
    proposalCount: proposals.length,
    proposals,
    immutableGuardrails: [...IMMUTABLE_GUARDRAIL_BOUNDARIES],
  };
}

export function formatProposalsTerminal(report) {
  const s = report.replaySummary;
  const sg = report.telemetry.shellGravity;
  const lines = [
    '=== cortico-self-evo Step 4 离线自发起提案报告 ===',
    `扫描调用: ${s.totalCallsScanned} | 模拟轮次: ${s.totalRoundsSimulated} | 失败调用: ${s.failedCallsObserved} | 路由延迟 p95=${report.latencyMs.p95Ms}ms`,
    `当前影子注入: ${s.shadowTriggeredRounds}/${s.totalRoundsSimulated} 轮 (${s.shadowTriggerRatePct}%) | 估算 Token: ${s.totalEstTokens} tok | 均值 ${s.avgEstTokensPerAllRounds} tok/轮`,
    `Shell Gravity: ${sg.calls} 次纯读搜 (最长连续=${sg.maxStreak}) | 工具面重叠=${sg.toolSurfaceOverlap ? '是' : '否'} | 轻推触发=${s.shellGravityNudges} 次`,
    `生成提案总数: ${report.proposalCount}`,
    '',
  ];

  for (const p of report.proposals) {
    lines.push(`[${p.priority}] (${p.category}) ${p.id}: ${p.title}`);
    lines.push(`  Action: ${p.recommendedAction} | Redline=${p.guardrails.protectedRedline} | AutoApply=${p.guardrails.autoApplyAllowed}`);
    lines.push(`  Rationale: ${p.rationale}`);
    lines.push(`  Prediction: ${p.prediction.metric} => ${p.prediction.expectedTarget} (Rollback: ${JSON.stringify(p.prediction.rollbackThreshold)})`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

/**
 * Runs deterministic counterfactual shadow replay comparing baseline vs candidate catalogs
 * over the exact same input log, checking pre-registered acceptance gates.
 */
export function compareCatalogs({
  input,
  stream = 'all',
  baselineCatalogPath = DEFAULT_CATALOG_PATH,
  candidateCatalogPath = DEFAULT_CATALOG_PATH,
  hours = undefined,
  nowMs = undefined,
  minTokenReductionPct = 60,
  respectBaselineCooldowns = 'auto',
  maxTokensPerSession = 2400,
  maxCardsPerRound = 2,
} = {}) {
  if (!input || (Array.isArray(input) && input.length === 0)) {
    throw new Error('compareCatalogs requires a valid input path or array of paths');
  }
  if (!baselineCatalogPath || !existsSync(baselineCatalogPath)) {
    throw new Error(`Baseline catalog not found: ${baselineCatalogPath}`);
  }
  if (!candidateCatalogPath || !existsSync(candidateCatalogPath)) {
    throw new Error(`Candidate catalog not found: ${candidateCatalogPath}`);
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const isLegacyBaseline = respectBaselineCooldowns === 'auto'
    ? detectLegacyUncooledCatalog(baselineCatalogPath)
    : !Boolean(respectBaselineCooldowns);

  const baseFacts = new Set();
  const candidateFacts = new Set();
  const baseline = runShadowReplay({
    coverage: baseFacts,
    input,
    stream,
    hours,
    catalogPath: baselineCatalogPath,
    nowMs: effectiveNowMs,
    respectCooldowns: !isLegacyBaseline,
    maxTokensPerSession: isLegacyBaseline ? Infinity : maxTokensPerSession,
    maxCardsPerRound,
  });

  const candidate = runShadowReplay({
    coverage: candidateFacts,
    input,
    stream,
    hours,
    catalogPath: candidateCatalogPath,
    nowMs: effectiveNowMs,
    respectCooldowns: true,
    maxTokensPerSession,
    maxCardsPerRound,
  });

  const bs = baseline.summary;
  const cs = candidate.summary;

  const tokenDelta = cs.totalEstTokens - bs.totalEstTokens;
  const tokenReductionPct = bs.totalEstTokens > 0
    ? +(((bs.totalEstTokens - cs.totalEstTokens) / bs.totalEstTokens) * 100).toFixed(2)
    : 0;
  const triggerRoundDelta = cs.shadowTriggeredRounds - bs.shadowTriggeredRounds;
  const triggerRateDeltaPts = +(cs.shadowTriggerRatePct - bs.shadowTriggerRatePct).toFixed(2);
  const p95DeltaMs = +(candidate.latencyMs.p95Ms - baseline.latencyMs.p95Ms).toFixed(4);

  const baseMap = new Map(baseline.byReflex.map((r) => [r.reflexId, r]));
  const candMap = new Map(candidate.byReflex.map((r) => [r.reflexId, r]));
  const allReflexIds = [...new Set([...baseMap.keys(), ...candMap.keys()])].sort();

  const reflexDiff = allReflexIds.map((id) => {
    const b = baseMap.get(id);
    const c = candMap.get(id);
    const bTrig = b?.shadowTriggers ?? 0;
    const cTrig = c?.shadowTriggers ?? 0;
    const bTok = b?.estTokens ?? 0;
    const cTok = c?.estTokens ?? 0;
    return {
      reflexId: id,
      baselineTriggers: bTrig,
      candidateTriggers: cTrig,
      deltaTriggers: cTrig - bTrig,
      baselineTokens: bTok,
      candidateTokens: cTok,
      deltaTokens: cTok - bTok,
      baselineRealSalvage: 0,
      candidateRealSalvage: 0,
      baselineIndependentTasks: b?.independentTasks ?? 0,
      candidateIndependentTasks: c?.independentTasks ?? 0,
      baselineErrorFacts: b?.matchedErrorFacts ?? 0,
      candidateErrorFacts: c?.matchedErrorFacts ?? 0,
    };
  });

  const lostErrorFacts = [...baseFacts].filter(key => !candidateFacts.has(key)).length;
  const sufficientEvidence = bs.totalEstTokens > 0 && cs.totalCallsScanned > 0 && bs.independentTriggeredTasks > 0;
  const tokenReductionPass = sufficientEvidence && tokenReductionPct >= minTokenReductionPct;
  const salvageRecallPreserved = sufficientEvidence && lostErrorFacts === 0 && cs.matchedErrorFacts >= bs.matchedErrorFacts
    && reflexDiff.every(r => r.candidateErrorFacts >= r.baselineErrorFacts)
    && cs.gatedButFailedHits <= bs.gatedButFailedHits;
  const shellGravityGatePass = null; // historical field, no tool-choice gate
  const latencySlaPass = candidate.latencyMs.samples > 0 && candidate.latencyMs.p95Ms < 2.0;
  const overallPass = tokenReductionPass && salvageRecallPreserved && latencySlaPass;

  return {
    generatedAt: new Date(effectiveNowMs).toISOString(),
    evidenceKind: 'shadow_replay',
    measuredBenefit: null,
    streamFilter: stream,
    baselinePolicy: isLegacyBaseline ? 'legacy-v0.1-uncooled' : 'catalog-declared',
    roundsSimulated: cs.totalRoundsSimulated,
    callsScanned: cs.totalCallsScanned,
    baseline: {
      summary: bs,
      latencyMs: baseline.latencyMs,
      byChannel: baseline.byChannel,
    },
    candidate: {
      summary: cs,
      latencyMs: candidate.latencyMs,
      byChannel: candidate.byChannel,
    },
    diff: {
      triggeredRounds: {
        baseline: bs.shadowTriggeredRounds,
        candidate: cs.shadowTriggeredRounds,
        delta: triggerRoundDelta,
        triggerRateBaselinePct: bs.shadowTriggerRatePct,
        triggerRateCandidatePct: cs.shadowTriggerRatePct,
        triggerRateDeltaPts,
      },
      estTokens: {
        baseline: bs.totalEstTokens,
        candidate: cs.totalEstTokens,
        delta: tokenDelta,
        reductionPct: tokenReductionPct,
        avgPerAllRoundsBaseline: bs.avgEstTokensPerAllRounds,
        avgPerAllRoundsCandidate: cs.avgEstTokensPerAllRounds,
      },
      latencyP95Ms: {
        baseline: baseline.latencyMs.p95Ms,
        candidate: candidate.latencyMs.p95Ms,
        deltaMs: p95DeltaMs,
        slaTargetMs: 2.0,
      },
      salvageSignals: {
        lostErrorFacts,
        baselineErrorFacts: bs.matchedErrorFacts,
        candidateErrorFacts: cs.matchedErrorFacts,
        preFlightBaseline: bs.preFlightSalvageableHits,
        preFlightCandidate: cs.preFlightSalvageableHits,
        errorRecoveryBaseline: bs.errorChannelRecoveries,
        errorRecoveryCandidate: cs.errorChannelRecoveries,
        realSalvageBaseline: 0,
        realSalvageCandidate: 0,
        deltaRealSalvage: 0,
        gatedButFailedBaseline: bs.gatedButFailedHits,
        gatedButFailedCandidate: cs.gatedButFailedHits,
      },
      shellGravity: {
        shellGravityCalls: cs.shellGravityCalls,
        maxShellGravityStreak: cs.maxShellGravityStreak,
        toolSurfaceOverlap: cs.toolSurfaceOverlap,
        nudgeBaseline: bs.shellGravityNudges,
        nudgeCandidate: cs.shellGravityNudges,
        deltaNudge: cs.shellGravityNudges - bs.shellGravityNudges,
      },
    },
    reflexDiff,
    acceptance: {
      minTokenReductionPct,
      sufficientEvidence,
      tokenReductionPass,
      salvageRecallPreserved,
      shellGravityGatePass,
      latencySlaPass,
      overallPass,
    },
  };
}

export function formatCompareTerminal(report) {
  const d = report.diff;
  const a = report.acceptance;
  const lines = [
    `=== cortico-self-evo 反事实回放对比 (baselinePolicy=${report.baselinePolicy}) ===`,
    `样本规模: ${report.callsScanned} 次调用 / ${report.roundsSimulated} 轮`,
    '',
    '指标对比 (Baseline vs Candidate):',
    `  - 触发轮次:      ${d.triggeredRounds.baseline} (${d.triggeredRounds.triggerRateBaselinePct}%) -> ${d.triggeredRounds.candidate} (${d.triggeredRounds.triggerRateCandidatePct}%)  [delta=${d.triggeredRounds.delta}, ${d.triggeredRounds.triggerRateDeltaPts} pts]`,
    `  - 估算注入 Token: ${d.estTokens.baseline} tok -> ${d.estTokens.candidate} tok  [delta=${d.estTokens.delta} tok, 降幅=${d.estTokens.reductionPct}%]`,
    `  - 全局均摊 Token: ${d.estTokens.avgPerAllRoundsBaseline} tok/轮 -> ${d.estTokens.avgPerAllRoundsCandidate} tok/轮`,
    `  - p95 路由延迟:   ${d.latencyP95Ms.baseline}ms -> ${d.latencyP95Ms.candidate}ms  [delta=${d.latencyP95Ms.deltaMs}ms, SLA<2.0ms]`,
    `  - 回放信号: 同目标重复失败 ${d.salvageSignals.preFlightBaseline}->${d.salvageSignals.preFlightCandidate} | 丢失错误事实 ${d.salvageSignals.lostErrorFacts} | 实际收益未测 | 漏杀 ${d.salvageSignals.gatedButFailedBaseline}->${d.salvageSignals.gatedButFailedCandidate}`,
    `  - Shell Gravity: 纯读搜=${d.shellGravity.shellGravityCalls}次 (最长连续=${d.shellGravity.maxShellGravityStreak}, 工具面重叠=${d.shellGravity.toolSurfaceOverlap ? '是' : '否'}) | 轻推 ${d.shellGravity.nudgeBaseline}->${d.shellGravity.nudgeCandidate}`,
    '',
    '分卡片 Diff:',
    'Reflex ID                        | BaseTrig | CandTrig | Delta | BaseTok | CandTok | DeltaTok | BaseSalv | CandSalv',
    '-'.repeat(114),
  ];

  for (const r of report.reflexDiff) {
    lines.push([
      r.reflexId.padEnd(32),
      String(r.baselineTriggers).padStart(8),
      String(r.candidateTriggers).padStart(8),
      String(r.deltaTriggers).padStart(5),
      String(r.baselineTokens).padStart(7),
      String(r.candidateTokens).padStart(7),
      String(r.deltaTokens).padStart(8),
      String(r.baselineErrorFacts).padStart(8),
      String(r.candidateErrorFacts).padStart(8),
    ].join(' | '));
  }

  lines.push(
    '',
    `预注册验收门槛: Token降幅>=${a.minTokenReductionPct}% [${a.tokenReductionPass ? 'PASS' : 'FAIL'}] | 错误覆盖保持 [${a.salvageRecallPreserved ? 'PASS' : 'FAIL'}] | p95<2.0ms [${a.latencySlaPass ? 'PASS' : 'FAIL'}]`,
    `最终裁决: ${a.overallPass ? 'PASS' : 'FAIL'}`,
  );
  return lines.join('\n');
}
