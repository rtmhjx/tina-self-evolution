import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export const PROMPT_CONTENT_LIMIT = 24000;
const SAFE_PRESET_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_WORLD_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_SNAPSHOT_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const ALLOWED_OVERRIDE_MODES = new Set(['replace', 'section_replace', 'section_remove']);

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeText(value, maxLen) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen && !/[\x00-\x1f\x7f]/.test(value);
}

function assertNoForbiddenKeys(obj, label) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`FORBIDDEN_KEY_IN_${label}: ${key}`);
    }
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces or removes a level-2 markdown section (`## <heading>`) while keeping
 * the rest of the document intact.
 */
export function applySectionOverride(baseContent, sectionHeading, newSectionBody, mode = 'section_replace') {
  const source = String(baseContent ?? '');
  const lines = source.split('\n');
  const headingPattern = new RegExp(`^##\\s+${escapeRegExp(sectionHeading)}\\s*$`);
  const boundaryPattern = /^#{1,2}\s+/;

  const startIdx = lines.findIndex((line) => headingPattern.test(line));
  if (mode === 'section_remove') {
    if (startIdx === -1) return source;
    let endIdx = lines.length;
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      if (boundaryPattern.test(lines[i])) {
        endIdx = i;
        break;
      }
    }
    const kept = [...lines.slice(0, startIdx), ...lines.slice(endIdx)];
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + (source.endsWith('\n') ? '\n' : '');
  }

  const normalizedBody = String(newSectionBody ?? '').replace(/\r\n/g, '\n').trim();
  if (startIdx === -1) {
    const trimmedBase = source.replace(/\s+$/, '');
    const separator = trimmedBase.length > 0 ? '\n\n' : '';
    return `${trimmedBase}${separator}## ${sectionHeading}\n\n${normalizedBody}\n`;
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (boundaryPattern.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  const before = lines.slice(0, startIdx + 1);
  const after = lines.slice(endIdx);
  const replacement = ['', normalizedBody, ...(after.length > 0 ? [''] : [])];
  const merged = [...before, ...replacement, ...after].join('\n');
  return merged.endsWith('\n') ? merged : `${merged}\n`;
}

function resolveOverrideContent(currentContent, override) {
  if (override.mode === 'replace') {
    return override.content;
  }
  return applySectionOverride(currentContent, override.section, override.content ?? '', override.mode);
}

function countLineDelta(beforeText, afterText) {
  const beforeLines = beforeText === '' ? [] : String(beforeText).split('\n');
  const afterLines = afterText === '' ? [] : String(afterText).split('\n');
  const beforeCounts = new Map();
  for (const line of beforeLines) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of afterLines) {
    const c = beforeCounts.get(line) ?? 0;
    if (c > 0) {
      common += 1;
      beforeCounts.set(line, c - 1);
    }
  }
  return {
    addedLines: afterLines.length - common,
    removedLines: beforeLines.length - common,
  };
}

export function validatePresetsDocument(doc) {
  if (!isPlainObject(doc) || !Array.isArray(doc.presets) || doc.presets.length === 0) {
    throw new Error('INVALID_PRESETS_DOCUMENT');
  }
  const seenIds = new Set();
  const normalized = [];

  for (const raw of doc.presets) {
    if (!isPlainObject(raw)) throw new Error('INVALID_PRESET_ENTRY');
    assertNoForbiddenKeys(raw, 'PRESET');
    if (typeof raw.id !== 'string' || !SAFE_PRESET_ID.test(raw.id)) {
      throw new Error(`INVALID_PRESET_ID: ${String(raw.id)}`);
    }
    if (seenIds.has(raw.id)) {
      throw new Error(`DUPLICATE_PRESET_ID: ${raw.id}`);
    }
    seenIds.add(raw.id);
    if (!isSafeText(raw.label, 128)) throw new Error(`INVALID_PRESET_LABEL: ${raw.id}`);
    if (typeof raw.description !== 'string' || raw.description.length > 1000) {
      throw new Error(`INVALID_PRESET_DESCRIPTION: ${raw.id}`);
    }

    const promptOverrides = [];
    if (!Array.isArray(raw.promptOverrides)) {
      throw new Error(`INVALID_PROMPT_OVERRIDES: ${raw.id}`);
    }
    const seenPromptKeys = new Set();
    for (const ov of raw.promptOverrides) {
      if (!isPlainObject(ov)) throw new Error(`INVALID_PROMPT_OVERRIDE_ENTRY: ${raw.id}`);
      assertNoForbiddenKeys(ov, 'PROMPT_OVERRIDE');
      if (!isSafeText(ov.key, 256)) throw new Error(`INVALID_PROMPT_KEY: ${raw.id}`);
      const mode = ov.mode ?? 'replace';
      if (!ALLOWED_OVERRIDE_MODES.has(mode)) throw new Error(`INVALID_OVERRIDE_MODE: ${mode}`);
      if (mode !== 'replace' && !isSafeText(ov.section, 128)) {
        throw new Error(`INVALID_OVERRIDE_SECTION: ${raw.id}:${ov.key}`);
      }
      const content = mode === 'section_remove' ? '' : ov.content;
      if (typeof content !== 'string' || content.length > PROMPT_CONTENT_LIMIT) {
        throw new Error(`INVALID_OVERRIDE_CONTENT: ${raw.id}:${ov.key}`);
      }
      const dedupeToken = `${ov.key}::${mode === 'replace' ? '__FULL__' : ov.section}`;
      if (seenPromptKeys.has(dedupeToken)) {
        throw new Error(`DUPLICATE_PROMPT_OVERRIDE: ${raw.id}:${dedupeToken}`);
      }
      seenPromptKeys.add(dedupeToken);
      promptOverrides.push({
        key: ov.key,
        mode,
        ...(ov.section ? { section: ov.section } : {}),
        content,
        ...(typeof ov.note === 'string' ? { note: ov.note.slice(0, 200) } : {}),
      });
    }

    if (!isPlainObject(raw.worldVisibility)) {
      throw new Error(`INVALID_WORLD_VISIBILITY: ${raw.id}`);
    }
    assertNoForbiddenKeys(raw.worldVisibility, 'WORLD_VISIBILITY');
    const worldVisibility = {};
    for (const [worldId, visible] of Object.entries(raw.worldVisibility)) {
      if (!SAFE_WORLD_ID.test(worldId)) throw new Error(`INVALID_WORLD_ID: ${worldId}`);
      if (typeof visible !== 'boolean') throw new Error(`INVALID_WORLD_VISIBLE_VALUE: ${worldId}`);
      worldVisibility[worldId] = visible;
    }

    let expectedBase = null;
    if (raw.expectedBase !== undefined && raw.expectedBase !== null) {
      if (!isPlainObject(raw.expectedBase)) throw new Error(`INVALID_EXPECTED_BASE: ${raw.id}`);
      assertNoForbiddenKeys(raw.expectedBase, 'EXPECTED_BASE');
      expectedBase = {
        ...(Array.isArray(raw.expectedBase.requiredPrompts)
          ? { requiredPrompts: raw.expectedBase.requiredPrompts.map(String) }
          : {}),
        ...(Array.isArray(raw.expectedBase.requiredWorlds)
          ? { requiredWorlds: raw.expectedBase.requiredWorlds.map(String) }
          : {}),
        ...(isPlainObject(raw.expectedBase.promptRevisions)
          ? { promptRevisions: { ...raw.expectedBase.promptRevisions } }
          : {}),
        ...(isPlainObject(raw.expectedBase.promptSha256)
          ? { promptSha256: { ...raw.expectedBase.promptSha256 } }
          : {}),
      };
      if (expectedBase.promptRevisions) assertNoForbiddenKeys(expectedBase.promptRevisions, 'PROMPT_REVISIONS');
      if (expectedBase.promptSha256) assertNoForbiddenKeys(expectedBase.promptSha256, 'PROMPT_SHA256');
    }

    normalized.push({
      id: raw.id,
      label: raw.label,
      description: raw.description,
      promptOverrides,
      worldVisibility,
      expectedBase,
    });
  }
  return normalized;
}

function writeJsonAtomic(filePath, data) {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }
  const readback = readFileSync(filePath, 'utf8');
  if (sha256(readback) !== sha256(serialized)) {
    throw new Error('ATOMIC_WRITE_READBACK_MISMATCH');
  }
  return serialized;
}

function safeSnapshotPath(snapshotDir, snapshotId) {
  if (typeof snapshotId !== 'string' || !SAFE_SNAPSHOT_ID.test(snapshotId)) {
    throw new Error(`INVALID_SNAPSHOT_ID: ${String(snapshotId)}`);
  }
  const base = resolve(snapshotDir);
  const target = resolve(join(base, `${snapshotId}.json`));
  if (!target.startsWith(`${base}/`)) {
    throw new Error('SNAPSHOT_PATH_TRAVERSAL_BLOCKED');
  }
  return target;
}

/**
 * Default HTTP adapter speaking Cortico/CooDock control-plane contracts:
 * - GET  /api/prompts
 * - GET  /api/worlds
 * - POST /api/prompts
 * - POST /api/worlds/visibility
 * - POST /api/session/reload-prefix
 */
export function createHttpControlPlane({
  baseUrl,
  authHeaders = {},
  timeoutMs = 10000,
  fetchImpl = globalThis.fetch,
  requestHost,
} = {}) {
  if (!baseUrl && !requestHost) throw new Error('CONTROL_PLANE_BASE_URL_REQUIRED');
  const origin = requestHost ? null : new URL(baseUrl).origin;
  const send = requestHost ?? ((path, init) => fetchImpl(origin + path, init));

  async function request(path, method = 'GET', body) {
    const res = await send(path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json',
        ...authHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Object.assign(new Error(`CONTROL_PLANE_HTTP_${res.status}`), { status: res.status });
    }
    return res.json();
  }

  return {
    getPrompts: () => request('/api/prompts', 'GET'),
    getWorlds: () => request('/api/worlds', 'GET'),
    async setPrompt({ key, content, baseRevision }) {
      const result = await request('/api/prompts', 'POST', { key, content, baseRevision });
      const after = await request('/api/prompts', 'GET');
      const doc = after.prompts?.find((item) => item.key === key);
      if (doc?.content !== content) {
        throw Object.assign(new Error('PROMPT_READBACK_MISMATCH'), { status: 502 });
      }
      return { ...result, revision: doc.revision, readback: true };
    },
    async setWorldVisibility({ id, visible }) {
      const result = await request('/api/worlds/visibility', 'POST', { id, visible });
      const after = await request('/api/worlds', 'GET');
      const world = after.worlds?.find((item) => item.id === id);
      if (typeof world?.visible === 'boolean' && world.visible !== visible) {
        throw Object.assign(new Error('WORLD_VISIBILITY_READBACK_MISMATCH'), { status: 502 });
      }
      return { ...result, readback: true };
    },
    reloadPrefix: () => request('/api/session/reload-prefix', 'POST', {}),
  };
}

function evaluateExpectedBase(preset, promptMap, worldMap) {
  const issues = [];
  const base = preset.expectedBase;
  if (!base) return { ok: true, issues };

  for (const key of base.requiredPrompts ?? []) {
    if (!promptMap.has(key)) issues.push({ kind: 'missing_prompt', key });
  }
  for (const worldId of base.requiredWorlds ?? []) {
    if (!worldMap.has(worldId)) issues.push({ kind: 'missing_world', id: worldId });
  }
  for (const [key, expectedRev] of Object.entries(base.promptRevisions ?? {})) {
    const doc = promptMap.get(key);
    if (!doc) issues.push({ kind: 'missing_prompt', key });
    else if (doc.revision !== expectedRev) {
      issues.push({ kind: 'revision_mismatch', key, expected: expectedRev, actual: doc.revision });
    }
  }
  for (const [key, expectedHash] of Object.entries(base.promptSha256 ?? {})) {
    const doc = promptMap.get(key);
    if (!doc) issues.push({ kind: 'missing_prompt', key });
    else {
      const actualHash = sha256(doc.content ?? '');
      if (actualHash !== expectedHash) {
        issues.push({ kind: 'sha256_mismatch', key, expected: expectedHash, actual: actualHash });
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

function normalizePromptList(res) {
  const list = Array.isArray(res?.prompts) ? res.prompts : [];
  const map = new Map();
  for (const item of list) {
    if (item && typeof item.key === 'string') {
      map.set(item.key, {
        key: item.key,
        content: typeof item.content === 'string' ? item.content : '',
        revision: typeof item.revision === 'string' ? item.revision : 'rev-0',
      });
    }
  }
  return map;
}

function normalizeWorldList(res) {
  const list = Array.isArray(res?.worlds) ? res.worlds : [];
  const map = new Map();
  for (const item of list) {
    if (item && typeof item.id === 'string') {
      map.set(item.id, {
        id: item.id,
        label: typeof item.label === 'string' ? item.label : item.id,
        status: typeof item.status === 'string' ? item.status : 'unknown',
        visible: Boolean(item.visible),
      });
    }
  }
  return map;
}

export function createPresetSwitcher({
  presets,
  presetsPath,
  controlPlane,
  snapshotDir,
  now = () => Date.now(),
} = {}) {
  if (!controlPlane) throw new Error('CONTROL_PLANE_REQUIRED');
  if (!snapshotDir) throw new Error('SNAPSHOT_DIR_REQUIRED');

  const rawDoc = presets ?? JSON.parse(readFileSync(presetsPath, 'utf8'));
  const validatedPresets = validatePresetsDocument(rawDoc);
  const presetMap = new Map(validatedPresets.map((p) => [p.id, p]));
  const resolvedSnapshotDir = resolve(snapshotDir);
  mkdirSync(resolvedSnapshotDir, { recursive: true, mode: 0o700 });
  const statePath = join(resolvedSnapshotDir, 'state.json');

  let mutexBusy = false;

  async function withLock(fn) {
    if (mutexBusy) {
      throw Object.assign(new Error('PRESET_SWITCH_IN_FLIGHT'), { status: 409 });
    }
    mutexBusy = true;
    try {
      return await fn();
    } finally {
      mutexBusy = false;
    }
  }

  function readState() {
    if (!existsSync(statePath)) {
      return {
        version: 1,
        activePresetId: null,
        lastSnapshotId: null,
        lastAppliedAt: null,
        lastRollbackAt: null,
      };
    }
    return JSON.parse(readFileSync(statePath, 'utf8'));
  }

  function writeState(nextState) {
    writeJsonAtomic(statePath, nextState);
  }

  function getPresetOrThrow(id) {
    if (typeof id !== 'string' || !presetMap.has(id)) {
      throw Object.assign(new Error(`PRESET_NOT_FOUND: ${String(id)}`), { status: 404 });
    }
    return presetMap.get(id);
  }

  function countSnapshots() {
    return readdirSync(resolvedSnapshotDir).filter((name) => name.startsWith('snap-') && name.endsWith('.json')).length;
  }

  async function computePlan(preset) {
    const [promptsRes, worldsRes] = await Promise.all([
      controlPlane.getPrompts(),
      controlPlane.getWorlds(),
    ]);
    const promptMap = normalizePromptList(promptsRes);
    const worldMap = normalizeWorldList(worldsRes);
    const baseCheck = evaluateExpectedBase(preset, promptMap, worldMap);

    // Group sequential overrides by target prompt key so multiple section edits compose cleanly.
    const groupedOverrides = new Map();
    for (const ov of preset.promptOverrides) {
      if (!groupedOverrides.has(ov.key)) groupedOverrides.set(ov.key, []);
      groupedOverrides.get(ov.key).push(ov);
    }

    const promptDiff = [];
    for (const [key, overrides] of groupedOverrides.entries()) {
      const existing = promptMap.get(key) ?? { key, content: '', revision: 'rev-0' };
      let nextContent = existing.content;
      const modes = [];
      const sections = [];
      for (const ov of overrides) {
        nextContent = resolveOverrideContent(nextContent, ov);
        modes.push(ov.mode);
        if (ov.section) sections.push(ov.section);
      }
      if (nextContent.length > PROMPT_CONTENT_LIMIT) {
        throw Object.assign(new Error(`PROMPT_CONTENT_LIMIT_EXCEEDED: ${key}`), { status: 400 });
      }
      const changed = nextContent !== existing.content;
      const delta = countLineDelta(existing.content, nextContent);
      promptDiff.push({
        key,
        modes,
        ...(sections.length > 0 ? { sections } : {}),
        existedBefore: promptMap.has(key),
        beforeRevision: existing.revision,
        beforeLength: existing.content.length,
        afterLength: nextContent.length,
        beforeSha256: sha256(existing.content),
        afterSha256: sha256(nextContent),
        changed,
        ...delta,
        summary: changed
          ? `${key}: ${existing.content.length} -> ${nextContent.length} chars (+${delta.addedLines}/-${delta.removedLines} lines)`
          : `${key}: no change`,
        _nextContent: nextContent,
      });
    }

    const worldVisibilityDiff = [];
    for (const [worldId, targetVisible] of Object.entries(preset.worldVisibility)) {
      const existing = worldMap.get(worldId);
      const beforeVisible = existing ? existing.visible : null;
      const changed = existing ? beforeVisible !== targetVisible : true;
      worldVisibilityDiff.push({
        id: worldId,
        exists: Boolean(existing),
        before: beforeVisible,
        after: targetVisible,
        changed,
      });
    }

    const hasChanges = promptDiff.some((d) => d.changed) || worldVisibilityDiff.some((d) => d.changed);
    return {
      preset: {
        id: preset.id,
        label: preset.label,
        description: preset.description,
      },
      baseCheck,
      promptDiff,
      worldVisibilityDiff,
      hasChanges,
      reloadPrefixNeeded: hasChanges,
      _promptMap: promptMap,
      _worldMap: worldMap,
    };
  }

  function formatPublicPreview(plan) {
    return {
      preset: plan.preset,
      baseCheck: plan.baseCheck,
      promptDiff: plan.promptDiff.map(({ _nextContent, ...rest }) => rest),
      worldVisibilityDiff: plan.worldVisibilityDiff,
      hasChanges: plan.hasChanges,
      reloadPrefixNeeded: plan.reloadPrefixNeeded,
    };
  }

  function saveSnapshot(presetId, previousState, promptMap, worldMap) {
    const ts = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const shortRand = randomUUID().slice(0, 8);
    const snapshotId = `snap-${ts}-${presetId}-${shortRand}`;
    const targetPath = safeSnapshotPath(resolvedSnapshotDir, snapshotId);

    const snapshot = {
      version: 1,
      snapshotId,
      createdAt: new Date(now()).toISOString(),
      presetId,
      previousPresetId: previousState.activePresetId ?? null,
      prompts: [...promptMap.values()].map((p) => ({
        key: p.key,
        content: p.content,
        revision: p.revision,
        sha256: sha256(p.content),
      })),
      worlds: [...worldMap.values()].map((w) => ({
        id: w.id,
        visible: w.visible,
      })),
    };
    const raw = writeJsonAtomic(targetPath, snapshot);
    return { snapshot, snapshotSha256: sha256(raw) };
  }

  function loadSnapshot(snapshotId) {
    const targetPath = safeSnapshotPath(resolvedSnapshotDir, snapshotId);
    if (!existsSync(targetPath)) {
      throw Object.assign(new Error(`SNAPSHOT_NOT_FOUND: ${snapshotId}`), { status: 404 });
    }
    const snapshot = JSON.parse(readFileSync(targetPath, 'utf8'));
    if (!isPlainObject(snapshot) || !Array.isArray(snapshot.prompts) || !Array.isArray(snapshot.worlds)) {
      throw new Error('CORRUPT_SNAPSHOT');
    }
    for (const p of snapshot.prompts) {
      if (sha256(p.content) !== p.sha256) {
        throw new Error(`SNAPSHOT_INTEGRITY_FAILED: ${p.key}`);
      }
    }
    return snapshot;
  }

  async function restoreFromSnapshot(snapshot, targetPromptKeys = null, targetWorldIds = null) {
    const errors = [];
    const restoredPrompts = [];
    const restoredWorlds = [];
    let reloadPrefixCalled = false;

    let livePromptMap = new Map();
    let liveWorldMap = new Map();
    try {
      const [pRes, wRes] = await Promise.all([controlPlane.getPrompts(), controlPlane.getWorlds()]);
      livePromptMap = normalizePromptList(pRes);
      liveWorldMap = normalizeWorldList(wRes);
    } catch (err) {
      errors.push({ step: 'fetch_live_for_restore', error: err?.message ?? String(err) });
    }

    const worldsToRestore = targetWorldIds
      ? [...targetWorldIds].reverse().map((id) => snapshot.worlds.find((w) => w.id === id)).filter(Boolean)
      : snapshot.worlds;
    for (const snapWorld of worldsToRestore) {
      const liveWorld = liveWorldMap.get(snapWorld.id);
      if (liveWorld && liveWorld.visible === snapWorld.visible && !targetWorldIds) continue;
      try {
        await controlPlane.setWorldVisibility({ id: snapWorld.id, visible: snapWorld.visible });
        restoredWorlds.push({ id: snapWorld.id, visible: snapWorld.visible });
      } catch (err) {
        errors.push({ step: 'restore_world', id: snapWorld.id, error: err?.message ?? String(err) });
      }
    }

    const promptsToRestore = targetPromptKeys
      ? [...targetPromptKeys].reverse()
      : snapshot.prompts.map((p) => p.key);
    for (const item of promptsToRestore) {
      const key = typeof item === 'string' ? item : item.key;
      const trackedRev = typeof item === 'object' ? item.revision : null;
      const snapPrompt = snapshot.prompts.find((p) => p.key === key);
      if (!snapPrompt) continue;
      const livePrompt = livePromptMap.get(key);
      if (livePrompt && livePrompt.content === snapPrompt.content && !targetPromptKeys) continue;
      const baseRevision = livePrompt?.revision ?? trackedRev ?? snapPrompt.revision;
      try {
        await controlPlane.setPrompt({ key: snapPrompt.key, content: snapPrompt.content, baseRevision });
        restoredPrompts.push({ key: snapPrompt.key, sha256: snapPrompt.sha256 });
      } catch (err) {
        errors.push({ step: 'restore_prompt', key: snapPrompt.key, error: err?.message ?? String(err) });
      }
    }

    try {
      await controlPlane.reloadPrefix();
      reloadPrefixCalled = true;
    } catch (err) {
      errors.push({ step: 'reload_prefix', error: err?.message ?? String(err) });
    }

    return {
      ok: errors.length === 0,
      restoredPrompts,
      restoredWorlds,
      reloadPrefixCalled,
      errors,
    };
  }

  return {
    listPresets() {
      const state = readState();
      return {
        activePresetId: state.activePresetId,
        lastSnapshotId: state.lastSnapshotId,
        lastAppliedAt: state.lastAppliedAt,
        lastRollbackAt: state.lastRollbackAt,
        snapshotCount: countSnapshots(),
        presets: validatedPresets.map((p) => ({
          id: p.id,
          label: p.label,
          description: p.description,
          promptKeys: [...new Set(p.promptOverrides.map((ov) => ov.key))],
          worldCount: Object.keys(p.worldVisibility).length,
          hasExpectedBase: Boolean(p.expectedBase),
          isActive: state.activePresetId === p.id,
        })),
      };
    },

    async previewPreset(id) {
      const preset = getPresetOrThrow(id);
      const plan = await computePlan(preset);
      return formatPublicPreview(plan);
    },

    async applyPreset(id, { dryRun = false, force = false } = {}) {
      return withLock(async () => {
        const preset = getPresetOrThrow(id);
        const plan = await computePlan(preset);
        const publicDiff = formatPublicPreview(plan);

        if (!plan.baseCheck.ok && !force) {
          return {
            ok: false,
            dryRun,
            applied: false,
            presetId: preset.id,
            error: 'EXPECTED_BASE_MISMATCH',
            baseCheck: plan.baseCheck,
            diff: publicDiff,
            snapshotId: null,
            reloadPrefixCalled: false,
            rollback: { attempted: false, ok: true, restoredPrompts: [], restoredWorlds: [], reloadPrefixCalled: false, errors: [] },
          };
        }

        if (dryRun) {
          return {
            ok: true,
            dryRun: true,
            applied: false,
            presetId: preset.id,
            diff: publicDiff,
            snapshotId: null,
            reloadPrefixCalled: false,
          };
        }

        const prevState = readState();
        const { snapshot } = saveSnapshot(preset.id, prevState, plan._promptMap, plan._worldMap);

        const appliedPrompts = [];
        const appliedWorlds = [];
        let reloadPrefixCalled = false;
        let failedStep = null;
        let failureError = null;

        try {
          for (const item of plan.promptDiff) {
            if (!item.changed) continue;
            const res = await controlPlane.setPrompt({
              key: item.key,
              content: item._nextContent,
              baseRevision: item.beforeRevision,
            });
            appliedPrompts.push({ key: item.key, revision: res?.revision ?? null });
          }
        } catch (err) {
          failedStep = 'set_prompt';
          failureError = err?.message ?? String(err);
        }

        if (!failedStep) {
          try {
            for (const item of plan.worldVisibilityDiff) {
              if (!item.changed) continue;
              await controlPlane.setWorldVisibility({ id: item.id, visible: item.after });
              appliedWorlds.push(item.id);
            }
          } catch (err) {
            failedStep = 'set_world_visibility';
            failureError = err?.message ?? String(err);
          }
        }

        if (!failedStep) {
          try {
            await controlPlane.reloadPrefix();
            reloadPrefixCalled = true;
          } catch (err) {
            failedStep = 'reload_prefix';
            failureError = err?.message ?? String(err);
          }
        }

        if (failedStep) {
          const rollback = await restoreFromSnapshot(snapshot, appliedPrompts, appliedWorlds);
          return {
            ok: false,
            dryRun: false,
            applied: false,
            presetId: preset.id,
            failedStep,
            error: failureError,
            snapshotId: snapshot.snapshotId,
            reloadPrefixCalled,
            rollback: { attempted: true, ...rollback },
          };
        }

        const appliedAt = new Date(now()).toISOString();
        writeState({
          version: 1,
          activePresetId: preset.id,
          lastSnapshotId: snapshot.snapshotId,
          lastAppliedAt: appliedAt,
          lastRollbackAt: prevState.lastRollbackAt ?? null,
        });

        return {
          ok: true,
          dryRun: false,
          applied: true,
          presetId: preset.id,
          snapshotId: snapshot.snapshotId,
          appliedAt,
          appliedPrompts: appliedPrompts.map((p) => p.key),
          appliedWorlds,
          reloadPrefixCalled,
          diff: publicDiff,
        };
      });
    },

    async rollbackLast() {
      return withLock(async () => {
        const state = readState();
        if (!state.lastSnapshotId) {
          return {
            ok: false,
            error: 'NO_SNAPSHOT_TO_ROLLBACK',
            snapshotId: null,
            restoredPresetId: state.activePresetId ?? null,
            restoredPrompts: [],
            restoredWorlds: [],
            reloadPrefixCalled: false,
            errors: [],
          };
        }
        const snapshot = loadSnapshot(state.lastSnapshotId);
        const restored = await restoreFromSnapshot(snapshot);
        const rolledBackAt = new Date(now()).toISOString();

        if (restored.ok) {
          writeState({
            version: 1,
            activePresetId: snapshot.previousPresetId ?? null,
            lastSnapshotId: null,
            lastAppliedAt: state.lastAppliedAt ?? null,
            lastRollbackAt: rolledBackAt,
            lastRolledBackSnapshotId: snapshot.snapshotId,
          });
        }
        return {
          ...restored,
          snapshotId: snapshot.snapshotId,
          restoredPresetId: snapshot.previousPresetId ?? null,
          rolledBackAt,
        };
      });
    },
  };
}

export function createEmptyPresetState({ configured = false, degraded = false, error = null } = {}) {
  return {
    configured,
    ...(degraded ? { degraded: true } : {}),
    ...(error ? { error } : {}),
    activePresetId: null,
    lastSnapshotId: null,
    lastAppliedAt: null,
    lastRollbackAt: null,
    snapshotCount: 0,
    presets: [],
  };
}

function createUnavailablePresetSwitcher({ degraded = false, error = null } = {}) {
  const applyError = degraded ? 'PRESETS_FILE_INVALID' : 'PRESET_NOT_FOUND';
  const applyStatus = degraded ? 503 : 404;
  return {
    configured: false,
    degraded,
    listPresets: () => createEmptyPresetState({ configured: false, degraded, error }),
    async previewPreset() {
      throw Object.assign(new Error(applyError), { status: applyStatus });
    },
    async applyPreset() {
      throw Object.assign(new Error(applyError), { status: applyStatus });
    },
    async rollbackLast() {
      return {
        ok: false,
        error: degraded ? 'PRESETS_FILE_INVALID' : 'NO_SNAPSHOT_TO_ROLLBACK',
        snapshotId: null,
        restoredPresetId: null,
        restoredPrompts: [],
        restoredWorlds: [],
        reloadPrefixCalled: false,
        errors: [],
      };
    },
  };
}

/**
 * Loads a preset switcher from a JSON file path while degrading cleanly to an
 * empty preset list when unconfigured, missing, or invalid so host startup is
 * never disrupted.
 */
export function createPresetSwitcherFromFile({
  presetsPath,
  controlPlane,
  snapshotDir,
  now = () => Date.now(),
  onWarning = null,
} = {}) {
  const resolvedPath = typeof presetsPath === 'string' && presetsPath.trim() ? resolve(presetsPath.trim()) : null;
  if (!resolvedPath || !existsSync(resolvedPath)) {
    return createUnavailablePresetSwitcher({ degraded: false });
  }

  let rawDoc;
  try {
    rawDoc = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  } catch {
    onWarning?.('presets_file_read_or_parse_failed');
    return createUnavailablePresetSwitcher({ degraded: true, error: 'PRESETS_FILE_INVALID' });
  }

  let switcher;
  try {
    switcher = createPresetSwitcher({ presets: rawDoc, controlPlane, snapshotDir, now });
  } catch {
    onWarning?.('presets_file_validation_failed');
    return createUnavailablePresetSwitcher({ degraded: true, error: 'PRESETS_FILE_INVALID' });
  }

  return {
    configured: true,
    degraded: false,
    listPresets: () => ({ configured: true, ...switcher.listPresets() }),
    previewPreset: (id) => switcher.previewPreset(id),
    applyPreset: (id, options) => switcher.applyPreset(id, options),
    rollbackLast: () => switcher.rollbackLast(),
  };
}
