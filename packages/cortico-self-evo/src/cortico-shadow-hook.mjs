// Lightweight, fail-open Cortico MainLoop shadow/active adapter for cortico-self-evo.
// Modes:
//   - 'off':    no-op, returns original outbound untouched
//   - 'shadow': NEVER mutates outbound; writes structured shadow telemetry JSONL & store stats
//   - 'active': attaches transient requestTail ONLY onto a cloned outbound copy;
//               original session.records & prefix hashes remain 100% invariant.
// Any internal exception is strictly fail-open (caught & counted, never breaks MainLoop).

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRequestTailOverlay, canAttachTail, ReflexRouter } from './reflex-router.mjs';
import { upgradeBundledCatalog } from './catalog-upgrade.mjs';
import { bindTask, boundedAdd, targetKey } from './evidence.mjs';
import { loadCatalogFiles, ReflexStore } from './reflex-store.mjs';
import {
  deviceResult,
  transportFailed,
  verifiedRetry,
  classifyModel,
  detectShellGravity,
  extractBadSmells,
  extractPreFlightSignals,
  extractTargetPaths,
  extractToolErrorCode,
  isBackgroundReceipt,
  isToolCallFailed,
} from './telemetry-signals.mjs';

const DEFAULT_CATALOG_PATH = fileURLToPath(new URL('../catalog/default-reflexes.json', import.meta.url));
const WRITE_OR_EDIT_TOOLS = new Set(['workspace_write', 'workspace_edit', 'write_file', 'edit_file']);
export const VALID_HOOK_MODES = Object.freeze(['off', 'shadow', 'active']);

function extractLastUserText(outbound) {
  if (!Array.isArray(outbound) || outbound.length === 0) return '';
  for (let i = outbound.length - 1; i >= 0; i--) {
    const rec = outbound[i];
    if (!rec || typeof rec !== 'object') continue;
    if (rec.version === 2 && rec.item) {
      if (rec.item.type === 'message' && rec.item.role === 'user') {
        if (typeof rec.item.content === 'string') return rec.item.content;
        if (Array.isArray(rec.item.content)) {
          return rec.item.content.map((p) => p?.text ?? '').join(' ').trim();
        }
      }
      continue;
    }
    if (rec.role === 'user') {
      return typeof rec.content === 'string' ? rec.content : '';
    }
  }
  return '';
}

function extractActiveTools(ctx) {
  if (Array.isArray(ctx?.activeTools)) return ctx.activeTools;
  if (Array.isArray(ctx?.schemas)) return ctx.schemas.map((s) => s?.name).filter(Boolean);
  if (Array.isArray(ctx?.tools)) return ctx.tools.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
  if (Array.isArray(ctx?.allowedTools)) return ctx.allowedTools;
  return [];
}

/**
 * Creates a pluggable, fail-open Cortico MainLoop hook.
 *
 * @param {{
 *   mode?: 'off' | 'shadow' | 'active',
 *   dbPath?: string,
 *   catalogPath?: string | null,
 *   extraCatalogPaths?: string[],
 *   telemetryPath?: string | null,
 *   includeGauge?: boolean,
 *   budgetTokens?: number,
 *   maxItems?: number,
 *   onError?: (err: unknown, phase: string) => void,
 * }} [options]
 */
export function createSelfEvoHook(options = {}) {
  let mode = VALID_HOOK_MODES.includes(options.mode) ? options.mode : 'shadow';
  const telemetryPath = options.telemetryPath ?? null;
  const catalogPath = options.catalogPath === undefined ? DEFAULT_CATALOG_PATH : options.catalogPath;
  const extraCatalogPaths = Array.isArray(options.extraCatalogPaths) ? options.extraCatalogPaths : [];
  const budgetTokens = Number.isFinite(options.budgetTokens) ? options.budgetTokens : 360;
  const maxItems = Number.isInteger(options.maxItems) ? options.maxItems : 2;
  const maxCardsPerRound = Number.isInteger(options.maxCardsPerRound) ? options.maxCardsPerRound : maxItems;
  const maxTokensPerSession = options.maxTokensPerSession === null || options.maxTokensPerSession === Infinity
    ? Infinity
    : Number.isFinite(options.maxTokensPerSession)
      ? options.maxTokensPerSession
      : 2400;
  const respectCooldowns = options.respectCooldowns !== false;
  const defaultIncludeGauge = options.includeGauge;
  const onError = typeof options.onError === 'function' ? options.onError : null;

  let store = null;
  let router = null;
  let dataVersion = null;
  let readVersion = null;
  let closed = false;
  let initError = null;
  const sessionState = new Map();

  const counters = {
    beforeCalls: 0,
    afterCalls: 0,
    shadowLogged: 0,
    activeInjected: 0,
    observedRetries: 0,
    independentSamples: 0,
    unassignedObservations: 0,
    repeatedErrors: 0,
    staleOrDuplicate: 0,
    deviceResults: {},
    transportFailures: 0,
    gatedCount: 0,
    failOpenErrors: 0,
    lastError: null,
  };

  function recordFailOpen(phase, err) {
    counters.failOpenErrors += 1;
    counters.lastError = `[${phase}] ${err instanceof Error ? err.message : String(err)}`;
    if (onError) {
      try { onError(err, phase); } catch {}
    }
  }

  function ensureInitialized() {
    if (closed) throw new Error('SelfEvoHook is closed');
    if (initError) throw initError;
    if (router && store) return;
    try {
      if (telemetryPath) mkdirSync(dirname(telemetryPath), { recursive: true });
      store = options.store ?? new ReflexStore(options.dbPath ?? ':memory:');
      const catalogFiles = [catalogPath, ...extraCatalogPaths].filter(Boolean);
      if (catalogFiles.length > 0 && store.listReflexes({ status: null }).length === 0) {
        const items = loadCatalogFiles(catalogFiles, 'hook-runtime');
        store.seedCatalog(items);
      } else if (catalogPath === DEFAULT_CATALOG_PATH && store.db) {
        upgradeBundledCatalog(store, loadCatalogFiles([catalogPath], 'hook-runtime'));
      }
      // SQLite's data_version changes only on commits by another connection.
      // Local catalog edits are handled by the router's in-memory revision.
      if (store.db && (!store.ownsDb || (options.dbPath && options.dbPath !== ':memory:'))) {
        readVersion = store.db.prepare('PRAGMA data_version');
        dataVersion = readVersion.get().data_version;
      }
      router = new ReflexRouter(store, {
        maxCardsPerRound,
        maxTokensPerSession,
        respectCooldowns,
      });
    } catch (err) {
      initError = err;
      throw err;
    }
  }

  function getSession(sessionKey, model = null) {
    const key = String(sessionKey || 'default');
    let st = sessionState.get(key);
    if (st && model && st.model && model !== st.model) {
      router.resetSession(key);
      st = null;
    }
    if (!st) {
      if (sessionState.size >= 512) sessionState.delete(sessionState.keys().next().value);
      st = {
        callIds: new Set(),
        requestIds: new Set(),
        turnId: null,
        task: null,
        hostTask: false,
        lastTarget: null,
        lastTool: null,
        lastErrorCode: null,
        badSmells: [],
        signals: [],
        lastPaths: [],
        dupStreak: 0,
        shellGravityStreak: 0,
        pendingRunAfterWrite: false,
        bgJobTurnsRemaining: 0,
        jobPollingStreak: 0,
        roundCounter: 0,
        prevSig: null,
        stalledOrResynced: false,
        pendingRoute: null,
        model,
      };
      sessionState.set(key, st);
    }
    if (model) st.model = model;
    return st;
  }

  function appendTelemetry(record) {
    if (!telemetryPath) return;
    try { appendFileSync(telemetryPath, `${JSON.stringify(record)}\n`, 'utf8'); }
    catch (error) { recordFailOpen('telemetry', error); }
  }

  function beforeRequest(ctx = {}) {
    counters.beforeCalls += 1;
    const rawOutbound = ctx?.outbound ?? ctx?.messages ?? ctx?.sessionRecords ?? [];
    if (mode === 'off' || closed) {
      return {
        mode,
        outbound: rawOutbound,
        tailText: '',
        mutated: false,
        route: null,
        error: null,
      };
    }

    try {
      if (options._faultBeforeRequest) {
        options._faultBeforeRequest(ctx);
      }
      ensureInitialized();

      const sessionKey = ctx.sessionId || ctx.role || 'default';
      const modelInfo = classifyModel(ctx.spec?.model || ctx.modelFamily, ctx.provider);
      const modelFamily = ctx.modelFamily || modelInfo.modelFamily;
      const st = getSession(sessionKey, modelFamily);
      const skip = { mode, outbound: rawOutbound, tailText: '', mutated: false, route: null, error: null };
      if (ctx.requestId != null && !boundedAdd(st.requestIds, ctx.requestId)) return skip;
      st.pendingRoute = null;
      st.turnId = ctx.turnId ?? null;
      if (bindTask(st, ctx)) {
        st.lastTool = st.lastErrorCode = st.lastTarget = null;
        st.badSmells = st.signals = st.lastPaths = [];
      }
      st.roundCounter += 1;
      const prior = { tool: st.lastTool, code: st.lastErrorCode, target: st.lastTarget };
      st.lastErrorCode = st.lastTarget = null;
      if (mode === 'active' && !canAttachTail(rawOutbound)) return skip;
      const modelTier = ctx.modelTier || modelInfo.modelTier;
      const wireFormat = ctx.wireFormat || modelInfo.wireFormat;
      const activeTools = extractActiveTools(ctx);
      const userText = ctx.userText !== undefined ? String(ctx.userText) : extractLastUserText(rawOutbound);

      const hard = Number(ctx.hardTokens || ctx.spec?.contextWindow || modelInfo.contextWindow);
      const est = Number(ctx.estTokens ?? 0);
      const ctxRatio = Number.isFinite(ctx.ctxRatio)
        ? ctx.ctxRatio
        : (hard > 0 && est > 0 ? Math.min(1.0, est / hard) : 0);

      const includeGauge = defaultIncludeGauge === true;

      const routeSignals = new Set(ctx.signals ?? st.signals);
      if (st.pendingRunAfterWrite && activeTools.includes('workspace_run')) {
        routeSignals.add('script_after_write');
      }

      if (readVersion) {
        const version = readVersion.get().data_version;
        if (version !== dataVersion) router.refreshIndex();
        dataVersion = version;
      }
      const route = router.route({
        sessionId: sessionKey,
        modelFamily,
        modelTier,
        provider: ctx.provider || 'default',
        wireFormat,
        channel: ctx.channel || 'direct',
        role: ctx.role || null,
        userText,
        activeTools,
        allowedTools: ctx.allowedTools ?? activeTools,
        lastTool: ctx.lastTool !== undefined ? ctx.lastTool : st.lastTool,
        lastErrorCode: ctx.lastErrorCode !== undefined ? ctx.lastErrorCode : prior.code,
        badSmells: ctx.badSmells ?? st.badSmells,
        signals: [...routeSignals],
        shellGravityStreak: ctx.shellGravityStreak ?? st.shellGravityStreak,
        targetPaths: ctx.targetPaths ?? st.lastPaths,
        ctxRatio,
        dupStreak: ctx.dupStreak ?? st.dupStreak,
        stalledOrResynced: ctx.stalledOrResynced ?? st.stalledOrResynced,
        round: ctx.round ?? st.roundCounter,
        maxRounds: ctx.maxRounds ?? null,
        bgJobs: ctx.bgJobs ?? [],
        peerSnapshot: ctx.peerSnapshot ?? null,
        budgetTokens,
        maxItems,
        maxCardsPerRound: ctx.maxCardsPerRound ?? maxCardsPerRound,
        maxTokensPerSession: ctx.maxTokensPerSession ?? maxTokensPerSession,
        includeGauge,
        turnId: ctx.turnId ?? null,
        probeRoll: ctx.probeRoll ?? null,
      });

      const gatedItems = route.suppressed.filter((s) => s.reason === 'strong-clear-zero-gate');
      if (gatedItems.length > 0 && route.selected.length === 0) {
        counters.gatedCount += 1;
      }

      if (mode === 'shadow') {
        if (route.selected.length > 0 || gatedItems.length > 0) {
          counters.shadowLogged += 1;
          appendTelemetry({
            ts: new Date().toISOString(),
            mode: 'shadow',
            sessionId: ctx.sessionId || ctx.role || 'default',
            round: ctx.round ?? null,
            modelFamily,
            modelTier,
            wireFormat,
            fogState: route.fogState,
            brainFog: route.brainFog,
            reflexTokens: route.reflexTokens,
            latencyMs: route.latencyMs,
            selected: route.selected.map((s) => ({
              id: s.reflex.id,
              level: s.level,
              channel: s.channel,
              tokens: s.projected.tokens,
              matchedError: s.matchedError,
              utility: s.utility,
            })),
            gated: gatedItems.map((g) => g.id),
          });

          for (const sel of route.selected) {
            store.recordShadowObservation({
              modelFamily,
              reflexId: sel.reflex.id,
              channel: sel.channel,
              projectedLevel: sel.level,
              gated: false,
              salvageable: false,
              brainFog: sel.brainFog,
              triggerScore: sel.triggerScore,
              utility: sel.utility,
              estTokens: sel.projected.tokens,
              matchedError: sel.matchedError,
              turnId: ctx.turnId ?? null,
            });
          }
        }
        return {
          mode,
          outbound: rawOutbound,
          tailText: route.tailText,
          mutated: false,
          route,
          error: null,
        };
      }

      const admit = router.adviceBudget(sessionKey, route);
      if (!route.tailText || !Array.isArray(rawOutbound) || rawOutbound.length === 0) {
        return {
          mode,
          outbound: rawOutbound,
          tailText: '',
          mutated: false,
          route, admit,
          error: null,
        };
      }

      const overlay = buildRequestTailOverlay(rawOutbound, route);
      if (overlay.mutated) {
        const selected = [];
        for (const sel of route.selected) {
          const data = {
            modelFamily, reflexId: sel.reflex.id, channel: sel.channel, injectedLevel: sel.level,
            wasProbe: sel.wasProbe, brainFog: sel.brainFog, triggerScore: sel.triggerScore,
            utility: sel.utility, tokensInjected: sel.projected.tokens, matchedError: sel.matchedError,
            turnId: st.turnId, defaultLevel: modelTier === 'weak' ? 'L3' : modelTier === 'strong' ? 'L1' : 'L2',
          };
          try { store.recordAttachment(data); }
          catch (error) { recordFailOpen('attachment', error); continue; }
          if (prior.target && prior.code && prior.code === sel.matchedError
              && prior.tool === (ctx.lastTool ?? prior.tool)) {
            selected.push(data);
          }
        }
        if (selected.length) st.pendingRoute = { ...prior, selected };
        counters.activeInjected += 1;
        appendTelemetry({
          ts: new Date().toISOString(),
          mode: 'active',
          sessionId: ctx.sessionId || ctx.role || 'default',
          round: ctx.round ?? null,
          modelFamily,
          modelTier,
          wireFormat,
          fogState: route.fogState,
          brainFog: route.brainFog,
          reflexTokens: route.reflexTokens,
          latencyMs: route.latencyMs,
          sessionHash: overlay.sessionHash,
          prefixBeforeLastHash: overlay.prefixBeforeLastHash,
          selected: route.selected.map((s) => ({
            id: s.reflex.id,
            level: s.level,
            channel: s.channel,
            tokens: s.projected.tokens,
          })),
        });
      }

      return {
        mode,
        outbound: overlay.outbound,
        tailText: overlay.tailText,
        mutated: overlay.mutated,
        sessionHash: overlay.sessionHash,
        prefixBeforeLastHash: overlay.prefixBeforeLastHash,
        outboundPrefixBeforeLastHash: overlay.outboundPrefixBeforeLastHash,
        route, admit,
        error: null,
      };
    } catch (err) {
      sessionState.delete(String(ctx?.sessionId || ctx?.role || 'default'));
      recordFailOpen('beforeRequest', err);
      return {
        mode,
        outbound: rawOutbound,
        tailText: '',
        mutated: false,
        route: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function afterTool(ctx = {}) {
    counters.afterCalls += 1;
    if (mode === 'off' || closed) {
      return { ok: true, mode, error: null };
    }

    try {
      if (options._faultAfterTool) {
        options._faultAfterTool(ctx);
      }
      ensureInitialized();

      const st = getSession(ctx.sessionId || ctx.role || 'default');
      if ((ctx.turnId != null && st.turnId != null && ctx.turnId !== st.turnId)
          || (ctx.modelFamily && st.model && ctx.modelFamily !== st.model)
          || (ctx.callId != null && !boundedAdd(st.callIds, JSON.stringify([ctx.turnId, ctx.callId])))) {
        counters.staleOrDuplicate += 1;
        return { ok: true, mode, ignored: true, error: null };
      }
      const tool = String(ctx.tool || '');
      const args = ctx.args ?? null;
      const receipt = typeof ctx.receipt === 'object' ? JSON.stringify(ctx.receipt) : String(ctx.receipt || '');
      const call = { ...ctx, tool, receipt };
      const device = deviceResult(call);
      if (transportFailed(call)) counters.transportFailures++;
      if (device) counters.deviceResults[device] = (counters.deviceResults[device] ?? 0) + 1;
      const failed = isToolCallFailed(call);
      const errCode = failed ? extractToolErrorCode(receipt, true) : null;
      const smells = extractBadSmells(tool, args, receipt, failed);
      const preSignals = extractPreFlightSignals(tool, args);
      const gravity = detectShellGravity(tool, args);
      const paths = extractTargetPaths(tool, args);

      if (bindTask(st, ctx)) st.pendingRoute = null;
      const sig = targetKey(tool, args, st.task);
      st.lastTarget = sig;
      if (sig && st.prevSig === sig && tool !== 'end_turn') {
        st.dupStreak += 1;
      } else if (failed && st.lastTool === tool && st.lastErrorCode) {
        st.dupStreak += 1;
      } else {
        st.dupStreak = 0;
      }
      st.prevSig = sig;
      st.lastTool = tool || st.lastTool;
      st.lastErrorCode = errCode;
      st.badSmells = smells;
      st.lastPaths = paths;
      st.stalledOrResynced = errCode === 'WORKSPACE_TRANSPORT_RESYNCED';

      if (gravity.isShellGravity) {
        st.shellGravityStreak += 1;
      } else if (tool === 'workspace_read' || tool === 'workspace_search' || tool === 'workspace_run') {
        st.shellGravityStreak = 0;
      }

      if (WRITE_OR_EDIT_TOOLS.has(tool)) {
        st.pendingRunAfterWrite = true;
      } else if (tool === 'workspace_run') {
        st.pendingRunAfterWrite = false;
      }

      const bgStarted = isBackgroundReceipt(receipt);
      if (bgStarted) st.bgJobTurnsRemaining = 6;
      else if (tool === 'workspace_job' && (args?.action === 'wait' || args?.action === 'cancel')) st.bgJobTurnsRemaining = 0;
      else if (st.bgJobTurnsRemaining > 0) st.bgJobTurnsRemaining -= 1;

      if (tool === 'workspace_job' && (args?.action === 'tail' || args?.action === 'list')) {
        st.jobPollingStreak += 1;
      } else if (st.dupStreak >= 1 && tool === 'workspace_run') {
        st.jobPollingStreak += 1;
      } else {
        st.jobPollingStreak = 0;
      }

      const nextSignals = new Set(preSignals);
      if (bgStarted) nextSignals.add('bg_job_started');
      if (st.bgJobTurnsRemaining > 0) nextSignals.add('bg_job_active');
      if (st.jobPollingStreak >= 1) nextSignals.add('job_polling');
      if (tool === 'workspace_run' && failed) nextSignals.add('run_failed');
      if (st.pendingRunAfterWrite) nextSignals.add('script_after_write');
      st.signals = [...nextSignals];

      // Multiple tools can complete after one request. Only a matching retry
      // can settle the attachment. The next request expires it unconditionally.
      const pending = st.pendingRoute;
      if (pending && pending.tool === tool && pending.target === sig) {
        st.pendingRoute = null;
        const violation = failed && errCode === pending.code;
        const rescued = !failed && verifiedRetry(call);
        if (rescued || violation) {
          if (rescued) counters.observedRetries++;
          else counters.repeatedErrors++;
          if (st.hostTask && st.task === null) {
            // Count the observed retry and the already paid attachment. A
            // delivery with no verified task never enters the mastery sample.
            counters.unassignedObservations++;
          } else {
            for (const data of pending.selected) {
              const row = store.recordOutcome({ ...data, taskId: st.task ?? undefined,
                alreadyAttached: true, violation, rescued });
              if (st.task && !row.duplicate) counters.independentSamples++;
            }
            router.refreshIndex();
          }
        }
      }

      return {
        ok: true,
        mode,
        errCode,
        smells,
        dupStreak: st.dupStreak,
        shellGravityStreak: st.shellGravityStreak,
        error: null,
      };
    } catch (err) {
      sessionState.delete(String(ctx?.sessionId || ctx?.role || 'default'));
      recordFailOpen('afterTool', err);
      return {
        ok: false,
        mode,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    sessionState.clear();
    try {
      if (store && !options.store) {
        store.close();
      }
    } catch (err) {
      recordFailOpen('close', err);
    }
  }

  return {
    get mode() {
      return mode;
    },
    setMode(nextMode) {
      if (mode !== nextMode && VALID_HOOK_MODES.includes(nextMode)) {
        sessionState.clear();
        router?.resetSession();
        mode = nextMode;
      }
    },
    beforeRequest,
    afterTool,
    close,
    getStats() {
      return {
        mode,
        closed,
        ...counters,
        deviceResults: { ...counters.deviceResults },
      };
    },
    getStore() {
      return store;
    },
  };
}
