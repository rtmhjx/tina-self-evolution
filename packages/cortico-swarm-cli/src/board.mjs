import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  assertLoopbackHost,
  assertLoopbackUrl,
  resolveSwarmDir,
  resolveWithinSwarmDir,
  swarmError,
} from './platform.mjs';
import { resolveSelfEvo } from './schema.mjs';
import { fetchJsonStatus, loadSwarmConfig, statusSwarm } from './up-down-status.mjs';
import { diffWorktree, listWorktrees, resolveRepoRoot } from './worktree.mjs';
import { renderBoardHtml } from './board-html.mjs';

export const DEFAULT_BOARD_HOST = '127.0.0.1';
export const DEFAULT_BOARD_PORT = 7780;
export const DEFAULT_BOARD_POLL_MS = 2000;

export const BOARD_CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:";

function formatHostForUrl(host) {
  return host.includes(':') ? `[${host}]` : host;
}

function pickLatestTask(tasks) {
  if (!tasks || typeof tasks !== 'object') return null;
  let best = null;
  for (const item of Object.values(tasks)) {
    if (!item || typeof item !== 'object') continue;
    if (!best) {
      best = item;
      continue;
    }
    const itemEpoch = Number(item.epoch ?? 0);
    const bestEpoch = Number(best.epoch ?? 0);
    if (itemEpoch !== bestEpoch) {
      if (itemEpoch > bestEpoch) best = item;
      continue;
    }
    const itemRev = Number(item.assignmentRev ?? 0);
    const bestRev = Number(best.assignmentRev ?? 0);
    if (itemRev !== bestRev) {
      if (itemRev > bestRev) best = item;
      continue;
    }
    const itemStarted = Date.parse(item.startedAt || '') || 0;
    const bestStarted = Date.parse(best.startedAt || '') || 0;
    if (itemStarted >= bestStarted) best = item;
  }
  return best;
}

function readEpisodesSnapshot(episodesPath, maxRecent = 50) {
  if (!existsSync(episodesPath)) {
    return {
      count: 0,
      parseErrors: 0,
      taskCount: 0,
      eventCounts: {},
      statusCounts: {},
      latestTaskStatusCounts: {},
      last: null,
      recent: [],
    };
  }

  const lines = readFileSync(episodesPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const parsed = [];
  let parseErrors = 0;
  const eventCounts = {};
  const statusCounts = {};
  const latestByTask = new Map();

  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      parseErrors += 1;
      continue;
    }
    if (!row || typeof row !== 'object') {
      parseErrors += 1;
      continue;
    }
    const normalized = {
      ts: row.ts || null,
      event: row.event || null,
      kind: row.kind ?? null,
      attempt: Number.isSafeInteger(row.attempt) ? row.attempt : null,
      awaitingAsync: row.awaitingAsync === true,
      taskId: row.taskId || null,
      target: row.target || null,
      status: row.status || null,
      assignmentRev: Number.isSafeInteger(row.assignmentRev) ? row.assignmentRev : null,
      epoch: Number.isSafeInteger(row.epoch) ? row.epoch : null,
      hop: Number.isSafeInteger(row.hop) ? row.hop : null,
      reportSeq: Number.isSafeInteger(row.reportSeq) ? row.reportSeq : null,
      goal: typeof row.goal === 'string' ? row.goal : null,
      workdir: typeof row.workdir === 'string' ? row.workdir : null,
      worktree: typeof row.worktree === 'boolean' ? row.worktree : null,
    };
    parsed.push(normalized);

    if (normalized.event) {
      eventCounts[normalized.event] = (eventCounts[normalized.event] || 0) + 1;
    }
    if (normalized.status) {
      statusCounts[normalized.status] = (statusCounts[normalized.status] || 0) + 1;
    }
    if (normalized.taskId) {
      // A revision keeps the old task ID and updates that task's state.
      latestByTask.set(normalized.taskId, normalized);
    }
  }

  const latestTaskStatusCounts = {};
  for (const ep of latestByTask.values()) {
    if (ep.status) {
      latestTaskStatusCounts[ep.status] = (latestTaskStatusCounts[ep.status] || 0) + 1;
    }
  }

  const recentLimit = Math.max(1, Math.min(200, Number(maxRecent) || 50));
  return {
    count: parsed.length,
    parseErrors,
    taskCount: latestByTask.size,
    eventCounts,
    statusCounts,
    latestTaskStatusCounts,
    last: parsed.length > 0 ? parsed[parsed.length - 1] : null,
    recent: parsed.slice(-recentLimit).reverse(),
  };
}

function inferRepoRootFromWorktree(candidatePath) {
  if (!candidatePath || !existsSync(candidatePath)) return null;
  try {
    const commonDirRaw = execFileSync(
      'git',
      ['-C', candidatePath, 'rev-parse', '--git-common-dir'],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    if (!commonDirRaw) return null;
    const commonDir = isAbsolute(commonDirRaw)
      ? resolve(commonDirRaw)
      : resolve(candidatePath, commonDirRaw);
    return basename(commonDir) === '.git' ? dirname(commonDir) : resolveRepoRoot(candidatePath);
  } catch {
    return null;
  }
}

function collectWorktreeSnapshot({ repoDir, targetSwarmDir, nodes, episodes, cwd }) {
  const candidates = [];
  if (typeof repoDir === 'string' && repoDir.trim()) {
    candidates.push(resolve(cwd, repoDir.trim()));
  }
  for (const node of nodes) {
    if (node.worktreePath) {
      const inferred = inferRepoRootFromWorktree(node.worktreePath);
      if (inferred) candidates.push(inferred);
    }
  }
  for (const ep of episodes.recent) {
    if (ep.workdir) {
      const inferred = inferRepoRootFromWorktree(ep.workdir);
      if (inferred) candidates.push(inferred);
    }
  }
  if (basename(targetSwarmDir) === '.cortico-swarm' || existsSync(join(dirname(targetSwarmDir), '.git'))) {
    candidates.push(dirname(targetSwarmDir));
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const repoRoot = resolveRepoRoot(candidate);
      const listed = listWorktrees({ repo: repoRoot });
      let diffByWorker = new Map();
      try {
        const diffRes = diffWorktree({ repo: repoRoot });
        diffByWorker = new Map(diffRes.reports.map((r) => [r.worker, r]));
      } catch {
        // Keep base listWorktrees entries if diff fails on a removed worktree.
      }
      const items = listed.worktrees.map((wt) => {
        const d = diffByWorker.get(wt.worker);
        return {
          worker: wt.worker,
          branch: wt.branch,
          head: wt.head,
          worktreePath: wt.worktreePath,
          exists: wt.exists,
          dirty: d ? Boolean(d.dirty) : null,
          untrackedCount: d ? d.untrackedFiles.length : null,
          diffStat: d ? (d.diffStat || null) : null,
        };
      });
      return {
        available: true,
        status: 'available',
        repoRoot: listed.repoRoot,
        count: items.length,
        items,
      };
    } catch {
      // Try next candidate.
    }
  }

  return {
    available: false,
    status: 'unavailable',
    repoRoot: null,
    count: 0,
    items: [],
  };
}

function readSelfEvoSummary({ selfEvoAuditPath, targetSwarmDir, cfg, cwd }) {
  const defaultPath = join(targetSwarmDir, 'self-evo-audit.json');
  const candidate = typeof selfEvoAuditPath === 'string' && selfEvoAuditPath.trim()
    ? resolve(cwd, selfEvoAuditPath.trim())
    : (existsSync(defaultPath) ? defaultPath : null);

  if (!candidate) {
    return {
      available: false,
      status: 'unavailable',
      config: cfg.selfEvo || null,
      audit: null,
    };
  }

  if (!existsSync(candidate)) {
    return {
      available: false,
      status: 'unavailable',
      config: cfg.selfEvo || null,
      audit: null,
      error: `Audit file not found: ${basename(candidate)}`,
    };
  }

  try {
    const raw = JSON.parse(readFileSync(candidate, 'utf8'));
    if (!raw || typeof raw !== 'object') {
      throw new Error('Audit JSON must be an object');
    }
    return {
      available: true,
      status: 'available',
      config: cfg.selfEvo || null,
      audit: {
        packageVersion: raw.packageVersion || null,
        generatedAt: raw.generatedAt || null,
        redacted: Boolean(raw.privacy?.redacted),
        overview: raw.overview
          ? {
              totalCallsScanned: raw.overview.totalCallsScanned ?? null,
              totalRoundsSimulated: raw.overview.totalRoundsSimulated ?? null,
              failedCallsObserved: raw.overview.failedCallsObserved ?? null,
              shadowTriggeredRounds: raw.overview.shadowTriggeredRounds ?? null,
              shadowTriggerRatePct: raw.overview.shadowTriggerRatePct ?? null,
              strongClearGatedRounds: raw.overview.strongClearGatedRounds ?? null,
              swapSurvivalPass: raw.overview.swapSurvivalPass ?? null,
              latencySlaPass: raw.overview.latencySlaPass ?? null,
            }
          : null,
        shellGravity: raw.shellGravity
          ? {
              calls: raw.shellGravity.calls ?? null,
              gravityShareOfRunsPct: raw.shellGravity.gravityShareOfRunsPct ?? null,
              maxStreak: raw.shellGravity.maxStreak ?? null,
              nudgeTriggersObserved: raw.shellGravity.nudgeTriggersObserved ?? null,
            }
          : null,
        tokenOverhead: raw.tokenOverhead
          ? {
              baselineEstTokens: raw.tokenOverhead.baselineEstTokens ?? null,
              thinnedEstTokens: raw.tokenOverhead.thinnedEstTokens ?? null,
              netTokensSaved: raw.tokenOverhead.netTokensSaved ?? null,
              netTokenReductionPct: raw.tokenOverhead.netTokenReductionPct ?? null,
              latencyMs: raw.tokenOverhead.latencyMs ?? null,
            }
          : null,
        toolSurfaceOverlap: raw.toolSurfaceOverlap
          ? {
              detected: raw.toolSurfaceOverlap.detected ?? null,
              builtinFileToolsCount: raw.toolSurfaceOverlap.builtinFileToolsCount ?? null,
              workspaceToolsCount: raw.toolSurfaceOverlap.workspaceToolsCount ?? null,
            }
          : null,
      },
    };
  } catch (err) {
    return {
      available: false,
      status: 'unavailable',
      config: cfg.selfEvo || null,
      audit: null,
      error: err?.message || String(err),
    };
  }
}

async function resolveSelfMemSnapshot({ cfg, targetSwarmDir, status }) {
  const memNode = status.nodes.find((n) => n.id === 'self-mem') || null;
  let memReachable = Boolean(memNode?.alive && memNode?.httpReachable);
  let memStats = memNode?.live || null;
  let probeError = memNode?.error || null;

  if (!memNode && cfg.selfMem?.enabled && cfg.selfMem?.url) {
    try {
      const targetUrl = assertLoopbackUrl(cfg.selfMem.url, 'selfMem.url');
      const memTokenPath = resolveWithinSwarmDir(targetSwarmDir, cfg.selfMem.tokenFile || '.secrets/self-mem.token');
      const memToken = existsSync(memTokenPath) ? readFileSync(memTokenPath, 'utf8').trim() : '';
      const probe = await fetchJsonStatus(new URL('/v1/stats', targetUrl).toString(), memToken);
      if (probe.reachable) {
        memReachable = true;
        memStats = probe.data || {};
        probeError = null;
      } else {
        probeError = probe.error || `HTTP ${probe.httpStatus}`;
      }
    } catch (err) {
      probeError = err?.message || String(err);
    }
  }

  return {
    enabled: Boolean(cfg.selfMem?.enabled),
    status: memReachable ? 'online' : 'unavailable',
    reachable: memReachable,
    pid: memNode?.pid ?? null,
    url: cfg.selfMem?.url ?? null,
    ledgerMode: memStats?.ledgerMode ?? cfg.selfMem?.ledgerMode ?? null,
    service: memStats?.service ?? (memReachable ? 'cortico-self-mem' : null),
    mode: memStats?.mode ?? (memReachable ? status.mode : null),
    stats: memStats
      ? {
          sources: memStats.sourceCount ?? memStats.sources ?? null,
          notes: memStats.noteCount ?? memStats.notes ?? null,
          canvas: memStats.canvasFilename ?? memStats.canvas ?? null,
          usedChars: memStats.usedChars ?? null,
          maxSelfChars: memStats.maxSelfChars ?? null,
          remainingChars: memStats.remainingChars ?? null,
          headCommit: memStats.headCommit ?? null,
          ledgerMode: memStats.ledgerMode ?? cfg.selfMem?.ledgerMode ?? null,
        }
      : null,
    error: memReachable ? null : (probeError || 'unavailable'),
  };
}

const PERCEPTION_TIER_ORDER = ['L0', 'L1', 'L2', 'L3', 'L4'];
const ACTUATION_TIER_ORDER = ['A0', 'A1', 'A2', 'A3'];

function unconfiguredDeviceSafety(source = null) {
  return {
    configured: false,
    status: 'none configured',
    source,
    deviceCount: 0,
    onlineCount: 0,
    highestPerceptionTier: null,
    highestActuationTier: null,
    dryRun: null,
    dryRunStatus: 'none configured',
    dryRunCount: 0,
    liveCount: 0,
    hasActiveElevationLease: false,
    activeElevationCount: 0,
    nextElevationExpiresAt: null,
    estopActive: false,
    globalEstop: false,
    deviceEstopCount: 0,
    estopStatus: 'none configured',
    devices: [],
  };
}

function pickHighestTier(tiers, order, fallback = null) {
  let best = null;
  let bestRank = -1;
  for (const t of tiers) {
    const idx = order.indexOf(t);
    if (idx > bestRank) {
      bestRank = idx;
      best = order[idx];
    }
  }
  return best ?? fallback;
}

function parseTimestampMs(rawVal) {
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) return rawVal;
  if (typeof rawVal === 'string' && rawVal.trim()) {
    const parsed = Date.parse(rawVal.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function extractTopLevelElevations(container) {
  const byDevice = new Map();
  const anonymous = [];
  const raw = container?.elevations ?? container?.activeElevations;
  if (!raw) return { byDevice, anonymous };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.deviceId === 'string' && item.deviceId.trim()) {
        byDevice.set(item.deviceId.trim(), item);
      } else {
        anonymous.push(item);
      }
    }
  } else if (typeof raw === 'object') {
    for (const [key, item] of Object.entries(raw)) {
      if (item && typeof item === 'object') {
        const id = typeof item.deviceId === 'string' && item.deviceId.trim() ? item.deviceId.trim() : key;
        byDevice.set(id, item);
      }
    }
  }
  return { byDevice, anonymous };
}

function summarizeDeviceRegistry(rawObj, { sourceLabel, nowMs }) {
  let rawList;
  let container;
  if (Array.isArray(rawObj)) {
    rawList = rawObj;
    container = {};
  } else if (rawObj && typeof rawObj === 'object') {
    if (Array.isArray(rawObj.devices)) {
      rawList = rawObj.devices;
      container = rawObj;
    } else if (Array.isArray(rawObj.worlds?.['device-hands']?.devices)) {
      rawList = rawObj.worlds['device-hands'].devices;
      container = rawObj.worlds['device-hands'];
    } else {
      throw new Error('Device registry JSON must be an array or an object with a "devices" array');
    }
  } else {
    throw new Error('Device registry JSON must be an object or array');
  }

  const defaultDryRun = container.dryRun !== undefined ? Boolean(container.dryRun) : true;
  const defaultPerceptionTier = String(container.defaultPerceptionTier || 'L1').trim().toUpperCase() || 'L1';
  const defaultActuationTier = String(container.defaultActuationTier || 'A0').trim().toUpperCase() || 'A0';
  const globalEstop = Boolean(
    container.globalEstop === true ||
    container.globalEstop?.active === true ||
    container.estop === true ||
    container.estop?.active === true,
  );
  const { byDevice: topElevByDevice, anonymous: anonElevs } = extractTopLevelElevations(container);

  const activeLeaseExpiries = [];
  let activeElevationCount = 0;
  let deviceEstopCount = 0;
  let dryRunCount = 0;
  let onlineCount = 0;

  const devices = rawList
    .filter((d) => d && typeof d === 'object' && !Array.isArray(d))
    .map((d) => {
      const deviceId = typeof d.deviceId === 'string' && d.deviceId.trim()
        ? d.deviceId.trim()
        : (typeof d.id === 'string' && d.id.trim() ? d.id.trim() : 'unknown');
      const platform = typeof d.platform === 'string' && d.platform.trim()
        ? d.platform.trim().toLowerCase()
        : 'unknown';
      const online = d.online !== false;
      if (online) onlineCount += 1;

      const perceptionTier = String(d.perceptionTier || defaultPerceptionTier).trim().toUpperCase();
      const dryRun = d.dryRun !== undefined ? Boolean(d.dryRun) : defaultDryRun;
      if (dryRun) dryRunCount += 1;

      const deviceEstop = Boolean(d.estop === true || d.estop?.active === true || d.estopActive === true);
      if (deviceEstop) deviceEstopCount += 1;
      const effectiveEstop = globalEstop || deviceEstop;

      const topElev = topElevByDevice.get(deviceId) || null;
      const rawExpiry = d.elevationExpiresAt ?? d.elevation?.expiresAt ?? topElev?.expiresAt ?? null;
      const expMs = parseTimestampMs(rawExpiry);
      const explicitLeaseActive = d.elevation?.active === true || d.elevationActive === true || topElev?.active === true;
      const hasExpiry = expMs !== null;
      const leaseUnexpired = hasExpiry ? expMs > nowMs : explicitLeaseActive;
      const leaseExpired = hasExpiry && expMs <= nowMs;
      const elevationActive = !effectiveEstop && leaseUnexpired;
      const elevationExpiresAt = elevationActive && expMs !== null ? new Date(expMs).toISOString() : null;

      if (elevationActive) {
        activeElevationCount += 1;
        if (expMs !== null) activeLeaseExpiries.push(expMs);
      }

      const rawActTier = String(d.actuationTier || defaultActuationTier).trim().toUpperCase();
      const leaseTier = String(d.elevation?.actuationTier || topElev?.actuationTier || '').trim().toUpperCase();
      let actuationTier = rawActTier;
      if (elevationActive && leaseTier) {
        actuationTier = pickHighestTier([rawActTier, leaseTier], ACTUATION_TIER_ORDER, rawActTier);
      } else if (leaseExpired) {
        actuationTier = String(d.baseActuationTier || defaultActuationTier || 'A0').trim().toUpperCase();
      }

      return {
        deviceId,
        platform,
        online,
        perceptionTier,
        actuationTier,
        dryRun,
        estop: effectiveEstop,
        elevationActive,
        elevationExpiresAt,
      };
    });

  for (const item of anonElevs) {
    if (globalEstop) continue;
    const expMs = parseTimestampMs(item.expiresAt);
    const active = expMs !== null ? expMs > nowMs : item.active === true;
    if (active) {
      activeElevationCount += 1;
      if (expMs !== null) activeLeaseExpiries.push(expMs);
    }
  }

  const deviceCount = devices.length;
  const highestPerceptionTier = deviceCount > 0
    ? pickHighestTier(devices.map((d) => d.perceptionTier), PERCEPTION_TIER_ORDER, devices[0].perceptionTier)
    : null;
  const highestActuationTier = deviceCount > 0
    ? pickHighestTier(devices.map((d) => d.actuationTier), ACTUATION_TIER_ORDER, devices[0].actuationTier)
    : null;

  const liveCount = deviceCount - dryRunCount;
  const allDryRun = deviceCount === 0 ? defaultDryRun : liveCount === 0;
  let dryRunStatus;
  if (deviceCount === 0) {
    dryRunStatus = defaultDryRun ? 'true (0 devices)' : 'false (0 devices)';
  } else if (liveCount === 0) {
    dryRunStatus = 'true (all)';
  } else if (dryRunCount === 0) {
    dryRunStatus = 'false (live)';
  } else {
    dryRunStatus = `mixed (${dryRunCount}/${deviceCount} dryRun)`;
  }

  const hasActiveElevationLease = activeElevationCount > 0;
  const nextElevationExpiresAt = activeLeaseExpiries.length > 0
    ? new Date(Math.min(...activeLeaseExpiries)).toISOString()
    : null;

  const estopActive = globalEstop || deviceEstopCount > 0;
  const estopStatus = globalEstop
    ? 'ENGAGED (global)'
    : deviceEstopCount > 0
      ? `ENGAGED (${deviceEstopCount} device${deviceEstopCount === 1 ? '' : 's'})`
      : 'clear';

  const status = estopActive ? 'estop' : hasActiveElevationLease ? 'elevated' : 'configured';

  return {
    configured: true,
    status,
    source: sourceLabel,
    deviceCount,
    onlineCount,
    highestPerceptionTier,
    highestActuationTier,
    dryRun: allDryRun,
    dryRunStatus,
    dryRunCount,
    liveCount,
    hasActiveElevationLease,
    activeElevationCount,
    nextElevationExpiresAt,
    estopActive,
    globalEstop,
    deviceEstopCount,
    estopStatus,
    devices,
  };
}

function sourceLabelFor(targetSwarmDir, filePath) {
  const rel = relative(targetSwarmDir, filePath).replaceAll('\\', '/');
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return basename(filePath);
}

function readDeviceSafetySummary({ devicesPath, targetSwarmDir, cfg, cwd, now = Date.now }) {
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();

  let fileCandidate = null;
  let inlineCandidate = null;
  let sourceLabel = null;

  if (typeof devicesPath === 'string' && devicesPath.trim()) {
    fileCandidate = resolve(cwd, devicesPath.trim());
    sourceLabel = sourceLabelFor(targetSwarmDir, fileCandidate);
  } else {
    const declaredPath =
      cfg?.deviceHands?.registryPath ||
      cfg?.deviceHands?.devicesFile ||
      cfg?.paths?.devicesFile ||
      cfg?.worlds?.['device-hands']?.registryPath;
    if (typeof declaredPath === 'string' && declaredPath.trim()) {
      fileCandidate = resolveWithinSwarmDir(targetSwarmDir, declaredPath.trim());
      sourceLabel = sourceLabelFor(targetSwarmDir, fileCandidate);
    } else {
      const inlineDevices = cfg?.deviceHands?.devices ?? cfg?.devices ?? cfg?.worlds?.['device-hands']?.devices;
      if (Array.isArray(inlineDevices)) {
        inlineCandidate = {
          ...(cfg?.deviceHands && typeof cfg.deviceHands === 'object' ? cfg.deviceHands : {}),
          ...(cfg?.worlds?.['device-hands'] && typeof cfg.worlds['device-hands'] === 'object'
            ? cfg.worlds['device-hands']
            : {}),
          devices: inlineDevices,
        };
        sourceLabel = 'swarm.json';
      } else {
        const defaultDevicesPath = join(targetSwarmDir, 'devices.json');
        if (existsSync(defaultDevicesPath)) {
          fileCandidate = defaultDevicesPath;
          sourceLabel = 'devices.json';
        } else {
          const flagshipCfgPath = join(targetSwarmDir, 'byok', 'deployments', 'flagship', 'config.json');
          if (existsSync(flagshipCfgPath)) {
            try {
              const flagshipCfg = JSON.parse(readFileSync(flagshipCfgPath, 'utf8'));
              const dhCfg = flagshipCfg?.worlds?.['device-hands'];
              if (typeof dhCfg?.registryPath === 'string' && dhCfg.registryPath.trim()) {
                fileCandidate = isAbsolute(dhCfg.registryPath.trim())
                  ? resolve(dhCfg.registryPath.trim())
                  : resolve(dirname(flagshipCfgPath), dhCfg.registryPath.trim());
                sourceLabel = sourceLabelFor(targetSwarmDir, fileCandidate);
              } else if (Array.isArray(dhCfg?.devices)) {
                inlineCandidate = dhCfg;
                sourceLabel = 'byok/deployments/flagship/config.json';
              }
            } catch {
              // Ignore invalid unrelated flagship config during optional device discovery.
            }
          }
        }
      }
    }
  }

  if (inlineCandidate) {
    try {
      return summarizeDeviceRegistry(inlineCandidate, { sourceLabel, nowMs: effectiveNow });
    } catch (err) {
      return {
        ...unconfiguredDeviceSafety(sourceLabel),
        configured: true,
        status: 'invalid',
        dryRunStatus: 'unknown',
        estopStatus: 'unknown',
        error: err?.message || String(err),
      };
    }
  }

  if (!fileCandidate || !existsSync(fileCandidate)) {
    return unconfiguredDeviceSafety(null);
  }

  try {
    const raw = JSON.parse(readFileSync(fileCandidate, 'utf8'));
    return summarizeDeviceRegistry(raw, { sourceLabel, nowMs: effectiveNow });
  } catch (err) {
    return {
      ...unconfiguredDeviceSafety(sourceLabel),
      configured: true,
      status: 'invalid',
      dryRunStatus: 'unknown',
      estopStatus: 'unknown',
      error: err?.message || String(err),
    };
  }
}

/**
 * Collect a strictly read-only, live aggregated snapshot of the Cortico swarm fleet.
 *
 * @param {{
 *   swarmDir?: string,
 *   dir?: string,
 *   repoDir?: string,
 *   repo?: string,
 *   selfEvoAuditPath?: string,
 *   devicesPath?: string,
 *   now?: number | (() => number),
 *   cwd?: string,
 *   maxEpisodes?: number,
 * }} [options]
 */
export async function collectBoardSnapshot({
  swarmDir,
  dir,
  repoDir,
  repo,
  selfEvoAuditPath,
  devicesPath,
  now,
  cwd = process.cwd(),
  maxEpisodes = 50,
} = {}) {
  const targetSwarmDir = resolveSwarmDir(swarmDir ?? dir, cwd);
  const cfg = loadSwarmConfig(targetSwarmDir);
  const status = await statusSwarm({ dir: targetSwarmDir, cwd });

  const episodesPath = resolveWithinSwarmDir(targetSwarmDir, cfg.paths?.episodesFile || 'episodes.jsonl');
  const episodes = readEpisodesSnapshot(episodesPath, maxEpisodes);
  const worktrees = collectWorktreeSnapshot({
    repoDir: repoDir ?? repo,
    targetSwarmDir,
    nodes: status.nodes,
    episodes,
    cwd,
  });
  const worktreeByWorker = new Map(worktrees.items.map((w) => [w.worker, w]));
  const liveById = new Map(status.nodes.map((n) => [n.id, n]));

  const configuredNodes = [
    {
      ...cfg.flagship,
      role: 'flagship',
      port: cfg.flagship.callbackPort,
    },
    ...cfg.workers.map((w) => ({
      ...w,
      role: 'worker',
      port: w.peerPort,
    })),
  ];

  const fleet = configuredNodes.map((cfgNode) => {
    const liveNode = liveById.get(cfgNode.id) || null;
    const live = liveNode?.live || null;
    const online = Boolean(liveNode?.alive && liveNode?.httpReachable);
    const latestTask = live ? (live.activeTask || pickLatestTask(live.tasks)) : null;

    const activeTaskId = online ? (live?.activeTaskId ?? null) : null;
    const assignmentRev = online ? (latestTask?.assignmentRev ?? live?.assignmentRev ?? 0) : null;
    const epoch = online ? (latestTask?.epoch ?? live?.epoch ?? 0) : null;
    const hop = online ? (latestTask?.hop ?? live?.hop ?? null) : null;
    const reportSeq = online ? (latestTask?.lastReportSeq ?? live?.lastReportSeq ?? 0) : null;
    const wtEntry = worktreeByWorker.get(cfgNode.id);

    return {
      id: cfgNode.id,
      role: cfgNode.role,
      tier: cfgNode.tier ?? null,
      online,
      status: online ? 'online' : liveNode?.alive ? 'degraded' : 'offline',
      alive: Boolean(liveNode?.alive),
      httpReachable: Boolean(liveNode?.httpReachable),
      pid: liveNode?.pid ?? null,
      port: liveNode?.port ?? cfgNode.port ?? null,
      webPort: cfgNode.webPort ?? null,
      url: liveNode?.url ?? cfgNode.url ?? null,
      provider: cfgNode.provider ?? null,
      model: cfgNode.model ?? null,
      apiKeyEnv: cfgNode.apiKeyEnv ?? null,
      selfEvoMode: resolveSelfEvo(cfg, cfgNode).mode,
      nonBlocking: online && typeof live?.nonBlocking === 'boolean' ? live.nonBlocking : null,
      activeTaskId,
      assignmentRev,
      epoch,
      hop,
      reportSeq,
      fence: {
        taskId: activeTaskId,
        assignmentRev,
        epoch,
        hop,
        reportSeq,
      },
      runPhase: online ? (live?.runPhase ?? null) : null,
      allowSelfPatch: typeof live?.allowSelfPatch === 'boolean' ? live.allowSelfPatch : Boolean(cfgNode.allowSelfPatch),
      rounds: liveNode?.rounds ?? cfgNode.rounds,
      roundsSource: liveNode?.roundsSource ?? 'config',
      configuredRounds: cfgNode.rounds,
      worktreePath: live?.worktreePath ?? liveNode?.worktreePath ?? wtEntry?.worktreePath ?? null,
      idleWhileRunningMs: online ? (live?.idleWhileRunningMs ?? 0) : null,
      unreadSteerCount: online ? (live?.unreadSteerCount ?? 0) : null,
      receivedCallbacksCount: cfgNode.role === 'flagship' && online ? (live?.receivedCallbacksCount ?? 0) : null,
      error: online ? null : (liveNode?.error || 'offline'),
    };
  });

  // A single worker pair is meaningful only when every worker agrees.
  const pairs = fleet.filter((n) => n.role === 'worker').map((n) => n.rounds);
  const workerRoundsMixed = pairs.some((r) => r.soft !== pairs[0].soft || r.hard !== pairs[0].hard);
  const selfMem = await resolveSelfMemSnapshot({ cfg, targetSwarmDir, status });
  const selfEvo = readSelfEvoSummary({ selfEvoAuditPath, targetSwarmDir, cfg, cwd });
  const deviceSafety = readDeviceSafetySummary({ devicesPath, targetSwarmDir, cfg, cwd, now });

  return {
    ok: true,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    swarm: {
      swarmDir: targetSwarmDir,
      presetId: cfg.presetId,
      bindHost: cfg.bindHost,
      basePort: cfg.basePort,
      mode: status.mode,
      running: status.running,
      runningCount: status.runningCount,
      totalConfigured: status.totalConfigured,
      concurrencyLimit: cfg.concurrencyLimit,
      allowLargeFleet: Boolean(cfg.allowLargeFleet),
      workerRounds: workerRoundsMixed ? null : pairs[0],
      workerRoundsMixed,
      selfEvoConfig: cfg.selfEvo || null,
    },
    fleet,
    episodes,
    selfMem,
    worktrees,
    selfEvo,
    deviceSafety,
    rollbackHint: {
      tool: 'wse',
      package: 'cortico-world-self-evolution',
      commands: {
        changed: 'wse changed --limit 20',
        diff: 'wse diff <path-or-id>',
        undo: 'wse undo <path-or-id>',
      },
      worktreeCommands: {
        list: 'cortico-swarm worktree list',
        diff: 'cortico-swarm worktree diff',
        remove: 'cortico-swarm worktree remove --worker <id>',
      },
      note: 'Read-only projection: mutate state only via cortico-swarm CLI or wse undo.',
    },
  };
}

function sendBoardResponse(res, status, headers, body, isHead) {
  res.writeHead(status, headers);
  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}

/**
 * Start the strictly read-only, loopback-only HTTP fleet board server.
 *
 * @param {{
 *   swarmDir?: string,
 *   dir?: string,
 *   host?: string,
 *   port?: number,
 *   pollMs?: number,
 *   repoDir?: string,
 *   repo?: string,
 *   selfEvoAuditPath?: string,
 *   devicesPath?: string,
 *   now?: number | (() => number),
 *   cwd?: string,
 * }} [options]
 */
export async function startBoardServer({
  swarmDir,
  dir,
  host = DEFAULT_BOARD_HOST,
  port = DEFAULT_BOARD_PORT,
  pollMs = DEFAULT_BOARD_POLL_MS,
  repoDir,
  repo,
  selfEvoAuditPath,
  devicesPath,
  now,
  cwd = process.cwd(),
} = {}) {
  const safeHost = assertLoopbackHost(host, 'board host');
  const numericPort = Number(port);
  if (!Number.isSafeInteger(numericPort) || numericPort < 0 || numericPort > 65535) {
    throw swarmError('INVALID_ARGS', `board port must be an integer in 0..65535; got ${port}`);
  }
  const validPollMs = Number(pollMs);
  if (!Number.isSafeInteger(validPollMs) || validPollMs < 200 || validPollMs > 300_000) {
    throw swarmError('INVALID_ARGS', `board pollMs must be an integer in 200..300000; got ${pollMs}`);
  }

  const resolvedSwarmDir = resolveSwarmDir(swarmDir ?? dir, cwd);
  loadSwarmConfig(resolvedSwarmDir);

  let actualPort = numericPort;

  const server = createServer(async (req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const isHead = method === 'HEAD';

    if (method !== 'GET' && !isHead) {
      req.resume();
      sendBoardResponse(
        res,
        405,
        {
          allow: 'GET, HEAD',
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
        JSON.stringify({
          ok: false,
          error: 'METHOD_NOT_ALLOWED',
          message: 'Board server is strictly read-only; only GET and HEAD are allowed.',
        }),
        false,
      );
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${formatHostForUrl(safeHost)}:${actualPort || 80}`);

    if (reqUrl.pathname === '/healthz') {
      sendBoardResponse(
        res,
        200,
        {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
        JSON.stringify({
          ok: true,
          mode: 'read-only-board',
          host: safeHost,
          port: actualPort,
        }),
        isHead,
      );
      return;
    }

    if (reqUrl.pathname === '/api/snapshot') {
      try {
        const snapshot = await collectBoardSnapshot({
          swarmDir: resolvedSwarmDir,
          repoDir: repoDir ?? repo,
          selfEvoAuditPath,
          devicesPath,
          now,
          cwd,
        });
        sendBoardResponse(
          res,
          200,
          {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
          JSON.stringify(snapshot),
          isHead,
        );
      } catch (err) {
        const status = err?.code === 'SWARM_NOT_INITIALIZED' ? 404 : 500;
        sendBoardResponse(
          res,
          status,
          {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
          JSON.stringify({
            ok: false,
            error: err?.code || 'SNAPSHOT_ERROR',
            message: err instanceof Error ? err.message : String(err),
          }),
          isHead,
        );
      }
      return;
    }

    if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
      let snapshot = null;
      try {
        snapshot = await collectBoardSnapshot({
          swarmDir: resolvedSwarmDir,
          repoDir: repoDir ?? repo,
          selfEvoAuditPath,
          devicesPath,
          now,
          cwd,
        });
      } catch {
        snapshot = null;
      }
      const html = renderBoardHtml({ snapshot, pollMs: validPollMs });
      sendBoardResponse(
        res,
        200,
        {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': BOARD_CSP_HEADER,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        },
        html,
        isHead,
      );
      return;
    }

    sendBoardResponse(
      res,
      404,
      {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
      JSON.stringify({
        ok: false,
        error: 'NOT_FOUND',
        path: reqUrl.pathname,
      }),
      isHead,
    );
  });

  server.keepAliveTimeout = 1000;
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;

  // Ensure direct server.close() releases keep-alive sockets immediately.
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    server.closeIdleConnections?.();
    return origClose(cb);
  };

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(numericPort, safeHost, resolveListen);
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : numericPort;
  const url = `http://${formatHostForUrl(safeHost)}:${actualPort}`;

  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise((resolveClose) => {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      origClose(() => resolveClose());
    });
  };

  return {
    ok: true,
    mode: 'read-only-board',
    host: safeHost,
    port: actualPort,
    url,
    pollMs: validPollMs,
    swarmDir: resolvedSwarmDir,
    server,
    close,
  };
}
