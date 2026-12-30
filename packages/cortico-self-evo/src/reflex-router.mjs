// Sub-2ms deterministic 3-channel ReflexRouter + Precision Signal Gate +
// Per-Card Cooldown + Session Hard Budgets + Brain-Fog Detector +
// Strong-Model Clear-State 0-Injection Gate + Pure Outbound Transient requestTail Overlay.

import { createHash } from 'node:crypto';
import { segmentForFts } from './text-tf.mjs';
import { renderPeerGauge } from './gauge.mjs';
import { empiricalFailPosterior, estimateTokens, isProtectedRedline, projectReflex } from './reflex-store.mjs';
import { detectToolSurfaceOverlap } from './telemetry-signals.mjs';
import { BUILTIN_TOOL_OWNERS } from './builtin-contracts.mjs';

function mentionsAvailableTools(text, available, declared) {
  const names = text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? [];
  for (const [, name] of text.matchAll(/\b([a-z]\w+)\s*\(\s*\{/g)) {
    if (!available.has(name)) return false;
  }
  return names.every(name => available.has(name) || !(Object.hasOwn(BUILTIN_TOOL_OWNERS, name)
    || declared.includes(name) || /^(?:peer_|mem_|self_memory_|coodock_|milkcoo_app_|(?:pet_)?cua_)/.test(name)));
}

const GENERIC_SUBWORD_STOPS = new Set(['workspace', 'world', 'peer', 'file', 'files', 'tool']);
const MAX_TRACKED_SESSIONS = 512;
const LEVEL_RANK = Object.freeze({ L0: 0, L1: 1, L2: 2, L3: 3 });

function normalizePathSlashes(rawPath) {
  return String(rawPath || '').trim().replace(/\\/g, '/');
}

function normalizePathForGlob(rawPath) {
  const s = normalizePathSlashes(rawPath);
  if (s.length > 1 && s.endsWith('/')) return s.slice(0, -1);
  return s;
}

function globToRegex(glob) {
  const escaped = normalizePathForGlob(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function deterministicUnitHash(key) {
  const hex = createHash('sha256').update(String(key)).digest('hex').slice(0, 8);
  return parseInt(hex, 16) / 0x1_0000_0000;
}

/**
 * Computes real-time session brain-fog multiplier Phi(s_t) >= 1.0.
 */
export function computeBrainFog({
  ctxRatio = 0,
  matchedError = false,
  dupStreak = 0,
  stalledOrResynced = false,
} = {}) {
  const ratio = Math.max(0, Math.min(1.5, Number(ctxRatio || 0)));
  const ctxPenalty = 2.5 * Math.max(0, (ratio - 0.55) / 0.45) ** 2;
  const errBoost = matchedError ? 20.0 : 0;
  const dupBoost = 4.0 * Math.max(0, Number(dupStreak || 0));
  const stallBoost = stalledOrResynced ? 3.0 : 0;
  const phi = 1 + ctxPenalty + errBoost + dupBoost + stallBoost;
  const fogState = phi >= 5.0 ? 'foggy' : phi >= 1.5 ? 'elevated' : 'clear';
  return { phi: +phi.toFixed(4), fogState };
}

export class ReflexRouter {
  constructor(store, options = {}) {
    this.store = store;
    this.defaultMaxCardsPerRound = Number.isInteger(options.maxCardsPerRound)
      ? Math.max(0, options.maxCardsPerRound)
      : 2;
    this.defaultMaxTokensPerSession = options.maxTokensPerSession === null || options.maxTokensPerSession === Infinity
      ? Infinity
      : Number.isFinite(options.maxTokensPerSession)
        ? Math.max(0, options.maxTokensPerSession)
        : 2400;
    this.respectCooldowns = options.respectCooldowns !== false;
    this.reflexes = [];
    this.byError = new Map();
    this.bySmell = new Map();
    this.byTool = new Map();
    this.keywordTokens = new Map();
    this.pathMatchers = new Map();
    this.lowerAntiTriggers = new Map();
    this.masteryCache = new Map();
    this.sessions = new Map();
    this.refreshIndex();
  }

  refreshIndex() {
    this.reflexes = this.store.listReflexes({ status: 'active' });
    this.revision = this.store.catalogRevision;
    this.byError.clear();
    this.bySmell.clear();
    this.byTool.clear();
    this.keywordTokens.clear();
    this.pathMatchers.clear();
    this.lowerAntiTriggers.clear();

    for (const r of this.reflexes) {
      for (const code of r.triggers?.errorCodes || []) {
        if (!this.byError.has(code)) this.byError.set(code, []);
        this.byError.get(code).push(r);
      }
      for (const smell of r.triggers?.badSmells || []) {
        if (!this.bySmell.has(smell)) this.bySmell.set(smell, []);
        this.bySmell.get(smell).push(r);
      }
      for (const tool of r.triggers?.tools || []) {
        if (!this.byTool.has(tool)) this.byTool.set(tool, []);
        this.byTool.get(tool).push(r);
      }

      const kwSet = new Set();
      for (const rawKw of r.triggers?.intentKeywords || []) {
        const cleanKw = String(rawKw || '').trim().toLowerCase();
        if (!cleanKw) continue;
        for (const tok of segmentForFts(cleanKw, { forQuery: true })) {
          if (GENERIC_SUBWORD_STOPS.has(tok) && cleanKw !== tok) continue;
          kwSet.add(tok);
        }
      }
      this.keywordTokens.set(r.id, kwSet);

      this.pathMatchers.set(
        r.id,
        (r.triggers?.pathGlobs || []).map((g) => {
          const normGlob = normalizePathForGlob(g);
          return {
            raw: g,
            matchFull: normGlob.includes('/') || /^[a-z]:$/i.test(normGlob),
            rx: globToRegex(normGlob),
          };
        }),
      );
      this.lowerAntiTriggers.set(
        r.id,
        (r.antiTriggers || []).map((a) => String(a).toLowerCase()),
      );
    }

    this.hasKeywords = [...this.keywordTokens.values()].some(words => words.size);
    this.masteryCache.clear();
    for (const m of this.store.listMastery()) {
      this.masteryCache.set(`${m.modelFamily}::${m.reflexId}`, m);
    }
  }

  _getMastery(modelFamily, reflexId, defaultLevel) {
    const key = `${modelFamily}::${reflexId}`;
    let m = this.masteryCache.get(key);
    if (!m) {
      m = this.store.emptyMastery?.(modelFamily, reflexId, defaultLevel)
        ?? this.store.getMastery(modelFamily, reflexId, defaultLevel);
      this.masteryCache.set(key, m);
    }
    return m.exposures === 0 && m.activeLevel !== 'L0' ? { ...m, activeLevel: defaultLevel } : m;
  }

  _getOrCreateSession(sessionId) {
    const key = String(sessionId);
    let sess = this.sessions.get(key);
    if (!sess) {
      if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey !== undefined) this.sessions.delete(oldestKey);
      }
      sess = { lastRound: 0, tokensUsed: 0, cooldowns: new Map() };
      this.sessions.set(key, sess);
    }
    return sess;
  }

  /** Share this request's remaining budget with the Bot. A control case
   * must fit the same reference as its paired arm, but costs no injected
   * tokens. Persist eligibility before charging or modifying the wire. */
  adviceBudget(sessionId, route) {
    const session = this.sessions.get(String(sessionId));
    let cards = route.remainingCards;
    let tokens = route.remainingTokens;
    return (text, commit, show = true) => {
      if (!session || this.sessions.get(String(sessionId)) !== session
          || session.lastRound !== route.round || cards < 1) return false;
      const cost = estimateTokens(text);
      if (!cost || cost > tokens || !commit()) return false;
      if (show) {
        cards--;
        tokens -= cost;
        session.tokensUsed += cost;
      }
      return true;
    };
  }

  resetSession(sessionId) {
    if (sessionId === undefined || sessionId === null) {
      this.sessions.clear();
      return;
    }
    this.sessions.delete(String(sessionId));
  }

  getSessionState(sessionId) {
    const sess = this.sessions.get(String(sessionId));
    if (!sess) return null;
    return {
      lastRound: sess.lastRound,
      tokensUsed: sess.tokensUsed,
      cooldowns: Object.fromEntries(sess.cooldowns.entries()),
    };
  }

  /**
   * Executes disposable JIT warmup rounds without polluting persistent SQLite or cache state.
   */
  warmup(rounds = 48) {
    const sampleFrames = [
      {
        modelFamily: '__warmup_weak__',
        modelTier: 'weak',
        wireFormat: 'openai-json',
        userText: 'edit anchor file script job search',
        lastTool: 'workspace_edit',
        activeTools: ['workspace_edit', 'workspace_read', 'workspace_run'],
        targetPaths: ['src/app.mjs', 'scripts/check.sh'],
        ctxRatio: 0.65,
        includeGauge: true,
      },
      {
        modelFamily: '__warmup_strong__',
        modelTier: 'strong',
        wireFormat: 'openai-responses',
        userText: 'continue check',
        lastTool: 'workspace_run',
        activeTools: ['workspace_run'],
        ctxRatio: 0.30,
        includeGauge: false,
      },
      {
        modelFamily: '__warmup_strong__',
        modelTier: 'strong',
        wireFormat: 'openai-responses',
        userText: 'retry edit',
        lastTool: 'workspace_edit',
        lastErrorCode: 'WORKSPACE_EDIT_ANCHOR_MISMATCH',
        activeTools: ['workspace_edit', 'workspace_read'],
        badSmells: ['repeated_edit_fail'],
        ctxRatio: 0.72,
        dupStreak: 1,
        includeGauge: true,
      },
    ];
    for (let i = 0; i < rounds; i++) {
      this.route(sampleFrames[i % sampleFrames.length]);
    }
    for (const key of this.masteryCache.keys()) {
      if (key.startsWith('__warmup_')) this.masteryCache.delete(key);
    }
  }

  /**
   * Synchronous <2ms 3-channel Reflex routing decision with precision gates,
   * per-card cooldowns, and session/round hard budgets (zero I/O or network calls).
   */
  route(frame = {}) {
    const t0 = performance.now();
    if (this.revision !== this.store.catalogRevision) this.refreshIndex();
    const {
      sessionId = null,
      modelFamily = 'unknown',
      modelTier = 'unknown',
      provider = 'default',
      wireFormat = 'unknown',
      channel = 'direct',
      role = null,
      userText = '',
      activeTools = [],
      observedTools = [],
      allowedTools = null,
      lastTool = null,
      lastErrorCode = null,
      badSmells = [],
      signals = [],
      shellGravityStreak = 0,
      toolSurfaceOverlap = undefined,
      targetPaths = [],
      ctxRatio = 0,
      dupStreak = 0,
      stalledOrResynced = false,
      round = null,
      maxRounds = null,
      bgJobs = [],
      peerSnapshot = null,
      budgetTokens = 360,
      maxItems = undefined,
      maxCardsPerRound = undefined,
      maxTokensPerSession = undefined,
      respectCooldowns = undefined,
      includeGauge = false,
      turnId = null,
      probeRoll = null,
    } = frame;

    const session = sessionId ? this._getOrCreateSession(sessionId) : null;
    const currentRound = session
      ? (Number.isInteger(round) && round > session.lastRound ? round : session.lastRound + 1)
      : (Number.isInteger(round) ? round : 0);
    if (session) session.lastRound = currentRound;

    const effectiveRespectCooldowns = respectCooldowns !== undefined
      ? Boolean(respectCooldowns)
      : this.respectCooldowns;
    const effectiveMaxCards = Math.max(
      0,
      Math.floor(Number(maxCardsPerRound ?? maxItems ?? this.defaultMaxCardsPerRound)),
    );
    const rawSessionCap = maxTokensPerSession !== undefined
      ? maxTokensPerSession
      : (session ? this.defaultMaxTokensPerSession : Infinity);
    const effectiveSessionCap = rawSessionCap === null || rawSessionCap === Infinity
      ? Infinity
      : Math.max(0, Number(rawSessionCap));

    const defaultLevel = modelTier === 'weak' ? 'L3' : modelTier === 'strong' ? 'L1' : 'L2';
    const baseFog = computeBrainFog({ ctxRatio, matchedError: false, dupStreak, stalledOrResynced });
    const qTokens = userText && this.hasKeywords ? segmentForFts(userText, { forQuery: true }) : [];
    const activeToolSet = new Set(activeTools);
    const allowedSet = Array.isArray(allowedTools)
      ? new Set(allowedTools.filter(t => !Array.isArray(frame.activeTools) || activeToolSet.has(t)))
      : activeToolSet;
    const observedToolSet = new Set(observedTools);
    const smellSet = new Set(badSmells);
    const signalSet = new Set(Array.isArray(signals) ? signals : []);
    if (Number(shellGravityStreak) >= 2) signalSet.add('shell_gravity_streak');
    if (Array.isArray(bgJobs) && bgJobs.length > 0) signalSet.add('bg_job_active');

    const surfaceInfo = detectToolSurfaceOverlap(allowedSet ?? activeToolSet);
    const effectiveOverlap = toolSurfaceOverlap !== undefined ? Boolean(toolSurfaceOverlap) : surfaceInfo.overlap;

    const lowerUser = userText ? String(userText).toLowerCase() : '';
    const normPaths = targetPaths.map((p) => {
      const full = normalizePathForGlob(p);
      return {
        full,
        base: full.split('/').pop() || full,
      };
    });

    const scored = [];
    const suppressed = [];

    for (const r of this.reflexes) {
      const sc = r.scope || {};
      if (Array.isArray(sc.excludeChannels) && sc.excludeChannels.includes(channel)) {
        suppressed.push({ id: r.id, reason: 'excluded-channel' });
        continue;
      }
      if (Array.isArray(sc.includeRoles) && sc.includeRoles.length > 0 && !sc.includeRoles.includes(role)) {
        suppressed.push({ id: r.id, reason: 'role-scope' });
        continue;
      }
      if (sc.injectTiers?.length && !sc.injectTiers.includes('*') && !sc.injectTiers.includes(modelTier)
          && !sc.injectTiers.includes(baseFog.fogState) && !lastErrorCode && !isProtectedRedline(r)) {
        suppressed.push({ id: r.id, reason: 'tier-scope' });
        continue;
      }
      if (Array.isArray(sc.providers) && !sc.providers.includes('*') && !sc.providers.includes(provider)) {
        suppressed.push({ id: r.id, reason: 'provider-scope' });
        continue;
      }
      if (Array.isArray(sc.wireFormats) && !sc.wireFormats.includes('*') && !sc.wireFormats.includes(wireFormat)) {
        suppressed.push({ id: r.id, reason: 'wire-format-scope' });
        continue;
      }
      if (allowedSet) {
        const tools = r.triggers?.tools || [];
        if (tools.length && !tools.some((t) => allowedSet.has(t))) {
          suppressed.push({ id: r.id, reason: 'tool-not-allowed' });
          continue;
        }
      }

      const sg = r.triggers?.signalGate || null;
      if (r.stage === 'kit' && r.kit?.verb && !allowedSet.has(r.kit.verb)) {
        suppressed.push({ id: r.id, reason: 'operator-unavailable' });
        continue;
      }
      if (sg?.errorOnly && !(lastErrorCode && r.triggers.errorCodes.includes(lastErrorCode)
          && r.triggers.tools.includes(lastTool) && allowedSet.has(lastTool))) continue;
      if (sg && Array.isArray(sg.requireAllowedToolsAny) && sg.requireAllowedToolsAny.length > 0 && allowedSet) {
        if (!sg.requireAllowedToolsAny.some((t) => allowedSet.has(t))) {
          suppressed.push({ id: r.id, reason: 'required-tool-unavailable' });
          continue;
        }
      }

      let matchedError = null;
      let tError = 0;
      const sourceMatches = !r.triggers.tools.length
        || (r.triggers.tools.includes(lastTool) && allowedSet.has(lastTool));
      if (sourceMatches && lastErrorCode && (r.triggers?.errorCodes?.includes(lastErrorCode) || Object.hasOwn(r.errorRx ?? {}, lastErrorCode))) {
        matchedError = lastErrorCode;
        tError = 1.0;
      } else {
        for (const sm of sourceMatches ? smellSet : []) {
          if (r.triggers?.badSmells?.includes(sm) || Object.hasOwn(r.errorRx ?? {}, sm)) {
            matchedError = sm;
            tError = 1.0;
            break;
          }
        }
      }

      if (!matchedError && lowerUser) {
        const antis = this.lowerAntiTriggers.get(r.id) || [];
        if (antis.some((anti) => anti && lowerUser.includes(anti))) {
          suppressed.push({ id: r.id, reason: 'anti-trigger' });
          continue;
        }
      }

      // Available schemas constrain routing. Only observed activity is evidence.
      let tTransition = 0;
      let pathGlobMatched = false;
      const rTools = r.triggers?.tools || [];
      const observed = sg?.anyOfSignals?.some((signal) => signalSet.has(signal));
      if (observed || (lastTool && rTools.includes(lastTool))) {
        tTransition = 0.85;
      } else if (rTools.some(t => observedToolSet.has(t))) {
        tTransition = 0.78;
      }
      if (normPaths.length) {
        const matchers = this.pathMatchers.get(r.id) || [];
        if (
          normPaths.some((np) =>
            matchers.some((m) => m.rx.test(m.matchFull ? np.full : np.base)),
          )
        ) {
          pathGlobMatched = true;
          if (tTransition < 0.85) tTransition = 0.85;
        }
      }

      let tLexical = 0;
      const kwSet = this.keywordTokens.get(r.id);
      if (qTokens.length && kwSet?.size) {
        let hits = 0;
        for (const qt of qTokens) {
          if (kwSet.has(qt)) hits += 1;
        }
        if (hits > 0) {
          tLexical = 0.75 * Math.min(1, hits / Math.min(2, kwSet.size));
        }
      }

      const triggerScore = Math.max(tError, tTransition, tLexical);
      if (triggerScore < 0.30) continue;

      const triggerChannel = tError >= tTransition && tError >= tLexical
        ? 'error'
        : tTransition >= tLexical
          ? 'transition'
          : 'lexical';

      if (sg) {
        if (sg.allowLexical === false && triggerChannel === 'lexical' && !matchedError) {
          suppressed.push({ id: r.id, reason: 'precision-gate-lexical-blocked', channel: triggerChannel });
          continue;
        }
        const errOk = Boolean(matchedError) && sg.allowError !== false;
        const toolOk = Array.isArray(sg.anyOfTools) && sg.anyOfTools.some((t) => t === lastTool || observedToolSet.has(t));
        const sigOk = Array.isArray(sg.anyOfSignals) && sg.anyOfSignals.some((s) => signalSet.has(s));
        const globOk = Boolean(sg.allowPathGlob) && pathGlobMatched;
        if (!(errOk || toolOk || sigOk || globOk)) {
          suppressed.push({ id: r.id, reason: 'precision-gate-unmet', channel: triggerChannel });
          continue;
        }
      }

      const cooldown = Number(r.cooldownRounds ?? 0);
      const untilRound = session ? (session.cooldowns.get(r.id) ?? -Infinity) : -Infinity;
      let bypassedCooldown = false;
      if (session && effectiveRespectCooldowns && cooldown > 0 && currentRound <= untilRound) {
        if (matchedError) {
          bypassedCooldown = true;
        } else {
          suppressed.push({
            id: r.id,
            reason: 'cooldown-active',
            cooldownUntilRound: untilRound,
            round: currentRound,
          });
          continue;
        }
      }

      const fog = computeBrainFog({
        ctxRatio,
        matchedError: Boolean(matchedError),
        dupStreak,
        stalledOrResynced,
      });

      const mastery = this._getMastery(modelFamily, r.id, defaultLevel);

      if (modelTier === 'strong' && baseFog.fogState === 'clear' && !matchedError && mastery.bareViolations === 0) {
        suppressed.push({
          id: r.id,
          reason: 'strong-clear-zero-gate',
          channel: triggerChannel,
          triggerScore: +triggerScore.toFixed(3),
        });
        continue;
      }

      const tierPrior = modelTier === 'strong'
        ? Math.min(r.baseFailPrior, 0.02)
        : modelTier === 'medium'
          ? Math.min(r.baseFailPrior, 0.18)
          : modelTier === 'weak' ? Math.max(r.baseFailPrior, 0.40) : r.baseFailPrior;
      const pFail = empiricalFailPosterior(mastery, tierPrior, 5);
      const eLoss = triggerScore * Math.min(1, pFail * fog.phi) * r.avgWasteTokens;

      let level;
      if (matchedError) {
        level = !sg?.errorOnly && dupStreak >= 1 ? 'L2' : 'L1';
      } else if (r.stage === 'kit' && mastery.activeLevel === 'L0') {
        level = 'L0';
      } else if (eLoss >= 280 && (mastery.activeLevel === 'L3' || fog.fogState === 'foggy' || modelTier === 'weak')) {
        level = 'L3';
      } else if (eLoss >= 80 && (mastery.activeLevel !== 'L1' || fog.fogState !== 'clear')) {
        level = 'L2';
      } else {
        level = 'L1';
      }

      if (!isProtectedRedline(r)) {
        if (r.maxLevel && LEVEL_RANK[level] > LEVEL_RANK[r.maxLevel]) {
          level = r.maxLevel;
        }
        if (
          r.preferLevel
          && !matchedError
          && fog.fogState !== 'foggy'
          && LEVEL_RANK[level] > LEVEL_RANK[r.preferLevel]
        ) {
          level = r.preferLevel;
        }
      }

      let wasProbe = false;
      if (
        !isProtectedRedline(r)
        && !matchedError
        && fog.fogState !== 'foggy'
        && mastery.consecutiveClean >= 50
        && (level === 'L3' || level === 'L2')
      ) {
        const roll = Number.isFinite(probeRoll) ? probeRoll : deterministicUnitHash(`${turnId ?? ''}:${modelFamily}:${r.id}:${mastery.exposures}`);
        if (roll < 0.10) {
          wasProbe = true;
          level = level === 'L3' ? 'L2' : 'L1';
        }
      }

      const projected = projectReflex(r, level, matchedError, { toolSurfaceOverlap: effectiveOverlap });
      if (!mentionsAvailableTools(projected.text, allowedSet, r.triggers.tools)) {
        suppressed.push({ id: r.id, reason: 'referenced-tool-unavailable' });
        continue;
      }
      if (!projected.text || projected.tokens <= 0) {
        suppressed.push({ id: r.id, reason: wasProbe ? 'ablation-probe-silent' : 'l1-silent-no-error', wasProbe });
        continue;
      }

      const utility = +(eLoss - projected.tokens).toFixed(2);
      if (utility <= 0 && !matchedError) {
        suppressed.push({ id: r.id, reason: 'negative-utility', eLoss, cost: projected.tokens });
        continue;
      }

      scored.push({
        reflex: r,
        projected,
        level,
        channel: triggerChannel,
        matchedError,
        triggerScore: +triggerScore.toFixed(3),
        pFail: +pFail.toFixed(4),
        brainFog: fog.phi,
        fogState: fog.fogState,
        eLoss: +eLoss.toFixed(1),
        utility,
        wasProbe,
        bypassedCooldown,
      });
    }

    scored.sort((a, b) => b.utility - a.utility || a.projected.tokens - b.projected.tokens || a.reflex.id.localeCompare(b.reflex.id));

    const sessionTokensBefore = session ? session.tokensUsed : 0;
    const sessionRemaining = Number.isFinite(effectiveSessionCap)
      ? Math.max(0, effectiveSessionCap - sessionTokensBefore)
      : Infinity;
    const effectiveRoundBudget = Math.min(budgetTokens, sessionRemaining);

    const selected = [];
    let usedTokens = 0;
    for (const item of scored) {
      if (selected.length >= effectiveMaxCards) {
        suppressed.push({ id: item.reflex.id, reason: 'round-card-budget-exhausted' });
        continue;
      }
      if (usedTokens + item.projected.tokens <= effectiveRoundBudget) {
        selected.push(item);
        usedTokens += item.projected.tokens;
      } else if (item.level === 'L3') {
        const smaller = projectReflex(item.reflex, 'L2', item.matchedError, { toolSurfaceOverlap: effectiveOverlap });
        if (smaller.text && mentionsAvailableTools(smaller.text, allowedSet, item.reflex.triggers.tools) && usedTokens + smaller.tokens <= effectiveRoundBudget) {
          selected.push({ ...item, projected: smaller, level: 'L2' });
          usedTokens += smaller.tokens;
        } else {
          suppressed.push({
            id: item.reflex.id,
            reason: sessionRemaining <= usedTokens + (smaller.tokens || item.projected.tokens) && Number.isFinite(effectiveSessionCap)
              ? 'session-token-budget-exhausted'
              : 'round-token-budget-exhausted',
          });
        }
      } else {
        suppressed.push({
          id: item.reflex.id,
          reason: sessionRemaining <= usedTokens + item.projected.tokens && Number.isFinite(effectiveSessionCap)
            ? 'session-token-budget-exhausted'
            : 'round-token-budget-exhausted',
        });
      }
    }

    if (session) {
      session.tokensUsed += usedTokens;
      for (const sel of selected) {
        const cd = Number(sel.reflex.cooldownRounds ?? 0);
        if (cd > 0) {
          const prevUntil = session.cooldowns.get(sel.reflex.id) ?? -Infinity;
          session.cooldowns.set(sel.reflex.id, Math.max(prevUntil, currentRound + cd));
        }
      }
    }

    const gauge = includeGauge
      ? renderPeerGauge(peerSnapshot ?? {}, { ctxRatio, round, maxRounds, bgJobs })
      : '';
    const reflexLines = selected.map((s) => s.projected.text);
    const tailText = [...reflexLines, ...(gauge ? [gauge] : [])].join('\n');
    const latencyMs = +(performance.now() - t0).toFixed(4);
    const sessionTokensUsed = session ? session.tokensUsed : usedTokens;

    return {
      modelFamily,
      modelTier,
      wireFormat,
      fogState: baseFog.fogState,
      brainFog: baseFog.phi,
      round: currentRound,
      toolSurfaceOverlap: effectiveOverlap,
      sessionTokensUsed,
      remainingCards: Math.max(0, effectiveMaxCards - selected.length),
      remainingTokens: Math.max(0, effectiveRoundBudget - usedTokens),
      sessionBudgetRemaining: Number.isFinite(effectiveSessionCap)
        ? Math.max(0, effectiveSessionCap - sessionTokensUsed)
        : null,
      selected,
      suppressed,
      reflexTokens: usedTokens,
      gauge,
      tailText,
      latencyMs,
    };
  }
}

function hashRecords(records) {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

function isCorticoRecord(rec) {
  return Boolean(rec && typeof rec === 'object' && rec.version === 2 && rec.item && typeof rec.item === 'object');
}

// An unsupported final frame cannot carry a transient hint. In particular,
// never synthesize a new user turn or append text to a system message.
function tailSlot(last) {
  if (isCorticoRecord(last)) {
    const item = last.item;
    if (item.type === 'function_call_output') return [item, 'output'];
    if (item.type === 'message' && item.role === 'user') return [item, 'content'];
  } else if (last?.role === 'user' || last?.role === 'tool') {
    if (typeof last.content === 'string') return [last, 'content'];
  }
  return [];
}

export function canAttachTail(records) {
  if (!Array.isArray(records)) return false;
  const [target, field] = tailSlot(records.at(-1));
  return Boolean(target && (typeof target[field] === 'string' || Array.isArray(target[field])));
}

function attachTailToLastFrame(outbound, tail) {
  if (!canAttachTail(outbound)) return outbound;
  const [target, field] = tailSlot(outbound.at(-1));
  if (Array.isArray(target[field])) target[field].push({ type: 'input_text', text: `\n\n${tail}` });
  else target[field] += target[field] ? `\n\n${tail}` : tail;
  return outbound;
}

/**
 * Pure outbound tail-injection overlay: attaches transient Reflex + Gauge block
 * onto a cloned outbound array without ever mutating `sessionRecords` or `system[0]`.
 * Supports both simple `{ role, content }` arrays and Cortico `ContextRecord[]`.
 */
export function assembleOutboundWithReflex(sessionRecords, routeResult) {
  if (!Array.isArray(sessionRecords) || !sessionRecords.length) {
    throw new TypeError('sessionRecords must be non-empty');
  }
  const outbound = structuredClone(sessionRecords);
  const tail = String(routeResult?.tailText || '').trim();
  if (!tail) return outbound;
  return attachTailToLastFrame(outbound, tail);
}

/**
 * Builds a transient `requestTail` overlay with explicit prefix-invariance verification hashes.
 */
export function buildRequestTailOverlay(sessionRecords, routeResult) {
  if (!Array.isArray(sessionRecords) || !sessionRecords.length) {
    throw new TypeError('sessionRecords must be non-empty');
  }
  const tailText = String(routeResult?.tailText || '').trim();
  const sessionHash = hashRecords(sessionRecords);
  const prefixBeforeLastHash = hashRecords(sessionRecords.slice(0, -1));
  if (!tailText || !canAttachTail(sessionRecords)) {
    return {
      outbound: structuredClone(sessionRecords),
      tailText: '',
      mutated: false,
      sessionHash,
      prefixBeforeLastHash,
      outboundPrefixBeforeLastHash: prefixBeforeLastHash,
    };
  }
  const outbound = assembleOutboundWithReflex(sessionRecords, routeResult);
  const outboundPrefixBeforeLastHash = outbound.length === sessionRecords.length
    ? hashRecords(outbound.slice(0, -1))
    : hashRecords(outbound.slice(0, sessionRecords.length));
  return {
    outbound,
    tailText,
    mutated: true,
    sessionHash,
    prefixBeforeLastHash,
    outboundPrefixBeforeLastHash,
  };
}
