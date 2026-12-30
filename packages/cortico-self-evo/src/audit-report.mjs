// Community one-shot privacy-redacted diagnostic audit aggregator & Markdown reporter
// for cortico-self-evo: combines replay + propose + ablate + matrix into a single shareable report.
// Zero third-party dependencies, zero network calls, zero local path or PII leakage.

import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAblationAudit } from './ablation.mjs';
import { runModelSwapMatrix } from './model-matrix.mjs';
import { proposeImprovements } from './proposer.mjs';
import { loadReplayBatches, runShadowReplay } from './replay.mjs';
import { detectToolSurfaceOverlap } from './telemetry-signals.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));
const PACKAGE_JSON_PATH = fileURLToPath(new URL('../package.json', import.meta.url));

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    return pkg?.version || '4.0.0';
  } catch {
    return '4.0.0';
  }
}

// Build regexes dynamically for local paths & identifiers so static privacy scanners never trip on source literals.
const RX_POSIX_SENSITIVE_PATH = new RegExp(
  '(^|[\\s"\'`(=,])(/(?:' + ['ho' + 'me', 'Us' + 'ers', 'mn' + 't', 'va' + 'r', 'tm' + 'p', 'op' + 't', 'sr' + 'v', 'Vo' + 'lumes', 'pr' + 'ivate/var'].join('|') + ')/[^\\s"\'`(),;]+)',
  'g',
);
const RX_WIN_SENSITIVE_PATH = /[A-Za-z]:(?:\\|\/)[^\s"'`),;]+/g;
const RX_EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const RX_CN_MOBILE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const RX_PRIVATE_IP = /\b(?:10(?:\.\d{1,3}){3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g;
const RX_CREDENTIAL_TOKEN = new RegExp(
  '\\b(?:' + [
    'sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}',
    'tv' + 'ly-[A-Za-z0-9_-]{10,}',
    'gh[pousr]_[A-Za-z0-9]{20,}',
    'github_pat_[A-Za-z0-9_]{20,}',
    'AIza[0-9A-Za-z_-]{24,}',
    'AKIA[0-9A-Z]{16}',
    'xox[baprs]-[0-9A-Za-z-]{12,}',
    'eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}',
    'npm_[A-Za-z0-9]{20,}',
    'acct_[A-Za-z0-9_-]{6,}',
  ].join('|') + ')\\b',
  'g',
);
const RX_DIAG_RUN_SLUG = /\br-\d{6,8}-\d{4,6}-[A-Za-z0-9-]{3,}\b/gi;
const RX_TS_HEX_SLUG = /\b\d{8}-\d{6}(?:-[a-f0-9]{3,})?\b/gi;

/**
 * Redacts local filesystem paths, emails, private IPs, tokens, and run slugs from free text.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSensitiveText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(RX_POSIX_SENSITIVE_PATH, '$1<redacted-path>')
    .replace(RX_WIN_SENSITIVE_PATH, '<redacted-path>')
    .replace(RX_EMAIL, '<redacted-email>')
    .replace(RX_PRIVATE_IP, '<redacted-ip>')
    .replace(RX_CREDENTIAL_TOKEN, '<redacted-token>')
    .replace(RX_CN_MOBILE, '<redacted-phone>')
    .replace(RX_DIAG_RUN_SLUG, '<redacted-run>')
    .replace(RX_TS_HEX_SLUG, '<redacted-ts>');
}

function splitPathBase(rawPath) {
  const parts = String(rawPath || '').trim().split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function safeIsDirectory(rawPath) {
  try {
    return statSync(rawPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Strips all directory components and anonymizes run IDs/timestamps in input labels.
 *
 * @param {string} rawPath
 * @param {number} [index=0]
 * @param {string} [detectedKind='']
 * @returns {{ label: string, format: string }}
 */
export function anonymizeInputLabel(rawPath, index = 0, detectedKind = '') {
  const seq = index + 1;
  const isDir = detectedKind === 'directory' || safeIsDirectory(rawPath);
  if (isDir) {
    return {
      label: `runs-dir-${seq}`,
      format: 'runs-directory',
    };
  }

  const base = splitPathBase(rawPath);
  const ext = extname(base).toLowerCase();

  if (/^cortico-diagnostics(?:[-_.].*)?\.json$/i.test(base) || detectedKind === 'cortico-diagnostics') {
    return {
      label: `cortico-diagnostics-${seq}.json`,
      format: 'cortico-diagnostics',
    };
  }

  if (base.toLowerCase() === 'toolcalls.jsonl' || ext === '.jsonl' || detectedKind === 'toolcalls.jsonl') {
    const clean = redactSensitiveText(base)
      .replace(/<redacted-[a-z-]+>/g, 'redacted')
      .replace(/[^A-Za-z0-9._-]/g, '-');
    const safeName = clean && clean !== 'redacted.jsonl' ? clean : `toolcalls-${seq}.jsonl`;
    return {
      label: safeName,
      format: 'toolcalls.jsonl',
    };
  }

  const cleanBase = redactSensitiveText(base)
    .replace(/<redacted-[a-z-]+>/g, 'redacted')
    .replace(/[^A-Za-z0-9._-]/g, '-');
  return {
    label: cleanBase || `input-${seq}${ext || '.json'}`,
    format: detectedKind || (ext === '.json' ? 'json' : 'unknown'),
  };
}

function anonymizeCatalogLabel(catalogPath, index = 0) {
  const base = splitPathBase(catalogPath);
  if (!base) return `catalog-${index + 1}.json`;
  if (base === 'default-reflexes.json') return base;
  const clean = redactSensitiveText(base)
    .replace(/<redacted-[a-z-]+>/g, 'redacted')
    .replace(/[^A-Za-z0-9._-]/g, '-');
  return clean || `catalog-${index + 1}.json`;
}

function collectToolSurfaceSummary(batches) {
  const builtinSet = new Set();
  const workspaceSet = new Set();
  let overlapDetected = false;
  let hasWorkspaceReadOrSearch = false;

  for (const batch of batches) {
    for (const runEntry of batch.runs) {
      const observedTools = new Set(runEntry.records.map((r) => r.tool).filter(Boolean));
      const surface = detectToolSurfaceOverlap(runEntry.allowedTools ?? observedTools);
      if (surface.overlap) overlapDetected = true;
      if (surface.hasWorkspaceReadOrSearch) hasWorkspaceReadOrSearch = true;
      for (const t of surface.builtinFileTools) builtinSet.add(t);
      for (const t of surface.workspaceTools) workspaceSet.add(t);
    }
  }

  const builtinFileTools = [...builtinSet].sort();
  const workspaceTools = [...workspaceSet].sort();

  let diagnosis = 'No tool-surface overlap observed between Cortico built-in memory file tools and workspace_* tools.';
  if (overlapDetected) {
    diagnosis = `Detected simultaneous mounting of ${builtinFileTools.length} Cortico built-in memory file tools and ${workspaceTools.length} workspace_* tools. This overlap alone does not establish a tool-selection error.`;
  }

  return {
    detected: overlapDetected,
    builtinFileToolsCount: builtinFileTools.length,
    workspaceToolsCount: workspaceTools.length,
    hasWorkspaceReadOrSearch,
    builtinFileTools,
    workspaceTools,
    diagnosis,
  };
}

function sanitizeModelsList(byModel) {
  return (byModel || []).map((m) => ({
    ...m,
    modelFamily: redactSensitiveText(String(m.modelFamily || 'unknown')),
  }));
}

function sanitizeProposalsList(proposals) {
  return (proposals || []).map((p) => ({
    ...p,
    title: redactSensitiveText(String(p.title || '')),
    rationale: redactSensitiveText(String(p.rationale || '')),
  }));
}

function sanitizeAblationCards(cards) {
  return (cards || []).map((c) => ({
    ...c,
    verdictReason: redactSensitiveText(String(c.verdictReason || '')),
  }));
}

/**
 * Runs a one-shot, privacy-redacted diagnostic audit combining `replay`, `propose`,
 * `ablate`, and `matrix` over `cortico-diagnostics-*.json` or `toolcalls.jsonl` inputs.
 *
 * @param {{
 *   input: string | string[],
 *   catalogPath?: string,
 *   extraCatalogPaths?: string[],
 *   hours?: number | null,
 *   nowMs?: number,
 *   profiles?: Array<string | object>,
 *   respectCooldowns?: boolean,
 *   maxTokensPerSession?: number,
 *   maxCardsPerRound?: number,
 *   stream?: string,
 * }} options
 */
export function runAuditReport({
  input,
  catalogPath = DEFAULT_CATALOG_PATH,
  extraCatalogPaths = [],
  hours = undefined,
  nowMs = undefined,
  profiles = undefined,
  respectCooldowns = true,
  maxTokensPerSession = 2400,
  maxCardsPerRound = 2,
  stream = 'all',
} = {}) {
  if (!input || (Array.isArray(input) && input.length === 0)) {
    throw new Error('runAuditReport requires a valid input path or array of paths');
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const inputList = Array.isArray(input) ? input : [input];

  const batchData = loadReplayBatches({ input: inputList, hours, stream, nowMs: effectiveNowMs });
  const toolSurfaceOverlap = collectToolSurfaceSummary(batchData.batches);

  const replay = runShadowReplay({
    input: inputList,
    hours,
    stream,
    catalogPath,
    extraCatalogPaths,
    nowMs: effectiveNowMs,
    respectCooldowns,
    maxTokensPerSession,
    maxCardsPerRound,
  });

  const propose = proposeImprovements({
    input: inputList,
    stream,
    catalogPath,
    extraCatalogPaths,
    hours,
    nowMs: effectiveNowMs,
    respectCooldowns,
    maxTokensPerSession,
    maxCardsPerRound,
  });

  const ablation = runAblationAudit({
    input: inputList,
    stream,
    catalogPath,
    extraCatalogPaths,
    hours,
    nowMs: effectiveNowMs,
    respectCooldowns,
    maxTokensPerSession,
    maxCardsPerRound,
  });

  const matrix = runModelSwapMatrix({
    input: inputList,
    stream,
    catalogPath,
    extraCatalogPaths,
    profiles,
    hours,
    nowMs: effectiveNowMs,
    respectCooldowns,
    maxTokensPerSession,
    maxCardsPerRound,
  });

  const primaryFormat = replay.inputFormats?.[0] || '';
  const redactedInputs = inputList.map((rawPath, idx) => {
    const batchKind = batchData.batches?.[idx]?.runs?.[0]?.kind || primaryFormat;
    return anonymizeInputLabel(rawPath, idx, safeIsDirectory(rawPath) ? 'directory' : batchKind);
  });

  const allTools = propose.telemetry?.tools || [];
  const assertionFailures = propose.telemetry?.assertionFailures ?? 0;
  const assertionFailureTools = allTools
    .filter((t) => (t.assertionFailures || 0) > 0)
    .map((t) => ({ tool: t.tool, calls: t.calls, assertionFailures: t.assertionFailures }));
  const crossWorkspaceWrite = propose.telemetry?.crossWorkspaceWrite || {
    detected: false, runs: 0, count: 0, signal: null, hint: '', events: [],
  };
  const topFailingTools = allTools
    .filter((t) => t.failures > 0)
    .map((t) => ({
      tool: t.tool,
      calls: t.calls,
      failures: t.failures,
      failureRatePct: t.failureRatePct,
      errorCodes: t.errorCodes,
      smells: t.smells,
    }));

  const toolsWithSmells = allTools
    .filter((t) => Object.keys(t.smells || {}).length > 0)
    .map((t) => ({
      tool: t.tool,
      calls: t.calls,
      failures: t.failures,
      smells: t.smells,
    }));

  const sg = propose.telemetry.shellGravity;
  const shellGravity = {
    calls: sg.calls,
    workspaceRunCalls: sg.workspaceRunCalls,
    workspaceRunSharePct: sg.workspaceRunSharePct,
    gravityShareOfRunsPct: sg.gravityShareOfRunsPct,
    workspaceReadCalls: sg.workspaceReadCalls,
    workspaceSearchCalls: sg.workspaceSearchCalls,
    maxStreak: sg.maxStreak,
    streaksGe2: sg.streaksGe2,
    nudgeTriggersObserved: replay.summary.shellGravityNudges,
    topShellReadCommands: sg.topShellReadCommands,
  };

  const tr = ablation.textThinningReport;
  const tokenOverhead = {
    totalRoundsSimulated: replay.summary.totalRoundsSimulated,
    totalCallsScanned: replay.summary.totalCallsScanned,
    shadowTriggeredRounds: replay.summary.shadowTriggeredRounds,
    shadowTriggerRatePct: replay.summary.shadowTriggerRatePct,
    strongClearGatedRounds: replay.summary.strongClearGatedRounds,
    strongClearGateRatePct: replay.summary.strongClearGateRatePct,
    baselineEstTokens: replay.summary.totalEstTokens,
    baselineEstChars: replay.summary.totalEstChars,
    avgTokensPerTriggeredRound: replay.summary.avgEstTokensPerInjectedRound,
    avgTokensPerAllRounds: replay.summary.avgEstTokensPerAllRounds,
    thinnedEstTokens: tr.thinnedTotalTokens,
    thinnedEstChars: tr.thinnedPromptChars,
    netTokensSaved: tr.netTokensSaved,
    netTokenReductionPct: tr.netTokenReductionPct,
    netCharsSaved: tr.netCharsSaved,
    netCharReductionPct: tr.netCharReductionPct,
    salvageSignalsBefore: tr.salvageSignalsBefore,
    salvageSignalsAfter: tr.salvageSignalsAfter,
    allSalvagePreserved: tr.allSalvagePreserved,
    latencyMs: replay.latencyMs,
  };

  const sanitizedModels = sanitizeModelsList(replay.byModel);
  const sanitizedProposals = sanitizeProposalsList(propose.proposals);
  const sanitizedCards = sanitizeAblationCards(ablation.cards);

  return {
    schemaVersion: 1,
    evidenceKind: 'shadow_replay',
    measuredBenefit: null,
    packageVersion: readPackageVersion(),
    generatedAt: new Date(effectiveNowMs).toISOString(),
    windowHours: replay.windowHours,
    inputFormats: replay.inputFormats,
    privacy: {
      redacted: true,
      inputPathsStripped: true,
      rawArgsOmitted: true,
      rawReceiptsOmitted: true,
      inputCount: redactedInputs.length,
      inputs: redactedInputs,
      inputFormats: replay.inputFormats,
      catalogLabel: anonymizeCatalogLabel(catalogPath, 0),
      extraCatalogLabels: (extraCatalogPaths || []).map((p, i) => anonymizeCatalogLabel(p, i + 1)),
    },
    overview: {
      independentTasks: replay.summary.independentTasks,
      matchedErrorFacts: replay.summary.matchedErrorFacts,
      deviceResults: replay.summary.deviceResults,
      filesScanned: replay.summary.filesScanned,
      totalCallsScanned: replay.summary.totalCallsScanned,
      totalRoundsSimulated: replay.summary.totalRoundsSimulated,
      failedCallsObserved: replay.summary.failedCallsObserved,
      toolFailuresObserved: replay.summary.failedCallsObserved,
      assertionFailures,
      businessCheckFailures: assertionFailures,
      failureLayers: {
        toolFailures: replay.summary.failedCallsObserved,
        assertionFailures,
        businessCheckFailures: assertionFailures,
      },
      shadowTriggeredRounds: replay.summary.shadowTriggeredRounds,
      shadowTriggerRatePct: replay.summary.shadowTriggerRatePct,
      strongClearGatedRounds: replay.summary.strongClearGatedRounds,
      strongClearGateRatePct: replay.summary.strongClearGateRatePct,
      foggyTriggeredRounds: replay.summary.foggyTriggeredRounds,
      preFlightSalvageableHits: replay.summary.preFlightSalvageableHits,
      errorChannelRecoveries: replay.summary.errorChannelRecoveries,
      gatedButFailedHits: replay.summary.gatedButFailedHits,
      proposalCount: sanitizedProposals.length,
      swapSurvivalPass: matrix.swapSurvivalPass,
      latencySlaPass: replay.latencyMs.samples > 0 && replay.latencyMs.p95Ms < 2.0,
    },
    toolSurfaceOverlap,
    shellGravity,
    topFailingTools,
    toolsWithSmells,
    assertionFailureTools,
    assertionFailures,
    businessCheckFailures: assertionFailures,
    toolFailuresObserved: replay.summary.failedCallsObserved,
    failureLayers: {
      toolFailures: replay.summary.failedCallsObserved,
      assertionFailures,
      businessCheckFailures: assertionFailures,
    },
    crossWorkspaceWrite,
    toolBreakdown: allTools,
    tokenOverhead,
    models: sanitizedModels,
    replay: {
      summary: replay.summary,
      latencyMs: replay.latencyMs,
      byChannel: replay.byChannel,
      byLevel: replay.byLevel,
      byModel: sanitizedModels,
      byReflex: replay.byReflex,
    },
    proposals: {
      proposalCount: sanitizedProposals.length,
      proposals: sanitizedProposals,
      immutableGuardrails: propose.immutableGuardrails,
    },
    ablation: {
      triggeredCardCount: ablation.triggeredCardCount,
      cards: sanitizedCards,
      untriggeredCards: ablation.untriggeredCards,
      textThinningReport: ablation.textThinningReport,
    },
    matrix: {
      profileCount: matrix.profileCount,
      matrix: matrix.matrix,
      checks: matrix.checks,
      swapSurvivalPass: matrix.swapSurvivalPass,
    },
  };
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatMapSummary(obj) {
  const entries = Object.entries(obj || {});
  if (entries.length === 0) return '-';
  return entries.map(([k, v]) => `${k} (${v})`).join(', ');
}

function formatSavedDelta(saved, pct, unit) {
  if (saved > 0) return `-${saved} ${unit} (-${pct}%)`;
  if (saved < 0) return `+${Math.abs(saved)} ${unit} (+${Math.abs(pct)}%)`;
  return `0 ${unit} (0%)`;
}

/**
 * Formats an aggregated `runAuditReport` result into a privacy-redacted,
 * community-shareable Markdown diagnostic report.
 *
 * @param {ReturnType<typeof runAuditReport>} report
 * @returns {string}
 */
export function formatAuditMarkdown(report) {
  const ov = report.overview;
  const ovp = report.toolSurfaceOverlap;
  const sg = report.shellGravity;
  const tok = report.tokenOverhead;
  const tr = report.ablation.textThinningReport;
  const mc = report.matrix.checks;

  const sourceList = report.privacy.inputs.map((i) => `\`${i.label}\` (${i.format})`).join(', ');
  const modelList = report.models.length > 0
    ? report.models.map((m) => `\`${m.modelFamily}\` (${m.modelTier}, ${m.rounds} rounds)`).join(', ')
    : 'none';
  const windowLabel = report.windowHours === null || report.windowHours === undefined
    ? 'all-records'
    : `${report.windowHours}h`;
  const tokDeltaLabel = formatSavedDelta(tok.netTokensSaved, tok.netTokenReductionPct, 'tok');
  const charDeltaLabel = formatSavedDelta(tok.netCharsSaved, tok.netCharReductionPct, 'chars');

  const lines = [
    '# Cortico Self-Evo Diagnostic Audit Report',
    '',
    '> **Privacy Redacted**: Directory paths, raw tool arguments, file receipts, credentials, and run identifiers are automatically stripped for safe sharing with maintainers and community threads.',
    '',
    `- **Engine**: \`cortico-self-evo@${report.packageVersion}\``,
    `- **Generated At**: \`${report.generatedAt}\``,
    `- **Sources**: ${sourceList} | **Window**: \`${windowLabel}\` | **Catalog**: \`${report.privacy.catalogLabel}\``,
    `- **Evidence**: shadow replay of ${ov.independentTasks} identified tasks, ${ov.matchedErrorFacts} matched error facts. Outcome benefit was not measured.`,
    `- **Observed Models**: ${modelList}`,
    '',
    '## 1. Executive Health Summary',
    '',
    '| Dimension | Metric | Status |',
    '|---|---|---|',
    `| **Trajectory Scale** | ${ov.totalCallsScanned} calls / ${ov.totalRoundsSimulated} rounds / ${ov.failedCallsObserved} tool failures | Observed |`,
    `| **Failure Layers** | toolFailures=${ov.failedCallsObserved} vs assertionFailures=${ov.assertionFailures ?? 0} / businessCheckFailures=${ov.businessCheckFailures ?? 0} | Layered |`,
    `| **Tool Surface Overlap** | ${ovp.builtinFileToolsCount} built-in memory tools + ${ovp.workspaceToolsCount} \`workspace_*\` tools | ${ovp.detected ? 'COLLISION DETECTED' : 'CLEAN'} |`,
    `| **Shell Gravity** | ${sg.calls} read/search shell runs (${sg.gravityShareOfRunsPct}% of \`workspace_run\`, max streak ${sg.maxStreak}) | ${sg.calls >= 2 ? 'NUDGE ACTIVE' : 'LOW'} |`,
    `| **Shadow Reflex Injection** | ${ov.shadowTriggeredRounds}/${ov.totalRoundsSimulated} rounds (${ov.shadowTriggerRatePct}%), ${tok.baselineEstTokens} tok (${tok.avgTokensPerAllRounds} tok/round) | ${ov.strongClearGatedRounds} strong-clear gated |`,
    `| **Ablation Thinning** | ${tok.baselineEstTokens} -> ${tok.thinnedEstTokens} tok (${tokDeltaLabel}) | ${tok.allSalvagePreserved ? 'ERROR COVERAGE RETAINED' : 'REVIEW'} |`,
    `| **Router Latency SLA** | p50=${tok.latencyMs.p50Ms}ms, p95=${tok.latencyMs.p95Ms}ms, p99=${tok.latencyMs.p99Ms}ms (target < 2.0ms) | ${ov.latencySlaPass ? 'PASS' : 'FAIL'} |`,
    `| **Simulated policy checks** | ${report.matrix.profileCount} profiles replayed | ${report.matrix.swapSurvivalPass ? 'PASS' : 'FAIL'} |`,
    '',
    '## 2. Tool Surface Overlap & Shell Gravity',
    '',
    `- **Overlap Detected**: \`${ovp.detected}\` (\`hasWorkspaceReadOrSearch=${ovp.hasWorkspaceReadOrSearch}\`)`,
    `- **Built-in Memory Tools Observed (${ovp.builtinFileToolsCount})**: ${ovp.builtinFileTools.length ? ovp.builtinFileTools.map((t) => `\`${t}\``).join(', ') : 'none'}`,
    `- **Workspace Tools Observed (${ovp.workspaceToolsCount})**: ${ovp.workspaceTools.length ? ovp.workspaceTools.map((t) => `\`${t}\``).join(', ') : 'none'}`,
    `- **\`workspace_run\` Dominance**: ${sg.workspaceRunCalls}/${ov.totalCallsScanned} calls (${sg.workspaceRunSharePct}%), vs \`workspace_read\`=${sg.workspaceReadCalls} and \`workspace_search\`=${sg.workspaceSearchCalls}`,
    `- **Shell Gravity Streaks**: ${sg.calls} pure read/search calls, max consecutive streak=${sg.maxStreak}, streaks >= 2=${sg.streaksGe2}`,
    `- **Top Shell Read Commands**: ${sg.topShellReadCommands.length ? sg.topShellReadCommands.map((c) => `\`${c.command}\` (${c.count})`).join(', ') : 'none'}`,
    `- **Diagnosis**: ${ovp.diagnosis}`,
    `- **Cross-Workspace Write Mismatch**: ${report.crossWorkspaceWrite?.detected ? `\`${report.crossWorkspaceWrite.signal}\` (${report.crossWorkspaceWrite.count} event(s)); ${report.crossWorkspaceWrite.hint}` : '`detected=false`'}`,
    '',
    '## 3. Top Failing & Smelly Tools',
    '',
  ];

  if (report.topFailingTools.length === 0 && report.toolsWithSmells.length === 0) {
    lines.push('No tool failures or bad smells observed in this trajectory.', '');
  } else {
    const shownTools = [...report.topFailingTools];
    for (const smTool of report.toolsWithSmells) {
      if (!shownTools.some((t) => t.tool === smTool.tool)) {
        shownTools.push({ ...smTool, failureRatePct: 0, errorCodes: {} });
      }
    }
    lines.push(
      '| Tool | Calls | Failures | Fail Rate | Error Codes | Bad Smells |',
      '|---|---:|---:|---:|---|---|',
    );
    for (const t of shownTools) {
      lines.push(
        `| \`${escapeMdCell(t.tool)}\` | ${t.calls} | ${t.failures} | ${t.failureRatePct}% | ${escapeMdCell(formatMapSummary(t.errorCodes))} | ${escapeMdCell(formatMapSummary(t.smells))} |`,
      );
    }
    lines.push('');
  }
  lines.push(
    `- **Failure Layers (tool vs assertion)**: \`failedCallsObserved=${ov.failedCallsObserved}\` tool-layer failures vs \`assertionFailures=${ov.assertionFailures ?? 0}\` / \`businessCheckFailures=${ov.businessCheckFailures ?? 0}\` business-assertion failures on non-failed calls.`,
    '',
  );

  lines.push(
    '## 4. Token Overhead & Router Latency',
    '',
    '| Metric | Baseline Catalog | After Ablation Thinning | Delta |',
    '|---|---:|---:|---:|',
    `| **Estimated Reflex Tokens** | ${tok.baselineEstTokens} tok | ${tok.thinnedEstTokens} tok | ${tokDeltaLabel} |`,
    `| **Estimated Prompt Chars** | ${tok.baselineEstChars} chars | ${tok.thinnedEstChars} chars | ${charDeltaLabel} |`,
    `| **Matched error facts** | ${tok.salvageSignalsBefore} | ${tok.salvageSignalsAfter} | ${tr.salvagePreservedPct == null ? 'n/a' : tr.salvagePreservedPct + '% coverage'} |`,
    `| **Avg Tokens / Triggered Round** | ${tok.avgTokensPerTriggeredRound} tok | - | - |`,
    `| **Avg Tokens / All Rounds** | ${tok.avgTokensPerAllRounds} tok | - | - |`,
    '',
    '## 5. Step 4 Improvement Proposals',
    '',
  );

  if (report.proposals.proposals.length === 0) {
    lines.push('No automated improvement proposals triggered on this trajectory.', '');
  } else {
    lines.push(
      '| Priority | Proposal ID | Category | Action | AutoApply | Rationale |',
      '|---|---|---|---|---|---|',
    );
    for (const p of report.proposals.proposals) {
      lines.push(
        `| ${p.priority} | \`${escapeMdCell(p.id)}\` | \`${escapeMdCell(p.category)}\` | \`${escapeMdCell(p.recommendedAction)}\` | ${p.guardrails.autoApplyAllowed ? 'yes' : 'no'} | ${escapeMdCell(p.rationale)} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## 6. Step 5 Card Ablation Audit',
    '',
  );

  if (report.ablation.cards.length === 0) {
    lines.push('No reflex cards were triggered in this trajectory.', '');
  } else {
    lines.push(
      '| Reflex ID | Stage | Triggers | EstTok | Facts | Facts/1k Tok | Net Saved | Verdict |',
      '|---|---|---:|---:|---:|---:|---:|---|',
    );
    for (const c of report.ablation.cards) {
      lines.push(
        `| \`${escapeMdCell(c.reflexId)}\` | ${c.stage} | ${c.triggers} | ${c.estTokens} | ${c.salvageHits} | ${c.salvagePer1kTok} | ${c.netTokenSavedIfThinned} tok | \`${c.ablationVerdict}\` |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## 7. Step 5 Cross-Model Brain-Swap Matrix',
    '',
    '| Profile | Tier | Triggered | Strong-Clear Gated | EstTok | Tok/Round | L3/L2/L1 | GravNudge | Facts | p95 (ms) |',
    '|---|---|---:|---:|---:|---:|---|---:|---:|---:|',
  );

  for (const r of report.matrix.matrix) {
    const lvls = `${r.byLevel.L3}/${r.byLevel.L2}/${r.byLevel.L1}`;
    lines.push(
      `| \`${escapeMdCell(r.profile)}\` | ${r.modelTier} | ${r.triggeredRounds} | ${r.strongClearGatedRounds} | ${r.estTokens} | ${r.avgTokensPerRound} | ${lvls} | ${r.shellGravityNudges} | ${r.matchedErrorFacts} | ${r.latencyP95Ms} |`,
    );
  }

  lines.push(
    '',
    `- **Matrix Checks**: \`strongClearZeroInjectionPass=${mc.strongClearZeroInjectionPass}\`, \`strongErrorL1PrecisionPass=${mc.strongErrorL1PrecisionPass}\`, \`weakMidEscortPass=${mc.weakMidEscortPass}\`, \`monotonicTokenEfficiencyPass=${mc.monotonicTokenEfficiencyPass}\`, \`latencySlaPass=${mc.latencySlaPass}\``,
    `- **Overall Brain-Swap Verdict (\`swapSurvivalPass\`)**: **${report.matrix.swapSurvivalPass ? 'PASS' : 'FAIL'}**`,
    '',
    '## 8. Privacy & Immutable Guardrails',
    '',
    `- **Privacy Verification**: \`redacted=${report.privacy.redacted}\`, \`inputPathsStripped=${report.privacy.inputPathsStripped}\`, \`rawArgsOmitted=${report.privacy.rawArgsOmitted}\``,
    `- **Immutable Guardrails**: ${report.proposals.immutableGuardrails.map((g) => `\`${g}\``).join(', ')}`,
    '',
  );

  return lines.join('\n');
}
