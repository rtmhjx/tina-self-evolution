// Read-only shadow replay engine for cortico-self-evo.
// Supports:
//   - Standard Cortico WebUI `cortico-diagnostics-*.json` exports (`toolcalls[]`, `usage.rows[]`, `toolSchemas[]`, `endpoint`)
//   - `toolcalls.jsonl` single files and multi-run / multi-stream directories (with optional `usage.jsonl`)
// Cross-platform (Linux / macOS / Windows), zero third-party dependencies.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReflexRouter } from './reflex-router.mjs';
import { loadCatalogFiles, mergeCatalogs, ReflexStore } from './reflex-store.mjs';
import {
  callSignature,
  classifyModel,
  detectShellGravity,
  detectToolSurfaceOverlap,
  extractBadSmells,
  extractPreFlightSignals,
  extractTargetPaths,
  extractToolErrorCode,
  isBackgroundReceipt,
  isBusinessAssertionFailure,
  isToolCallFailed,
} from './telemetry-signals.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));
const WRITE_OR_EDIT_TOOLS = new Set(['workspace_write', 'workspace_edit', 'write_file', 'edit_file']);

export const DEFAULT_STREAM_RUN_DIRS = Object.freeze({});
export const DEFAULT_USAGE_FILES = Object.freeze({});

export function percentile(values, p) {
  if (!values || values.length === 0) return 0;
  const arr = [...values].sort((a, b) => a - b);
  if (arr.length === 1) return +arr[0].toFixed(4);
  const k = (arr.length - 1) * p;
  const f = Math.floor(k);
  const c = Math.ceil(k);
  if (f === c) return +arr[f].toFixed(4);
  return +(arr[f] + (arr[c] - arr[f]) * (k - f)).toFixed(4);
}

function parseTsMs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function createEmptyUsageLookup() {
  return {
    byRunRound: new Map(),
    byRound: new Map(),
    byRunLatestModel: new Map(),
  };
}

/**
 * Tail-reads up to `maxBytes` from a usage.jsonl file to map (run, round) -> { model, promptTokens }.
 */
function loadUsageTailLookup(usageFilePath, cutoffMs, maxBytes = 16 * 1024 * 1024) {
  const lookup = createEmptyUsageLookup();
  if (!usageFilePath || !existsSync(usageFilePath)) {
    return lookup;
  }
  let fd;
  try {
    const st = statSync(usageFilePath);
    const size = st.size;
    const readSize = Math.min(size, maxBytes);
    const offset = Math.max(0, size - readSize);
    const buf = Buffer.allocUnsafe(readSize);
    fd = openSync(usageFilePath, 'r');
    readSync(fd, buf, 0, readSize, offset);
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    if (offset > 0) lines.shift();

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec;
      try {
        rec = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const tsMs = parseTsMs(rec.ts);
      if (cutoffMs !== null && (tsMs === null || tsMs < cutoffMs - 3_600_000)) continue;
      if (rec.model) {
        const pt = Number(rec.promptTokens || 0);
        if (rec.run) {
          lookup.byRunLatestModel.set(rec.run, rec.model);
          if (Number.isInteger(rec.round)) {
            const key = `${rec.run}::${rec.round}`;
            const prev = lookup.byRunRound.get(key);
            if (!prev || pt > prev.promptTokens) {
              lookup.byRunRound.set(key, { model: rec.model, promptTokens: pt });
            }
          }
        }
        if (Number.isInteger(rec.round)) {
          const prevR = lookup.byRound.get(rec.round);
          if (!prevR || pt > prevR.promptTokens) {
            lookup.byRound.set(rec.round, { model: rec.model, promptTokens: pt });
          }
        }
      }
    }
  } catch {
    // Optional telemetry enrichment; gracefully fall back
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  return lookup;
}

function buildUsageLookupFromDiagnostics(diag) {
  const lookup = createEmptyUsageLookup();
  const rows = Array.isArray(diag?.usage?.rows) ? diag.usage.rows : [];
  const defaultRun = diag?.run?.id || null;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const model = row.model || diag?.endpoint?.spec?.model;
    if (!model) continue;
    const runId = row.run || defaultRun;
    const pt = Number(row.promptTokens || 0);
    if (runId) lookup.byRunLatestModel.set(runId, model);
    if (Number.isInteger(row.round)) {
      if (runId) {
        const key = `${runId}::${row.round}`;
        const prev = lookup.byRunRound.get(key);
        if (!prev || pt > prev.promptTokens) {
          lookup.byRunRound.set(key, { model, promptTokens: pt });
        }
      }
      const prevR = lookup.byRound.get(row.round);
      if (!prevR || pt > prevR.promptTokens) {
        lookup.byRound.set(row.round, { model, promptTokens: pt });
      }
    }
  }
  return lookup;
}

function parseToolcallsFile(fp, cutoffMs, refNowMs) {
  const out = [];
  const raw = readFileSync(fp, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    const tsMs = parseTsMs(rec.ts);
    if (cutoffMs !== null) {
      if (tsMs === null || tsMs < cutoffMs || tsMs > refNowMs) continue;
    }
    out.push({ ...rec, _tsMs: tsMs ?? refNowMs });
  }
  return out;
}

/**
 * Parses a standard Cortico WebUI `cortico-diagnostics-*.json` export into normalized replay inputs.
 */
export function loadDiagnosticsFile(filePath, { hours = null, nowMs = null } = {}) {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  const isDiagnostics = parsed && typeof parsed === 'object' && (
    parsed.kind === 'cortico-diagnostics'
    || Array.isArray(parsed.toolcalls)
  );
  if (!isDiagnostics) {
    throw new Error(`Invalid cortico-diagnostics JSON in ${filePath}: missing toolcalls[]`);
  }

  const runId = parsed.run?.id || basename(filePath, extname(filePath));
  const exportedMs = parseTsMs(parsed.exportedAt);
  const refNowMs = Number.isFinite(nowMs) ? nowMs : (exportedMs ?? Date.now());
  const cutoffMs = Number.isFinite(hours) ? (refNowMs - Math.max(0.1, Number(hours)) * 3_600_000) : null;

  const rawCalls = Array.isArray(parsed.toolcalls) ? parsed.toolcalls : [];
  const records = [];
  for (let i = 0; i < rawCalls.length; i++) {
    const rec = rawCalls[i];
    if (!rec || typeof rec !== 'object') continue;
    const tsMs = parseTsMs(rec.ts);
    if (cutoffMs !== null && (tsMs === null || tsMs < cutoffMs || tsMs > refNowMs)) continue;
    records.push({
      ...rec,
      run: rec.run || runId,
      _tsMs: tsMs ?? refNowMs,
    });
  }

  const endpointModel = parsed.endpoint?.spec?.model || null;
  const endpointKind = parsed.endpoint?.kind || '';
  const allowedTools = Array.isArray(parsed.toolSchemas) && parsed.toolSchemas.length > 0
    ? parsed.toolSchemas.map((s) => s?.name).filter(Boolean)
    : null;
  const maxContextTokens = Number.isFinite(parsed.status?.context?.maxTokens)
    ? parsed.status.context.maxTokens
    : null;

  return {
    kind: parsed.kind || 'cortico-diagnostics',
    runId,
    exportedAt: parsed.exportedAt || null,
    endpointModel,
    endpointKind,
    allowedTools,
    maxContextTokens,
    usageLookup: buildUsageLookupFromDiagnostics(parsed),
    records,
  };
}

function findSiblingUsageFile(fp) {
  const candidates = [
    join(dirname(fp), 'usage.jsonl'),
    join(dirname(dirname(fp)), 'usage.jsonl'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function isDiagnosticsJsonFile(fp) {
  if (extname(fp).toLowerCase() !== '.json') return false;
  try {
    const head = readFileSync(fp, 'utf8');
    const parsed = JSON.parse(head);
    return Boolean(parsed && typeof parsed === 'object' && (parsed.kind === 'cortico-diagnostics' || Array.isArray(parsed.toolcalls)));
  } catch {
    return false;
  }
}

function discoverToolcallEntriesFromDir(baseDir, cutoffMs) {
  if (!baseDir || !existsSync(baseDir)) return [];
  const entries = [];
  const mtimeFloor = cutoffMs !== null ? cutoffMs - 3_600_000 : null;

  const directJsonl = join(baseDir, 'toolcalls.jsonl');
  if (existsSync(directJsonl)) {
    entries.push({ kind: 'jsonl', runId: basename(baseDir), path: directJsonl });
  }

  for (const ent of readdirSync(baseDir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      const fp = join(baseDir, ent.name, 'toolcalls.jsonl');
      if (!existsSync(fp)) continue;
      try {
        const st = statSync(fp);
        if (mtimeFloor === null || st.mtimeMs >= mtimeFloor) {
          entries.push({ kind: 'jsonl', runId: ent.name, path: fp });
        }
      } catch {
        // ignore unreadable entry
      }
    } else if (ent.isFile() && ent.name.endsWith('.json')) {
      const fp = join(baseDir, ent.name);
      if (isDiagnosticsJsonFile(fp)) {
        entries.push({ kind: 'diagnostics', runId: basename(ent.name, '.json'), path: fp });
      }
    }
  }
  return entries.sort((a, b) => a.runId.localeCompare(b.runId));
}

/**
 * Loads and normalizes replay input batches (`toolcalls.jsonl` and/or `cortico-diagnostics-*.json`)
 * for shared use by `runShadowReplay` and `proposeImprovements`.
 */
export function loadReplayBatches({
  input = null,
  hours = undefined,
  stream = 'all',
  streamDirs = DEFAULT_STREAM_RUN_DIRS,
  usageFiles = DEFAULT_USAGE_FILES,
  nowMs = undefined,
} = {}) {
  const hasInput = Boolean(input && (!Array.isArray(input) || input.length > 0));
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const effectiveHours = hours === undefined ? (hasInput ? null : 24) : hours;
  const cutoffMs = Number.isFinite(effectiveHours)
    ? effectiveNowMs - Math.max(0.1, Number(effectiveHours)) * 3_600_000
    : null;

  const sourceBatches = [];
  if (hasInput) {
    const inputs = Array.isArray(input) ? input : [input];
    for (const inp of inputs) {
      if (!inp || !existsSync(inp)) {
        throw new Error(`Replay input path not found: ${inp}`);
      }
      const st = statSync(inp);
      if (st.isDirectory()) {
        const items = discoverToolcallEntriesFromDir(inp, cutoffMs);
        sourceBatches.push({
          streamName: basename(inp) || 'input',
          usageFile: existsSync(join(inp, 'usage.jsonl')) ? join(inp, 'usage.jsonl') : findSiblingUsageFile(inp),
          items,
        });
      } else if (isDiagnosticsJsonFile(inp)) {
        sourceBatches.push({
          streamName: 'diagnostics',
          usageFile: null,
          items: [{ kind: 'diagnostics', runId: basename(inp, '.json'), path: inp }],
        });
      } else {
        sourceBatches.push({
          streamName: 'jsonl',
          usageFile: findSiblingUsageFile(inp),
          items: [{ kind: 'jsonl', runId: basename(dirname(inp)) || basename(inp, '.jsonl'), path: inp }],
        });
      }
    }
  } else {
    const dirEntries = Object.entries(streamDirs || {});
    if (stream !== 'all' && !streamDirs?.[stream]) {
      throw new Error(`Unknown stream "${stream}". Expected one of: all${dirEntries.length ? `, ${Object.keys(streamDirs).join(', ')}` : ''}`);
    }
    const activeStreams = stream === 'all' ? dirEntries : [[stream, streamDirs[stream]]];
    for (const [streamName, baseDir] of activeStreams) {
      sourceBatches.push({
        streamName,
        usageFile: usageFiles?.[streamName] || null,
        items: discoverToolcallEntriesFromDir(baseDir, cutoffMs),
      });
    }
  }

  const normalizedBatches = [];
  for (const batch of sourceBatches) {
    const baseUsageLookup = loadUsageTailLookup(batch.usageFile, cutoffMs);
    const runs = [];
    for (const item of batch.items) {
      if (item.kind === 'diagnostics') {
        const diag = loadDiagnosticsFile(item.path, {
          hours: effectiveHours,
          nowMs: Number.isFinite(nowMs) ? nowMs : null,
        });
        runs.push({
          kind: 'cortico-diagnostics',
          runId: diag.runId,
          path: item.path,
          records: diag.records,
          usageLookup: diag.usageLookup,
          fallbackModel: diag.endpointModel || 'unknown',
          endpointKind: diag.endpointKind || '',
          allowedTools: diag.allowedTools,
          maxContextTokens: diag.maxContextTokens,
        });
      } else {
        const records = parseToolcallsFile(item.path, cutoffMs, effectiveNowMs);
        runs.push({
          kind: 'toolcalls.jsonl',
          runId: item.runId,
          path: item.path,
          records,
          usageLookup: baseUsageLookup,
          fallbackModel: 'unknown',
          endpointKind: '',
          allowedTools: null,
          maxContextTokens: null,
        });
      }
    }
    normalizedBatches.push({
      streamName: batch.streamName,
      runs,
    });
  }

  return {
    effectiveNowMs,
    effectiveHours,
    cutoffMs,
    batches: normalizedBatches,
  };
}

/**
 * Groups consecutive tool calls sharing the same `(resp || round)` into LLM rounds.
 * Falls back to 1-call-per-round for synthetic logs lacking `resp`/`round`.
 */
function groupIntoRounds(records) {
  const rounds = [];
  let cur = null;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const key = rec.resp
      ? `resp:${rec.resp}`
      : Number.isInteger(rec.round)
        ? `round:${rec.round}`
        : `idx:${i}`;
    if (!cur || cur.key !== key) {
      cur = { key, round: Number.isInteger(rec.round) ? rec.round : null, calls: [rec] };
      rounds.push(cur);
    } else {
      cur.calls.push(rec);
    }
  }
  return rounds;
}

function matchesReflexOutcome(reflexItem, outcome) {
  const r = reflexItem.reflex;
  const { rec, curErrCode, curSmells, preSignals, failed } = outcome;
  if (curErrCode && (r.triggers?.errorCodes?.includes(curErrCode) || r.errorRx?.[curErrCode])) {
    return true;
  }
  for (const sm of curSmells) {
    if (r.triggers?.badSmells?.includes(sm) || r.errorRx?.[sm]) return true;
  }
  if (
    failed
    && rec.tool === 'workspace_run'
    && preSignals?.includes('wire_heredoc_or_quote_risk')
    && r.triggers?.signalGate?.anyOfSignals?.includes('wire_heredoc_or_quote_risk')
  ) {
    return true;
  }
  const hasSpecificSignals = (r.triggers?.errorCodes?.length || 0) > 0 || (r.triggers?.badSmells?.length || 0) > 0;
  if (!hasSpecificSignals && !r.triggers?.signalGate && r.triggers?.tools?.includes(rec.tool) && failed) {
    return true;
  }
  return false;
}

function buildHintText(calls, prevRound) {
  const parts = [];
  for (const rec of calls) {
    if (rec.tool && rec.tool !== 'end_turn') parts.push(rec.tool);
    if (rec.args && typeof rec.args === 'object') {
      if (typeof rec.args.action === 'string') parts.push(rec.args.action);
      if (typeof rec.args.path === 'string') {
        const ext = extname(rec.args.path);
        if (ext) parts.push(ext);
      }
    }
  }
  if (prevRound?.lastTool) parts.push(prevRound.lastTool);
  return parts.join(' ');
}

/**
 * Runs read-only shadow replay over `toolcalls.jsonl` streams and/or `cortico-diagnostics-*.json` exports.
 */
export function runShadowReplay({
  input = null,
  hours = undefined,
  stream = 'all',
  streamDirs = DEFAULT_STREAM_RUN_DIRS,
  usageFiles = DEFAULT_USAGE_FILES,
  catalogPath = DEFAULT_CATALOG_PATH,
  extraCatalogPaths = [],
  catalog = null,
  modelOverride = null,
  dbPath = ':memory:',
  store: externalStore = null,
  nowMs = undefined,
  persistShadowToStore = false,
  includeGauge = false,
  warmup = true,
  respectCooldowns = true,
  maxTokensPerSession = 2400,
  maxCardsPerRound = 2,
} = {}) {
  const tStart = performance.now();
  const {
    effectiveNowMs,
    effectiveHours,
    cutoffMs,
    batches,
  } = loadReplayBatches({ input, hours, stream, streamDirs, usageFiles, nowMs });

  const ownsStore = !externalStore;
  const store = externalStore ?? new ReflexStore(dbPath);
  const resolvedCatalog = Array.isArray(catalog)
    ? mergeCatalogs([catalog], 'replay')
    : loadCatalogFiles([catalogPath, ...(extraCatalogPaths || [])], 'replay');
  store.seedCatalog(resolvedCatalog, effectiveNowMs);
  const router = new ReflexRouter(store, {
    respectCooldowns,
    maxTokensPerSession,
    maxCardsPerRound,
  });
  if (warmup) router.warmup(100);

  const latencies = [];
  let filesScanned = 0;
  let totalCallsScanned = 0;
  let totalRoundsSimulated = 0;
  let failedCallsObserved = 0;
  let assertionFailuresObserved = 0;
  let shadowTriggeredRounds = 0;
  let strongClearGatedRounds = 0;
  let strongClearProactiveLeaks = 0;
  let strongErrorL3Count = 0;
  let foggyTriggeredRounds = 0;
  let totalEstTokens = 0;
  let totalEstChars = 0;
  let preFlightSalvageableHits = 0;
  let next1to3SameFailureHits = 0;
  let errorChannelRecoveries = 0;
  let gatedButFailedHits = 0;
  let shellGravityCalls = 0;
  let maxShellGravityStreak = 0;
  let shellGravityNudges = 0;
  let toolSurfaceOverlapDetected = false;
  let cooldownSuppressed = 0;
  let precisionGateSuppressed = 0;
  let budgetSuppressed = 0;

  const byStream = {};
  const byModel = {};
  const byChannel = { error: 0, transition: 0, lexical: 0 };
  const byLevel = { L3: 0, L2: 0, L1: 0, L0: 0 };
  const byReflex = new Map();
  const sampleEvents = [];
  const inputKinds = new Set();

  const ensureReflexBucket = (id) => {
    if (!byReflex.has(id)) {
      byReflex.set(id, {
        reflexId: id,
        shadowTriggers: 0,
        strongClearGated: 0,
        channels: { error: 0, transition: 0, lexical: 0 },
        levels: { L3: 0, L2: 0, L1: 0, L0: 0 },
        estTokens: 0,
        estChars: 0,
        preFlightSalvageable: 0,
        next1to3SameFailure: 0,
        errorRecoveries: 0,
        gatedButFailed: 0,
      });
    }
    return byReflex.get(id);
  };

  for (const batch of batches) {
    const { streamName, runs } = batch;
    const streamStats = (byStream[streamName] ??= {
      files: 0,
      rounds: 0,
      calls: 0,
      failedCalls: 0,
      shadowTriggers: 0,
      strongClearGated: 0,
      estTokens: 0,
      salvageableSignals: 0,
      shellGravityCalls: 0,
    });
    streamStats.files += runs.length;

    for (const runEntry of runs) {
      filesScanned += 1;
      inputKinds.add(runEntry.kind);
      const { records, usageLookup, fallbackModel, endpointKind, allowedTools, maxContextTokens } = runEntry;
      if (!records.length) continue;

      const observedTools = new Set(records.map((r) => r.tool).filter(Boolean));
      const surfaceOverlapInfo = detectToolSurfaceOverlap(allowedTools ?? observedTools);
      if (surfaceOverlapInfo.overlap) toolSurfaceOverlapDetected = true;

      const rounds = groupIntoRounds(records);
      const roundDetails = rounds.map((rnd) => ({
        ...rnd,
        callOutcomes: rnd.calls.map((c) => {
          const failed = isToolCallFailed(c);
          const preSignals = extractPreFlightSignals(c.tool, c.args);
          const gravity = detectShellGravity(c.tool, c.args);
          return {
            rec: c,
            failed,
            assertionFailed: !failed && isBusinessAssertionFailure(c),
            curErrCode: extractToolErrorCode(c.receipt, failed),
            curSmells: extractBadSmells(c.tool, c.args, c.receipt, failed),
            preSignals,
            gravity,
            isBgReceipt: isBackgroundReceipt(c.receipt),
          };
        }),
      }));

      let prevSig = null;
      let dupStreak = 0;
      let prevState = {
        lastTool: null,
        lastErrorCode: null,
        badSmells: [],
        hadResync: false,
        pendingRunAfterWrite: false,
        prevLongWait: false,
        bgJobStarted: false,
        bgJobTurnsRemaining: 0,
        runFailed: false,
        shellGravityStreak: 0,
        jobPollingStreak: 0,
      };

      for (let k = 0; k < roundDetails.length; k++) {
        const rnd = roundDetails[k];
        totalRoundsSimulated += 1;
        streamStats.rounds += 1;
        totalCallsScanned += rnd.calls.length;
        streamStats.calls += rnd.calls.length;

        let rndFailedCount = 0;
        let rndHasGravity = false;
        let rndHasRun = false;
        let rndHasWorkspaceReadSearch = false;
        const rndPreSignals = new Set();

        for (const co of rnd.callOutcomes) {
          if (co.failed) rndFailedCount += 1;
          if (co.assertionFailed) assertionFailuresObserved += 1;
          if (co.rec.tool === 'workspace_run') rndHasRun = true;
          if (co.rec.tool === 'workspace_read' || co.rec.tool === 'workspace_search') rndHasWorkspaceReadSearch = true;
          if (co.gravity.isShellGravity) {
            rndHasGravity = true;
            shellGravityCalls += 1;
            streamStats.shellGravityCalls += 1;
          }
          for (const sig of co.preSignals) rndPreSignals.add(sig);
        }
        failedCallsObserved += rndFailedCount;
        streamStats.failedCalls += rndFailedCount;

        const effectiveGravityStreak = rndHasGravity
          ? prevState.shellGravityStreak + 1
          : (rndHasWorkspaceReadSearch || (rndHasRun && !rndHasGravity) ? 0 : prevState.shellGravityStreak);
        if (effectiveGravityStreak > maxShellGravityStreak) {
          maxShellGravityStreak = effectiveGravityStreak;
        }

        const routeSignals = new Set(rndPreSignals);
        if (prevState.prevLongWait) routeSignals.add('long_wait');
        if (prevState.bgJobStarted) routeSignals.add('bg_job_started');
        if (prevState.bgJobTurnsRemaining > 0) routeSignals.add('bg_job_active');
        if (prevState.jobPollingStreak >= 1) routeSignals.add('job_polling');
        if (prevState.pendingRunAfterWrite && rndHasRun) routeSignals.add('script_after_write');
        if (prevState.runFailed) routeSignals.add('run_failed');

        const leadRec = rnd.calls.find((c) => c.tool !== 'end_turn') || rnd.calls[0];
        const usageInfo = Number.isInteger(rnd.round)
          ? (usageLookup.byRunRound.get(`${runEntry.runId}::${rnd.round}`) || usageLookup.byRound.get(rnd.round))
          : null;
        const rawModel = leadRec.model
          || usageInfo?.model
          || usageLookup.byRunLatestModel.get(runEntry.runId)
          || fallbackModel
          || 'unknown';
        const baseModelInfo = classifyModel(rawModel, leadRec.provider || endpointKind);
        const modelInfo = modelOverride
          ? {
              modelFamily: modelOverride.modelFamily || baseModelInfo.modelFamily,
              modelTier: modelOverride.modelTier || baseModelInfo.modelTier,
              wireFormat: modelOverride.wireFormat || baseModelInfo.wireFormat,
              contextWindow: modelOverride.contextWindow || baseModelInfo.contextWindow,
            }
          : baseModelInfo;
        const promptTokens = Number(leadRec.promptTokens || usageInfo?.promptTokens || 0);
        const effectiveWindow = maxContextTokens || modelInfo.contextWindow;
        const ctxRatio = Number.isFinite(leadRec.ctxRatio)
          ? leadRec.ctxRatio
          : promptTokens > 0
            ? Math.min(1.0, promptTokens / effectiveWindow)
            : 0.35;

        const mBucket = (byModel[modelInfo.modelFamily] ??= {
          modelFamily: modelInfo.modelFamily,
          modelTier: modelInfo.modelTier,
          rounds: 0,
          calls: 0,
          shadowTriggers: 0,
          strongClearGated: 0,
          estTokens: 0,
        });
        mBucket.rounds += 1;
        mBucket.calls += rnd.calls.length;

        const activeTools = [...new Set(rnd.calls.map((c) => c.tool).filter((t) => t && t !== 'end_turn'))];
        const targetPaths = [...new Set(rnd.calls.flatMap((c) => extractTargetPaths(c.tool, c.args)))];

        const route = router.route({
          sessionId: runEntry.runId,
          modelFamily: modelInfo.modelFamily,
          modelTier: modelInfo.modelTier,
          wireFormat: leadRec.wireFormat || modelInfo.wireFormat,
          channel: 'direct',
          role: leadRec.role || 'main',
          userText: buildHintText(rnd.calls, prevState),
          // Retrospective replay has the actual calls for this round.
          observedTools: activeTools,
          allowedTools,
          lastTool: prevState.lastTool,
          lastErrorCode: prevState.lastErrorCode,
          badSmells: prevState.badSmells,
          signals: [...routeSignals],
          shellGravityStreak: rndHasRun ? effectiveGravityStreak : 0,
          toolSurfaceOverlap: surfaceOverlapInfo.overlap,
          targetPaths,
          ctxRatio,
          dupStreak,
          stalledOrResynced: prevState.hadResync,
          round: rnd.round ?? (k + 1),
          includeGauge,
          turnId: leadRec.resp || leadRec.call || `${runEntry.runId}:r${k}`,
        });

        latencies.push(route.latencyMs);

        for (const s of route.suppressed) {
          if (s.reason === 'cooldown-active') cooldownSuppressed += 1;
          else if (s.reason === 'precision-gate-unmet' || s.reason === 'precision-gate-lexical-blocked') precisionGateSuppressed += 1;
          else if (s.reason === 'session-token-budget-exhausted' || s.reason === 'round-token-budget-exhausted') budgetSuppressed += 1;
        }

        const strongGatedItems = route.suppressed.filter((s) => s.reason === 'strong-clear-zero-gate');
        if (strongGatedItems.length > 0 && route.selected.length === 0) {
          strongClearGatedRounds += 1;
          streamStats.strongClearGated += 1;
          mBucket.strongClearGated += 1;
          for (const g of strongGatedItems) {
            const rb = ensureReflexBucket(g.id);
            rb.strongClearGated += 1;
            const reflexObj = store.getReflex(g.id);
            const gatedFail = reflexObj && rnd.callOutcomes.some(
              (co) => co.failed && matchesReflexOutcome({ reflex: reflexObj }, co),
            );
            if (gatedFail) {
              gatedButFailedHits += 1;
              rb.gatedButFailed += 1;
            }
            if (persistShadowToStore) {
              store.recordShadowObservation({
                modelFamily: modelInfo.modelFamily,
                reflexId: g.id,
                channel: g.channel || 'transition',
                projectedLevel: 'L1',
                gated: true,
                salvageable: false,
                brainFog: route.brainFog,
                triggerScore: g.triggerScore ?? 0,
                estTokens: 0,
                turnId: leadRec.resp || `${runEntry.runId}:r${k}`,
                nowMs: leadRec._tsMs,
              });
            }
          }
        }

        if (route.selected.length > 0) {
          shadowTriggeredRounds += 1;
          if (route.fogState === 'foggy') foggyTriggeredRounds += 1;
          streamStats.shadowTriggers += 1;
          mBucket.shadowTriggers += 1;
          totalEstTokens += route.reflexTokens;
          streamStats.estTokens += route.reflexTokens;
          mBucket.estTokens += route.reflexTokens;

          const primaryChannel = route.selected[0].channel;
          byChannel[primaryChannel] = (byChannel[primaryChannel] || 0) + 1;

          const lookaheadRounds = roundDetails.slice(k + 1, k + 4);
          let roundSalvageable = false;
          let roundFollowUpFail = false;
          let roundErrorRecovery = false;

          for (const sel of route.selected) {
            if (sel.reflex.id === 'workspace-shell-gravity-nudge') {
              shellGravityNudges += 1;
            }
            const projChars = sel.projected?.text?.length ?? 0;
            totalEstChars += projChars;
            byLevel[sel.level] = (byLevel[sel.level] || 0) + 1;
            if (modelInfo.modelTier === 'strong' && route.fogState === 'clear' && sel.channel !== 'error') {
              strongClearProactiveLeaks += 1;
            }
            if (modelInfo.modelTier === 'strong' && sel.channel === 'error' && sel.level === 'L3') {
              strongErrorL3Count += 1;
            }
            const rb = ensureReflexBucket(sel.reflex.id);
            rb.shadowTriggers += 1;
            rb.channels[sel.channel] = (rb.channels[sel.channel] || 0) + 1;
            rb.levels[sel.level] = (rb.levels[sel.level] || 0) + 1;
            rb.estTokens += sel.projected.tokens;
            rb.estChars += projChars;

            const curMatches = rnd.callOutcomes.some((co) => matchesReflexOutcome(sel, co));
            const futureMatches = lookaheadRounds.some((nr) =>
              nr.callOutcomes.some((co) => matchesReflexOutcome(sel, co)),
            );

            if (curMatches) {
              rb.preFlightSalvageable += 1;
              roundSalvageable = true;
            }
            if (futureMatches) {
              rb.next1to3SameFailure += 1;
              roundFollowUpFail = true;
            }
            if (sel.channel === 'error' && !curMatches && !futureMatches) {
              rb.errorRecoveries += 1;
              roundErrorRecovery = true;
            }

            if (persistShadowToStore) {
              store.recordShadowObservation({
                modelFamily: modelInfo.modelFamily,
                reflexId: sel.reflex.id,
                channel: sel.channel,
                projectedLevel: sel.level,
                gated: false,
                salvageable: curMatches || futureMatches,
                brainFog: sel.brainFog,
                triggerScore: sel.triggerScore,
                utility: sel.utility,
                estTokens: sel.projected.tokens,
                matchedError: sel.matchedError,
                turnId: leadRec.resp || `${runEntry.runId}:r${k}`,
                nowMs: leadRec._tsMs,
              });
            }
          }

          if (roundSalvageable) {
            preFlightSalvageableHits += 1;
            streamStats.salvageableSignals += 1;
          }
          if (roundFollowUpFail) next1to3SameFailureHits += 1;
          if (roundErrorRecovery) errorChannelRecoveries += 1;

          if (sampleEvents.length < 25 && (roundSalvageable || roundFollowUpFail || primaryChannel === 'error')) {
            sampleEvents.push({
              ts: leadRec.ts,
              stream: streamName,
              round: rnd.round,
              tools: activeTools,
              model: modelInfo.modelFamily,
              fogState: route.fogState,
              brainFog: route.brainFog,
              selected: route.selected.map((s) => ({
                id: s.reflex.id,
                level: s.level,
                channel: s.channel,
                tokens: s.projected.tokens,
                matchedError: s.matchedError,
              })),
              salvageableNow: roundSalvageable,
              followUpSameFail1to3: roundFollowUpFail,
            });
          }
        }

        const nonEndOutcomes = rnd.callOutcomes.filter((co) => co.rec.tool !== 'end_turn');
        const lastNonEnd = nonEndOutcomes.at(-1) || rnd.callOutcomes.at(-1);
        const firstErrCo = rnd.callOutcomes.find((co) => co.curErrCode) || null;
        const roundSmells = [...new Set(rnd.callOutcomes.flatMap((co) => co.curSmells))];

        const curSig = lastNonEnd ? callSignature(lastNonEnd.rec.tool, lastNonEnd.rec.args) : null;
        if (curSig && prevSig === curSig && lastNonEnd.rec.tool !== 'end_turn') {
          dupStreak += 1;
        } else if (firstErrCo && prevState.lastErrorCode && firstErrCo.rec.tool === prevState.lastTool) {
          dupStreak += 1;
        } else {
          dupStreak = 0;
        }
        prevSig = curSig;

        const rndBgStarted = rnd.callOutcomes.some((co) => co.isBgReceipt);
        const rndHasJobWaitOrCancel = rnd.callOutcomes.some(
          (co) => co.rec.tool === 'workspace_job' && (co.rec.args?.action === 'wait' || co.rec.args?.action === 'cancel'),
        );
        const rndHasJobTailOrList = rnd.callOutcomes.some(
          (co) => co.rec.tool === 'workspace_job' && (co.rec.args?.action === 'tail' || co.rec.args?.action === 'list'),
        );
        const rndHasWrite = rnd.callOutcomes.some((co) => WRITE_OR_EDIT_TOOLS.has(co.rec.tool));
        const rndLongWait = rnd.callOutcomes.some(
          (co) => co.rec.tool === 'workspace_run' && Number(co.rec.args?.wait) >= 20,
        );
        const rndRunFailed = rnd.callOutcomes.some((co) => co.rec.tool === 'workspace_run' && co.failed);

        let nextPendingWrite = prevState.pendingRunAfterWrite;
        if (rndHasWrite) nextPendingWrite = true;
        else if (rndHasRun) nextPendingWrite = false;

        let nextBgTurns = prevState.bgJobTurnsRemaining > 0 ? prevState.bgJobTurnsRemaining - 1 : 0;
        if (rndBgStarted) nextBgTurns = 6;
        else if (rndHasJobWaitOrCancel) nextBgTurns = 0;

        let nextJobPolling = 0;
        if (rndHasJobTailOrList) nextJobPolling = prevState.jobPollingStreak + 1;
        else if (dupStreak >= 1 && rndHasRun) nextJobPolling = prevState.jobPollingStreak + 1;

        prevState = {
          lastTool: lastNonEnd?.rec.tool ?? prevState.lastTool,
          lastErrorCode: firstErrCo?.curErrCode ?? null,
          badSmells: roundSmells,
          hadResync: firstErrCo?.curErrCode === 'WORKSPACE_TRANSPORT_RESYNCED',
          pendingRunAfterWrite: nextPendingWrite,
          prevLongWait: rndLongWait,
          bgJobStarted: rndBgStarted,
          bgJobTurnsRemaining: nextBgTurns,
          runFailed: rndRunFailed,
          shellGravityStreak: effectiveGravityStreak,
          jobPollingStreak: nextJobPolling,
        };
      }
    }
  }

  const totalRuntimeMs = +(performance.now() - tStart).toFixed(2);
  const sumLat = latencies.reduce((a, b) => a + b, 0);
  const p50Ms = percentile(latencies, 0.50);
  const p95Ms = percentile(latencies, 0.95);
  const p99Ms = percentile(latencies, 0.99);
  const maxMs = latencies.length ? +Math.max(...latencies).toFixed(4) : 0;
  const meanMs = latencies.length ? +(sumLat / latencies.length).toFixed(4) : 0;

  const byReflexList = [...byReflex.values()].sort(
    (a, b) => (b.shadowTriggers - a.shadowTriggers) || (b.strongClearGated - a.strongClearGated) || a.reflexId.localeCompare(b.reflexId),
  );

  const report = {
    generatedAt: new Date(effectiveNowMs).toISOString(),
    windowHours: effectiveHours,
    since: cutoffMs !== null ? new Date(cutoffMs).toISOString() : null,
    streamFilter: stream,
    inputFormats: [...inputKinds].sort(),
    runtimeMs: totalRuntimeMs,
    summary: {
      filesScanned,
      totalCallsScanned,
      totalRoundsSimulated,
      failedCallsObserved,
      assertionFailuresObserved,
      businessCheckFailuresObserved: assertionFailuresObserved,
      failureLayers: {
        toolFailures: failedCallsObserved,
        assertionFailures: assertionFailuresObserved,
        businessCheckFailures: assertionFailuresObserved,
      },
      shadowTriggeredRounds,
      shadowTriggerRatePct: totalRoundsSimulated ? +((shadowTriggeredRounds / totalRoundsSimulated) * 100).toFixed(2) : 0,
      strongClearGatedRounds,
      strongClearGateRatePct: totalRoundsSimulated ? +((strongClearGatedRounds / totalRoundsSimulated) * 100).toFixed(2) : 0,
      strongClearProactiveLeaks,
      strongErrorL3Count,
      foggyTriggeredRounds,
      totalEstTokens,
      totalEstChars,
      avgEstTokensPerInjectedRound: shadowTriggeredRounds ? +(totalEstTokens / shadowTriggeredRounds).toFixed(1) : 0,
      avgEstTokensPerAllRounds: totalRoundsSimulated ? +(totalEstTokens / totalRoundsSimulated).toFixed(2) : 0,
      preFlightSalvageableHits,
      next1to3SameFailureHits,
      potentialSalvageableFailures: preFlightSalvageableHits + next1to3SameFailureHits,
      errorChannelRecoveries,
      gatedButFailedHits,
      shellGravityCalls,
      maxShellGravityStreak,
      shellGravityNudges,
      toolSurfaceOverlap: toolSurfaceOverlapDetected,
      cooldownSuppressed,
      precisionGateSuppressed,
      budgetSuppressed,
    },
    latencyMs: {
      samples: latencies.length,
      meanMs,
      p50Ms,
      p95Ms,
      p99Ms,
      maxMs,
    },
    byStream,
    byModel: Object.values(byModel).sort((a, b) => b.rounds - a.rounds),
    byChannel,
    byLevel,
    byReflex: byReflexList,
    sampleEvents,
  };

  if (ownsStore) store.close();
  return report;
}

export function formatReplayTerminal(report) {
  const s = report.summary;
  const l = report.latencyMs;
  const windowLabel = report.windowHours === null ? 'all-records' : `${report.windowHours}h`;
  const formatsLabel = report.inputFormats?.length ? report.inputFormats.join('+') : 'none';
  const lines = [
    `=== cortico-self-evo 影子回放报告 (window=${windowLabel}, format=${formatsLabel}) ===`,
    `扫描文件: ${s.filesScanned} | 扫描调用: ${s.totalCallsScanned} | 模拟轮次: ${s.totalRoundsSimulated} | 实盘失败调用: ${s.failedCallsObserved} | 回放耗时: ${report.runtimeMs}ms`,
    `路由延迟: p50=${l.p50Ms}ms | p95=${l.p95Ms}ms | p99=${l.p99Ms}ms | max=${l.maxMs}ms (目标 p95 < 2.0ms)`,
    `影子触发: ${s.shadowTriggeredRounds}/${s.totalRoundsSimulated} 轮 (${s.shadowTriggerRatePct}%) | 强模型清晰态 0 注入拦截: ${s.strongClearGatedRounds} 轮 (${s.strongClearGateRatePct}%)`,
    `门控抑制: 精准门控=${s.precisionGateSuppressed} | 冷却抑制=${s.cooldownSuppressed} | 预算抑制=${s.budgetSuppressed}`,
    `预计注入 Token: 总计 ${s.totalEstTokens} tok | 触发轮均值 ${s.avgEstTokensPerInjectedRound} tok | 全局均摊 ${s.avgEstTokensPerAllRounds} tok/轮`,
    `Shell Gravity: 纯读搜=${s.shellGravityCalls}次 (最长连续=${s.maxShellGravityStreak}) | 轻推触发=${s.shellGravityNudges}次 | 工具面重叠=${s.toolSurfaceOverlap ? '是' : '否'}`,
    `潜在可挽救信号: 当轮前哨命中=${s.preFlightSalvageableHits} | 后1-3轮同类失败=${s.next1to3SameFailureHits} | 报错L1自愈=${s.errorChannelRecoveries} | 门控放行错失=${s.gatedButFailedHits}`,
    `首命中触发通道(按轮): error=${report.byChannel.error} | transition=${report.byChannel.transition} | lexical=${report.byChannel.lexical}`,
    '',
    '按流/源汇总:',
  ];
  for (const [name, st] of Object.entries(report.byStream)) {
    lines.push(`  - ${name.padEnd(12)} files=${st.files} rounds=${st.rounds} calls=${st.calls} failed=${st.failedCalls} shadowTrig=${st.shadowTriggers} gated=${st.strongClearGated} estTok=${st.estTokens} salvage=${st.salvageableSignals} shellGrav=${st.shellGravityCalls}`);
  }
  lines.push('', '按模型汇总:');
  for (const m of report.byModel) {
    lines.push(`  - ${m.modelFamily.padEnd(20)} tier=${m.modelTier.padEnd(6)} rounds=${m.rounds} calls=${m.calls} shadowTrig=${m.shadowTriggers} gated=${m.strongClearGated} estTok=${m.estTokens}`);
  }
  lines.push('', '按 Reflex 卡片拆解:');
  lines.push('Reflex ID                        |  Trig | Gated | ErrCh | TrnCh | LexCh | EstTok | CurSalv | Next1-3 | GateMiss');
  lines.push('-'.repeat(112));
  for (const r of report.byReflex) {
    lines.push([
      r.reflexId.padEnd(32),
      String(r.shadowTriggers).padStart(5),
      String(r.strongClearGated).padStart(5),
      String(r.channels.error).padStart(5),
      String(r.channels.transition).padStart(5),
      String(r.channels.lexical).padStart(5),
      String(r.estTokens).padStart(6),
      String(r.preFlightSalvageable).padStart(7),
      String(r.next1to3SameFailure).padStart(7),
      String(r.gatedButFailed).padStart(8),
    ].join(' | '));
  }
  return lines.join('\n');
}
