// Unified cortico-self-evo Reflex store backed by built-in node:sqlite (WAL mode):
// - Merges caution / recipe / kit into a single Reflex schema
// - Same-source L3 / L2 / L1 / L0 thickness projection
// - Wilson bound + effective sample size (n_eff) ablation & upgrade lifecycle
// - Safety redline (pinned / noAblate / ablatable=false) permanent protection
// - Custom catalog extension & JSON snapshot import / export

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const REFLEX_STAGES = Object.freeze(['caution', 'recipe', 'kit']);
export const THICKNESS_LEVELS = Object.freeze(['L3', 'L2', 'L1', 'L0']);
export const DEFAULT_COOLDOWN_BY_STAGE = Object.freeze({ caution: 5, recipe: 4, kit: 3 });
const HALF_LIFE_MS = 14 * 86_400_000;

/**
 * Estimates token count using shared CJK/ASCII weighting (0.6 CJK, 0.3 other).
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  const input = String(text ?? '');
  if (!input) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3000 && code <= 0x30ff)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 0.6 + other * 0.3);
}

function withTokenCount(text) {
  if (text && typeof text === 'object' && typeof text.text === 'string') {
    const clean = text.text.trim();
    return { text: clean, tokens: estimateTokens(clean) };
  }
  const clean = String(text ?? '').trim();
  return { text: clean, tokens: estimateTokens(clean) };
}

/**
 * Returns true if a Reflex is a protected safety redline that must never be
 * shadow-ablated, downgraded, or auto-retired.
 *
 * @param {object} reflex
 * @returns {boolean}
 */
export function isProtectedRedline(reflex) {
  return Boolean(reflex?.pinned === true || reflex?.noAblate === true || reflex?.ablatable === false);
}

/**
 * Wilson score upper bound for binomial failure rate under sample size `trials`.
 */
export function wilsonUpper(violations, trials, z = 1.645) {
  if (!Number.isFinite(trials) || trials <= 0) return 1;
  const p = Math.max(0, Math.min(1, violations / trials));
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = p + z2 / (2 * trials);
  const radius = z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials);
  return Math.min(1, (center + radius) / denom);
}

/**
 * Wilson score lower bound for binomial success rate under sample size `trials`.
 */
export function wilsonLower(successes, trials, z = 1.645) {
  if (!Number.isFinite(trials) || trials <= 0) return 0;
  const p = Math.max(0, Math.min(1, successes / trials));
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = p + z2 / (2 * trials);
  const radius = z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials);
  return Math.max(0, (center - radius) / denom);
}

/**
 * Empirical Bayes failure rate posterior given prior p0(r) and bare/probe observations.
 */
export function empiricalFailPosterior(stats, baseFailPrior = 0.25, alpha0 = 5) {
  const nBare = (stats?.bareExposures ?? 0) + (stats?.probeExposures ?? 0);
  const vBare = (stats?.bareViolations ?? 0) + (stats?.probeViolations ?? 0);
  return (alpha0 * baseFailPrior + vBare) / (alpha0 + nBare);
}

/**
 * Normalizes a raw catalog definition or Reflex JSON object into canonical store format.
 */
export function normalizeReflex(def, fallbackSchemaHash = 'dev') {
  if (!def || typeof def !== 'object') throw new TypeError('Reflex entry must be an object');
  if (!def.id || typeof def.id !== 'string') throw new TypeError('Reflex entry missing string id');
  const stage = def.stage ?? 'caution';
  if (!REFLEX_STAGES.includes(stage)) throw new Error(`Invalid reflex stage for ${def.id}: ${stage}`);

  const pinned = Boolean(def.pinned);
  const noAblate = Boolean(def.noAblate || pinned || def.ablatable === false);
  const ablatable = !noAblate;

  const rawLevels = def.levels || {};
  const l3 = withTokenCount(rawLevels.L3 ?? def.L3 ?? '');
  const l2 = withTokenCount(rawLevels.L2 ?? def.L2 ?? '');
  const l0 = withTokenCount(rawLevels.L0 ?? def.L0 ?? '');
  const rawCooldown = def.cooldownRounds;
  const cooldownRounds = rawCooldown !== undefined && rawCooldown !== null && Number.isFinite(Number(rawCooldown))
    ? Math.max(0, Math.floor(Number(rawCooldown)))
    : (DEFAULT_COOLDOWN_BY_STAGE[stage] ?? 4);
  const overlapNote = typeof def.overlapNote === 'string' ? def.overlapNote.trim() : '';
  const preferLevel = !noAblate && THICKNESS_LEVELS.includes(def.preferLevel) ? def.preferLevel : null;
  const maxLevel = !noAblate && THICKNESS_LEVELS.includes(def.maxLevel) ? def.maxLevel : null;

  return {
    id: def.id,
    stage,
    worldId: def.worldId ?? 'general',
    schemaHash: def.schemaHash ?? fallbackSchemaHash,
    cooldownRounds,
    scope: {
      providers: Array.isArray(def.scope?.providers) ? [...def.scope.providers] : ['*'],
      wireFormats: Array.isArray(def.scope?.wireFormats) ? [...def.scope.wireFormats] : ['*'],
      injectTiers: Array.isArray(def.scope?.injectTiers) ? [...def.scope.injectTiers] : ['*'],
      excludeChannels: Array.isArray(def.scope?.excludeChannels) ? [...def.scope.excludeChannels] : ['casual-chat'],
      ...(Array.isArray(def.scope?.includeRoles) ? { includeRoles: [...def.scope.includeRoles] } : {}),
    },
    triggers: {
      tools: Array.isArray(def.triggers?.tools) ? [...def.triggers.tools] : [],
      errorCodes: Array.isArray(def.triggers?.errorCodes) ? [...def.triggers.errorCodes] : [],
      pathGlobs: Array.isArray(def.triggers?.pathGlobs) ? [...def.triggers.pathGlobs] : [],
      intentKeywords: Array.isArray(def.triggers?.intentKeywords) ? [...def.triggers.intentKeywords] : [],
      badSmells: Array.isArray(def.triggers?.badSmells) ? [...def.triggers.badSmells] : [],
      ...(def.triggers?.signalGate && typeof def.triggers.signalGate === 'object'
        ? { signalGate: structuredClone(def.triggers.signalGate) }
        : {}),
    },
    antiTriggers: Array.isArray(def.antiTriggers) ? [...def.antiTriggers] : [],
    levels: {
      L3: l3,
      L2: l2,
      L1: { text: '', tokens: 0 },
      L0: l0,
    },
    overlapNote,
    errorRx: def.errorRx && typeof def.errorRx === 'object' ? { ...def.errorRx } : {},
    kit: def.kit ? structuredClone(def.kit) : null,
    avgWasteTokens: Number(def.avgWasteTokens ?? 600),
    baseFailPrior: Number(def.baseFailPrior ?? 0.25),
    ...(preferLevel ? { preferLevel } : {}),
    ...(maxLevel ? { maxLevel } : {}),
    ablatable,
    pinned,
    noAblate,
    status: def.status ?? 'active',
  };
}

/**
 * Loads and normalizes a JSON catalog file (`{ reflexes: [...] }` or `[...]`).
 */
export function loadCatalogFile(filePath, schemaHash = 'dev') {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  const items = Array.isArray(parsed) ? parsed : parsed?.reflexes;
  if (!Array.isArray(items)) {
    throw new Error(`Invalid catalog JSON in ${filePath}: expected array or { reflexes: [] }`);
  }
  return items.map((item) => normalizeReflex(item, schemaHash));
}

/**
 * Merges multiple catalog lists cleanly by `id` (later entries override earlier ones).
 */
export function mergeCatalogs(catalogLists, schemaHash = 'dev') {
  const byId = new Map();
  for (const list of catalogLists || []) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const norm = normalizeReflex(raw, schemaHash);
      byId.set(norm.id, norm);
    }
  }
  return [...byId.values()];
}

/**
 * Loads and merges one or more catalog files in order (base catalog + optional extension overlays).
 */
export function loadCatalogFiles(filePaths, schemaHash = 'dev') {
  const paths = (Array.isArray(filePaths) ? filePaths : [filePaths]).filter(Boolean);
  const lists = paths.map((fp) => loadCatalogFile(fp, schemaHash));
  return mergeCatalogs(lists, schemaHash);
}

/**
 * Projects one unified Reflex into L3 / L2 / L1 / L0 without duplicating source data.
 */
export function projectReflex(reflex, level, matchedError = null, context = null) {
  if (!reflex) return { id: null, stage: null, level: 'L1', text: '', tokens: 0, matchedError: null };

  if (level === 'L1') {
    const message = matchedError && Object.hasOwn(reflex.errorRx ?? {}, matchedError)
      ? reflex.errorRx[matchedError] : null;
    if (typeof message === 'string' && message.trim()) {
      const text = `[Reflex:${reflex.id}/L1 ${matchedError}] ${message.trim()}`;
      return { id: reflex.id, stage: reflex.stage, level: 'L1', text, tokens: estimateTokens(text), matchedError };
    }
    return { id: reflex.id, stage: reflex.stage, level: 'L1', text: '', tokens: 0, matchedError: null };
  }

  if (level === 'L0') {
    if (reflex.stage === 'kit' && reflex.levels?.L0?.text) {
      const text = `[Kit:${reflex.kit?.verb || reflex.id}] ${reflex.levels.L0.text}`;
      return { id: reflex.id, stage: reflex.stage, level: 'L0', text, tokens: estimateTokens(text), matchedError };
    }
    return { id: reflex.id, stage: reflex.stage, level: 'L0', text: '', tokens: 0, matchedError: null };
  }

  const chosen = level === 'L3'
    ? (reflex.levels?.L3?.text || reflex.levels?.L2?.text)
    : (reflex.levels?.L2?.text || reflex.levels?.L3?.text);
  if (!chosen?.trim()) {
    return { id: reflex.id, stage: reflex.stage, level, text: '', tokens: 0, matchedError };
  }
  const overlapSuffix = context?.toolSurfaceOverlap && reflex.overlapNote
    ? ` ${reflex.overlapNote}`
    : '';
  const header = `[Reflex:${reflex.id}/${level}] `;
  const rxSuffix = matchedError && reflex.errorRx?.[matchedError]
    ? ` | Rx(${matchedError}): ${reflex.errorRx[matchedError]}`
    : '';
  const text = `${header}${chosen}${overlapSuffix}${rxSuffix}`;
  return { id: reflex.id, stage: reflex.stage, level, text, tokens: estimateTokens(text), matchedError };
}

export class ReflexStore {
  constructor(dbOrPath = ':memory:') {
    this.ownsDb = typeof dbOrPath === 'string';
    if (this.ownsDb && dbOrPath !== ':memory:' && !dbOrPath.startsWith('file:')) {
      mkdirSync(dirname(dbOrPath), { recursive: true });
    }
    this.db = this.ownsDb ? new DatabaseSync(dbOrPath) : dbOrPath;
    if (this.ownsDb && dbOrPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
    }
    this.catalogRevision = 0;
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reflex_items (
        id TEXT PRIMARY KEY,
        stage TEXT NOT NULL CHECK(stage IN ('caution', 'recipe', 'kit')),
        world_id TEXT NOT NULL,
        schema_hash TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        triggers_json TEXT NOT NULL,
        anti_triggers_json TEXT NOT NULL,
        levels_json TEXT NOT NULL,
        error_rx_json TEXT NOT NULL,
        kit_json TEXT,
        avg_waste_tokens REAL NOT NULL DEFAULT 600,
        base_fail_prior REAL NOT NULL DEFAULT 0.25,
        cooldown_rounds INTEGER NOT NULL DEFAULT 0,
        overlap_note TEXT NOT NULL DEFAULT '',
        prefer_level TEXT,
        max_level TEXT,
        ablatable INTEGER NOT NULL DEFAULT 1,
        pinned INTEGER NOT NULL DEFAULT 0,
        no_ablate INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'compiled', 'retired')),
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_mastery_stats (
        model_family TEXT NOT NULL,
        reflex_id TEXT NOT NULL,
        active_level TEXT NOT NULL CHECK(active_level IN ('L3', 'L2', 'L1', 'L0')),
        exposures INTEGER NOT NULL DEFAULT 0,
        injected_turns INTEGER NOT NULL DEFAULT 0,
        bare_exposures INTEGER NOT NULL DEFAULT 0,
        bare_violations INTEGER NOT NULL DEFAULT 0,
        probe_exposures INTEGER NOT NULL DEFAULT 0,
        probe_violations INTEGER NOT NULL DEFAULT 0,
        injected_violations INTEGER NOT NULL DEFAULT 0,
        rescues INTEGER NOT NULL DEFAULT 0,
        consecutive_clean INTEGER NOT NULL DEFAULT 0,
        effective_samples REAL NOT NULL DEFAULT 0,
        tokens_spent INTEGER NOT NULL DEFAULT 0,
        tokens_saved_est INTEGER NOT NULL DEFAULT 0,
        shadow_triggers INTEGER NOT NULL DEFAULT 0,
        shadow_gated INTEGER NOT NULL DEFAULT 0,
        shadow_est_tokens INTEGER NOT NULL DEFAULT 0,
        shadow_salvageable INTEGER NOT NULL DEFAULT 0,
        last_triggered_at_ms INTEGER,
        recommendation TEXT NOT NULL DEFAULT 'keep',
        reason TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (model_family, reflex_id)
      );

      CREATE TABLE IF NOT EXISTS reflex_task_samples (
        sample_key TEXT PRIMARY KEY
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS reflex_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        turn_id TEXT,
        mode TEXT NOT NULL DEFAULT 'active',
        model_family TEXT NOT NULL,
        reflex_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        injected_level TEXT NOT NULL,
        was_probe INTEGER NOT NULL DEFAULT 0,
        brain_fog REAL NOT NULL,
        trigger_score REAL NOT NULL,
        utility REAL NOT NULL,
        tokens_injected INTEGER NOT NULL DEFAULT 0,
        matched_error TEXT,
        rescued INTEGER NOT NULL DEFAULT 0,
        violation INTEGER NOT NULL DEFAULT 0,
        tokens_saved_est INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_reflex_events_model_reflex ON reflex_events(model_family, reflex_id, ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_reflex_events_mode_ts ON reflex_events(mode, ts_ms DESC);
    `);

    this._ensureColumns();
  }

  _ensureColumns() {
    const ensure = (table, col, ddl) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    };
    ensure('reflex_items', 'pinned', 'pinned INTEGER NOT NULL DEFAULT 0');
    ensure('reflex_items', 'no_ablate', 'no_ablate INTEGER NOT NULL DEFAULT 0');
    ensure('reflex_items', 'cooldown_rounds', 'cooldown_rounds INTEGER NOT NULL DEFAULT 0');
    ensure('reflex_items', 'overlap_note', "overlap_note TEXT NOT NULL DEFAULT ''");
    ensure('reflex_items', 'prefer_level', 'prefer_level TEXT');
    ensure('reflex_items', 'max_level', 'max_level TEXT');
    ensure('model_mastery_stats', 'effective_samples', 'effective_samples REAL NOT NULL DEFAULT 0');
    ensure('model_mastery_stats', 'shadow_triggers', 'shadow_triggers INTEGER NOT NULL DEFAULT 0');
    ensure('model_mastery_stats', 'shadow_gated', 'shadow_gated INTEGER NOT NULL DEFAULT 0');
    ensure('model_mastery_stats', 'shadow_est_tokens', 'shadow_est_tokens INTEGER NOT NULL DEFAULT 0');
    ensure('model_mastery_stats', 'shadow_salvageable', 'shadow_salvageable INTEGER NOT NULL DEFAULT 0');
    ensure('reflex_events', 'mode', "mode TEXT NOT NULL DEFAULT 'active'");
  }

  upsertReflex(raw, nowMs = Date.now()) {
    const r = normalizeReflex(raw);
    this.catalogRevision++;
    this.db.prepare(`
      INSERT OR REPLACE INTO reflex_items (
        id, stage, world_id, schema_hash, scope_json, triggers_json, anti_triggers_json,
        levels_json, error_rx_json, kit_json, avg_waste_tokens, base_fail_prior,
        cooldown_rounds, overlap_note, prefer_level, max_level, ablatable, pinned, no_ablate, status, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      r.id,
      r.stage,
      r.worldId,
      r.schemaHash ?? 'dev',
      JSON.stringify(r.scope ?? {}),
      JSON.stringify(r.triggers ?? {}),
      JSON.stringify(r.antiTriggers ?? []),
      JSON.stringify(r.levels),
      JSON.stringify(r.errorRx ?? {}),
      r.kit ? JSON.stringify(r.kit) : null,
      Number(r.avgWasteTokens ?? 600),
      Number(r.baseFailPrior ?? 0.25),
      Number(r.cooldownRounds ?? 0),
      String(r.overlapNote ?? ''),
      r.preferLevel ?? null,
      r.maxLevel ?? null,
      r.ablatable ? 1 : 0,
      r.pinned ? 1 : 0,
      r.noAblate ? 1 : 0,
      r.status ?? 'active',
      Number(nowMs),
    );
  }

  seedCatalog(items, nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of items) this.upsertReflex(r, nowMs);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    return items.length;
  }

  /**
   * Custom catalog extension interface: layers a JSON file path, parsed catalog object,
   * or array of Reflex definitions onto the store (overriding matching IDs cleanly).
   */
  extendCatalog(catalogOrItems, { replace = false, schemaHash = 'custom', nowMs = Date.now() } = {}) {
    if (typeof catalogOrItems === 'string') {
      const trimmed = catalogOrItems.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return this.importCatalogJson(trimmed, { replace, schemaHash, nowMs });
      }
      const loaded = loadCatalogFile(catalogOrItems, schemaHash);
      return this.importCatalogJson({ reflexes: loaded }, { replace, schemaHash, nowMs });
    }
    return this.importCatalogJson(catalogOrItems, { replace, schemaHash, nowMs });
  }

  exportCatalogJson({ status = null } = {}) {
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      reflexes: this.listReflexes({ status }),
    };
  }

  importCatalogJson(input, { replace = false, schemaHash = 'dev', nowMs = Date.now() } = {}) {
    const parsed = typeof input === 'string' ? JSON.parse(input) : input;
    const rawItems = Array.isArray(parsed) ? parsed : parsed?.reflexes;
    if (!Array.isArray(rawItems)) {
      throw new TypeError('importCatalogJson expects an array or { reflexes: [...] }');
    }
    const items = rawItems.map((it) => normalizeReflex(it, schemaHash));
    const importedIds = new Set(items.map((it) => it.id));
    this.catalogRevision++;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of items) this.upsertReflex(r, nowMs);
      if (replace) {
        const existing = this.db.prepare('SELECT id FROM reflex_items').all();
        const retireStmt = this.db.prepare("UPDATE reflex_items SET status = 'retired', updated_at_ms = ? WHERE id = ?");
        for (const row of existing) {
          if (!importedIds.has(row.id)) retireStmt.run(nowMs, row.id);
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    return items.length;
  }

  exportSnapshot() {
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      reflexes: this.listReflexes({ status: null }),
      masteryStats: this.listMastery(),
      sampleKeys: this.db.prepare('SELECT sample_key FROM reflex_task_samples ORDER BY sample_key').all()
        .map(row => row.sample_key),
    };
  }

  importSnapshot(snapshot, { replace = false, nowMs = Date.now() } = {}) {
    this.catalogRevision++;
    if (!snapshot || typeof snapshot !== 'object') {
      throw new TypeError('Snapshot must be an object');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (replace) {
        this.db.exec('DELETE FROM model_mastery_stats; DELETE FROM reflex_items; DELETE FROM reflex_task_samples;');
      }
      if (Array.isArray(snapshot.reflexes)) {
        for (const r of snapshot.reflexes) this.upsertReflex(r, r.updatedAtMs ?? nowMs);
      }
      if (Array.isArray(snapshot.sampleKeys)) {
        const remember = this.db.prepare('INSERT OR IGNORE INTO reflex_task_samples VALUES (?)');
        for (const key of snapshot.sampleKeys) {
          if (typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) remember.run(key);
        }
      }
      if (Array.isArray(snapshot.masteryStats)) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO model_mastery_stats (
            model_family, reflex_id, active_level, exposures, injected_turns,
            bare_exposures, bare_violations, probe_exposures, probe_violations,
            injected_violations, rescues, consecutive_clean, effective_samples,
            tokens_spent, tokens_saved_est, shadow_triggers, shadow_gated,
            shadow_est_tokens, shadow_salvageable, last_triggered_at_ms,
            recommendation, reason, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const m of snapshot.masteryStats) {
          stmt.run(
            m.modelFamily,
            m.reflexId,
            m.activeLevel ?? 'L3',
            m.exposures ?? 0,
            m.injectedTurns ?? 0,
            m.bareExposures ?? 0,
            m.bareViolations ?? 0,
            m.probeExposures ?? 0,
            m.probeViolations ?? 0,
            m.injectedViolations ?? 0,
            m.rescues ?? 0,
            m.consecutiveClean ?? 0,
            m.effectiveSamples ?? 0,
            m.tokensSpent ?? 0,
            m.tokensSavedEst ?? 0,
            m.shadowTriggers ?? 0,
            m.shadowGated ?? 0,
            m.shadowEstTokens ?? 0,
            m.shadowSalvageable ?? 0,
            m.lastTriggeredAtMs ?? null,
            m.recommendation ?? 'keep',
            m.reason ?? '',
            m.updatedAtMs ?? nowMs,
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  _rowToReflex(row) {
    const pinned = row.pinned === 1;
    const noAblate = row.no_ablate === 1 || pinned || row.ablatable === 0;
    return {
      id: row.id,
      stage: row.stage,
      worldId: row.world_id,
      schemaHash: row.schema_hash,
      cooldownRounds: Number(row.cooldown_rounds ?? DEFAULT_COOLDOWN_BY_STAGE[row.stage] ?? 4),
      scope: JSON.parse(row.scope_json),
      triggers: JSON.parse(row.triggers_json),
      antiTriggers: JSON.parse(row.anti_triggers_json),
      levels: JSON.parse(row.levels_json),
      overlapNote: row.overlap_note || '',
      errorRx: JSON.parse(row.error_rx_json),
      kit: row.kit_json ? JSON.parse(row.kit_json) : null,
      avgWasteTokens: row.avg_waste_tokens,
      baseFailPrior: row.base_fail_prior,
      ...(row.prefer_level && !noAblate ? { preferLevel: row.prefer_level } : {}),
      ...(row.max_level && !noAblate ? { maxLevel: row.max_level } : {}),
      ablatable: !noAblate,
      pinned,
      noAblate,
      status: row.status,
      updatedAtMs: row.updated_at_ms,
    };
  }

  getReflex(id) {
    const row = this.db.prepare('SELECT * FROM reflex_items WHERE id = ?').get(id);
    return row ? this._rowToReflex(row) : null;
  }

  listReflexes({ status = 'active' } = {}) {
    const rows = status
      ? this.db.prepare('SELECT * FROM reflex_items WHERE status = ? ORDER BY id ASC').all(status)
      : this.db.prepare('SELECT * FROM reflex_items ORDER BY id ASC').all();
    return rows.map((r) => this._rowToReflex(r));
  }

  _rowToMastery(row) {
    return {
      modelFamily: row.model_family,
      reflexId: row.reflex_id,
      activeLevel: row.active_level,
      exposures: row.exposures,
      injectedTurns: row.injected_turns,
      bareExposures: row.bare_exposures,
      bareViolations: row.bare_violations,
      probeExposures: row.probe_exposures,
      probeViolations: row.probe_violations,
      injectedViolations: row.injected_violations,
      rescues: row.rescues,
      consecutiveClean: row.consecutive_clean,
      effectiveSamples: +(row.effective_samples ?? 0).toFixed(4),
      tokensSpent: row.tokens_spent,
      tokensSavedEst: row.tokens_saved_est,
      shadowTriggers: row.shadow_triggers ?? 0,
      shadowGated: row.shadow_gated ?? 0,
      shadowEstTokens: row.shadow_est_tokens ?? 0,
      shadowSalvageable: row.shadow_salvageable ?? 0,
      lastTriggeredAtMs: row.last_triggered_at_ms,
      recommendation: row.recommendation,
      reason: row.reason,
      updatedAtMs: row.updated_at_ms,
    };
  }

  getMastery(modelFamily, reflexId, defaultLevel = 'L3') {
    const row = this.db.prepare('SELECT * FROM model_mastery_stats WHERE model_family = ? AND reflex_id = ?').get(modelFamily, reflexId);
    return row ? this._rowToMastery(row) : this.emptyMastery(modelFamily, reflexId, defaultLevel);
  }

  // The router has already indexed persisted rows. Unknown model/rule pairs
  // need no additional synchronous SQLite lookup during a request.
  emptyMastery(modelFamily, reflexId, defaultLevel = 'L3') {
    return {
      modelFamily,
      reflexId,
      activeLevel: defaultLevel,
      exposures: 0,
      injectedTurns: 0,
      bareExposures: 0,
      bareViolations: 0,
      probeExposures: 0,
      probeViolations: 0,
      injectedViolations: 0,
      rescues: 0,
      consecutiveClean: 0,
      effectiveSamples: 0,
      tokensSpent: 0,
      tokensSavedEst: 0,
      shadowTriggers: 0,
      shadowGated: 0,
      shadowEstTokens: 0,
      shadowSalvageable: 0,
      lastTriggeredAtMs: null,
      recommendation: 'keep',
      reason: '',
      updatedAtMs: 0,
    };
  }

  listMastery(modelFamily = null) {
    const rows = modelFamily
      ? this.db.prepare('SELECT * FROM model_mastery_stats WHERE model_family = ? ORDER BY exposures DESC, shadow_triggers DESC, reflex_id ASC').all(modelFamily)
      : this.db.prepare('SELECT * FROM model_mastery_stats ORDER BY model_family ASC, exposures DESC, shadow_triggers DESC, reflex_id ASC').all();
    return rows.map((row) => this._rowToMastery(row));
  }

  _writeMasteryRow(next) {
    this.db.prepare(`
      INSERT OR REPLACE INTO model_mastery_stats (
        model_family, reflex_id, active_level, exposures, injected_turns,
        bare_exposures, bare_violations, probe_exposures, probe_violations,
        injected_violations, rescues, consecutive_clean, effective_samples,
        tokens_spent, tokens_saved_est, shadow_triggers, shadow_gated,
        shadow_est_tokens, shadow_salvageable, last_triggered_at_ms,
        recommendation, reason, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      next.modelFamily, next.reflexId, next.activeLevel, next.exposures, next.injectedTurns,
      next.bareExposures, next.bareViolations, next.probeExposures, next.probeViolations,
      next.injectedViolations, next.rescues, next.consecutiveClean, next.effectiveSamples,
      next.tokensSpent, next.tokensSavedEst, next.shadowTriggers, next.shadowGated,
      next.shadowEstTokens, next.shadowSalvageable, next.lastTriggeredAtMs,
      next.recommendation, next.reason, next.updatedAtMs,
    );
  }

  /**
   * Records a shadow-mode observation without polluting active mastery ablation counters.
   */
  recordShadowObservation({
    modelFamily,
    reflexId,
    channel = 'direct',
    projectedLevel = 'L2',
    gated = false,
    salvageable = false,
    brainFog = 1,
    triggerScore = 0,
    utility = 0,
    estTokens = 0,
    matchedError = null,
    turnId = null,
    nowMs = Date.now(),
    defaultLevel = 'L3',
  }) {
    const reflex = this.getReflex(reflexId);
    if (!reflex) throw new Error(`Unknown reflexId: ${reflexId}`);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.getMastery(modelFamily, reflexId, defaultLevel);
      const next = { ...cur };
      if (gated) {
        next.shadowGated += 1;
      } else {
        next.shadowTriggers += 1;
        next.shadowEstTokens += Math.max(0, Math.round(estTokens));
      }
      // A forecast changes no active evidence, decay clock or savings.
      if (salvageable && !gated) next.shadowSalvageable += 1;

      this._writeMasteryRow(next);
      this.db.prepare(`
        INSERT INTO reflex_events (
          ts_ms, turn_id, mode, model_family, reflex_id, channel, injected_level, was_probe,
          brain_fog, trigger_score, utility, tokens_injected, matched_error, rescued, violation, tokens_saved_est
        ) VALUES (?, ?, 'shadow', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        nowMs, turnId, modelFamily, reflexId, channel, projectedLevel,
        brainFog, triggerScore, utility, 0, matchedError, 0, 0,
      );
      this.db.exec('COMMIT');
      return next;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  // Mounts accrue cost even when no relevant evidence follows. They are
  // deliberately excluded from the mastery sample and violation denominators.
  recordAttachment(data) {
    if (!(data.tokensInjected > 0)) throw new TypeError('Expected a non-empty attachment');
    return this.recordOutcome({ ...data, attachmentOnly: true, violation: false, rescued: false });
  }

  /**
   * Records a turn routing + verified execution outcome into model_mastery_stats and reflex_events,
   * then recalculates reverse-distillation / upgrade recommendations.
   */
  recordOutcome(data) {
    if (!data.attachmentOnly && data.taskId === null) {
      const row = data.tokensInjected > 0 && !data.alreadyAttached
        ? this.recordAttachment(data)
        : this.getMastery(data.modelFamily, data.reflexId, data.defaultLevel);
      return { ...row, unassigned: true };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!data.attachmentOnly && data.taskId != null) {
        // Assignment revisions, worker identity and repeated attempts are not
        // new tasks. Only the first conclusive outcome per model/rule counts.
        const key = createHash('sha256').update(JSON.stringify(
          [data.modelFamily, data.reflexId, String(data.taskId)],
        )).digest('hex');
        const result = this.db.prepare('INSERT OR IGNORE INTO reflex_task_samples VALUES (?)').run(key);
        if (!result.changes) {
          this.db.exec('COMMIT');
          return { ...this.getMastery(data.modelFamily, data.reflexId), duplicate: true };
        }
      }
      const result = this._applyOutcome(data);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  _applyOutcome({
    modelFamily,
    reflexId,
    channel = 'direct',
    injectedLevel = 'L1',
    wasProbe = false,
    brainFog = 1,
    triggerScore = 0,
    utility = 0,
    tokensInjected = 0,
    matchedError = null,
    violation = false,
    rescued = false,
    attachmentOnly = false,
    alreadyAttached = false,
    tokensSavedEst = 0,
    turnId = null,
    nowMs = Date.now(),
    defaultLevel = 'L3',
  }) {
    const reflex = this.getReflex(reflexId);
    if (!reflex) throw new Error(`Unknown reflexId: ${reflexId}`);

    const cur = this.getMastery(modelFamily, reflexId, defaultLevel);
    const next = { ...cur };
    const dtMs = cur.updatedAtMs > 0 ? Math.max(0, nowMs - cur.updatedAtMs) : 0;
    const decay = dtMs > 0 ? Math.exp((-dtMs * Math.LN2) / HALF_LIFE_MS) : 1;

    const saved = rescued && !violation && Number.isFinite(tokensSavedEst) ? Math.max(0, Math.round(tokensSavedEst)) : 0;
    if (tokensInjected > 0 && !alreadyAttached) {
      next.injectedTurns += 1;
      next.tokensSpent += tokensInjected;
    }
    if (!attachmentOnly) {
      next.exposures += 1;
      next.effectiveSamples = +(cur.effectiveSamples * decay + 1).toFixed(4);
      if (wasProbe) {
        next.probeExposures += 1;
        if (violation) next.probeViolations += 1;
      } else if (tokensInjected === 0) {
        next.bareExposures += 1;
        if (violation) next.bareViolations += 1;
      } else if (violation) {
        next.injectedViolations += 1;
      }

      if (rescued && !violation) {
        next.rescues += 1;
        next.tokensSavedEst += saved;
      }

      next.consecutiveClean = violation ? 0 : (next.consecutiveClean + 1);
      next.lastTriggeredAtMs = nowMs;

      const evalRes = this._evaluateStats(reflex, next, nowMs);
      next.activeLevel = evalRes.activeLevel;
      next.recommendation = evalRes.recommendation;
      next.reason = evalRes.reason;
      next.updatedAtMs = nowMs;
    }

    this._writeMasteryRow(next);
    this.db.prepare(`
      INSERT INTO reflex_events (
        ts_ms, turn_id, mode, model_family, reflex_id, channel, injected_level, was_probe,
        brain_fog, trigger_score, utility, tokens_injected, matched_error, rescued, violation, tokens_saved_est
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nowMs, turnId, attachmentOnly ? 'attachment' : 'active', modelFamily, reflexId, channel, injectedLevel, wasProbe ? 1 : 0,
      brainFog, triggerScore, utility, alreadyAttached ? 0 : tokensInjected, matchedError,
      rescued && !violation ? 1 : 0, violation ? 1 : 0, saved,
    );
    return next;
  }

  _evaluateStats(reflex, stats, nowMs) {
    let activeLevel = stats.activeLevel;
    let recommendation = 'keep';
    let reason = '正常观测窗口内';
    const protectedRedline = isProtectedRedline(reflex);

    if (stats.probeViolations > 0 && activeLevel !== 'L3') {
      activeLevel = 'L3';
      recommendation = 'escalate -> L3';
      reason = `消融探针发生 ${stats.probeViolations} 次违约，恢复 L3 强护栏`;
      return { activeLevel, recommendation, reason };
    }

    if (protectedRedline) {
      if (activeLevel !== 'L3' && stats.bareViolations > 0) {
        activeLevel = 'L3';
        recommendation = 'escalate -> L3';
        reason = '安全红线(pinned/noAblate)发生违约，恢复 L3 并永不消融';
      } else {
        recommendation = 'keep';
        reason = '安全红线(pinned/noAblate)，永不消融或自动退役';
      }
      return { activeLevel, recommendation, reason };
    }

    const probeSuccesses = Math.max(0, stats.probeExposures - stats.probeViolations);
    if (
      stats.probeExposures >= 20
      && wilsonUpper(stats.probeViolations, stats.probeExposures) < 0.12
      && wilsonLower(probeSuccesses, stats.probeExposures) > 0.88
    ) {
      if (activeLevel === 'L3') {
        activeLevel = 'L2';
        stats.bareExposures += stats.probeExposures;
        stats.bareViolations += stats.probeViolations;
        stats.probeExposures = 0;
        stats.probeViolations = 0;
        recommendation = 'downgrade -> L2';
        reason = '20/20 消融探针零违约（Wilson 下界 >88% / 上界 <12%），自动由 L3 变薄至 L2';
        return { activeLevel, recommendation, reason };
      }
      if (activeLevel === 'L2') {
        activeLevel = 'L1';
        stats.bareExposures += stats.probeExposures;
        stats.bareViolations += stats.probeViolations;
        stats.probeExposures = 0;
        stats.probeViolations = 0;
        recommendation = 'downgrade -> L1';
        reason = '20/20 消融探针零违约（Wilson 下界 >88% / 上界 <12%），自动脱拐至 L1 仅错兜底';
        return { activeLevel, recommendation, reason };
      }
    }

    const pFail = empiricalFailPosterior(stats, reflex.baseFailPrior);
    if (activeLevel === 'L1' && stats.bareExposures >= 3 && pFail >= 0.35) {
      activeLevel = 'L3';
      recommendation = 'escalate -> L3';
      reason = `裸跑后验失误率 ${(pFail * 100).toFixed(1)}% >= 35%，自动升档至 L3`;
      return { activeLevel, recommendation, reason };
    }

    if (reflex.stage === 'recipe' && stats.exposures >= 15 && stats.rescues >= 5) {
      recommendation = 'compile_to_kit';
      reason = `高频激活(${stats.exposures}次)且同目标重试成功 ${stats.rescues} 次，建议固化为确定性 kit 算子`;
      return { activeLevel, recommendation, reason };
    }

    const ageDays = (nowMs - (reflex.updatedAtMs || nowMs)) / 86_400_000;
    if (
      (stats.exposures === 0 && ageDays >= 30)
      || (stats.injectedTurns >= 30 && stats.effectiveSamples >= 25 && stats.rescues === 0 && stats.injectedViolations === 0 && pFail < 0.08)
    ) {
      recommendation = 'retire';
      reason = stats.exposures === 0 ? '30 天零触发，建议休眠归档' : '注入 >=30 轮无挽救且裸错率低，建议退役';
      return { activeLevel, recommendation, reason };
    }

    return { activeLevel, recommendation, reason };
  }

  /**
   * Promotes a recipe Reflex into a deterministic `kit` stage (0-prose L0 verb).
   */
  consolidateToKit(reflexId, kitSpec, nowMs = Date.now()) {
    const r = this.getReflex(reflexId);
    if (!r) throw new Error(`Unknown reflexId: ${reflexId}`);
    if (isProtectedRedline(r)) throw new Error('Pinned items cannot be converted to an operator');
    const updated = {
      ...r,
      stage: 'kit',
      kit: kitSpec,
      levels: {
        ...r.levels,
        L0: withTokenCount(kitSpec.description ?? `${kitSpec.cli} ${(kitSpec.flags || []).join(' ')}`),
      },
    };
    this.upsertReflex(updated, nowMs);
    this.db.prepare(`UPDATE model_mastery_stats SET active_level = 'L0', recommendation = 'keep', reason = '已固化为 kit 算子' WHERE reflex_id = ?`).run(reflexId);
    return this.getReflex(reflexId);
  }

  listEvents({ modelFamily = null, reflexId = null, mode = null, limit = 100 } = {}) {
    return this.db.prepare(`
      SELECT * FROM reflex_events
      WHERE (? IS NULL OR model_family = ?)
        AND (? IS NULL OR reflex_id = ?)
        AND (? IS NULL OR mode = ?)
      ORDER BY event_id DESC
      LIMIT ?
    `).all(modelFamily, modelFamily, reflexId, reflexId, mode, mode, limit);
  }

  close() {
    if (this.ownsDb) this.db.close();
  }
}
