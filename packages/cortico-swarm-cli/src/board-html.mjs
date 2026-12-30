/**
 * Escape untrusted text for safe insertion into HTML element content or attributes.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Serialize JSON safely for embedding inside a <script type="application/json"> tag.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function safeJsonForHtml(value) {
  return JSON.stringify(value ?? null)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function fmt(value, fallback = '—') {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value);
}

function fmtPhase(runPhase) {
  if (!runPhase || typeof runPhase !== 'object') return '—';
  const state = runPhase.state || 'unknown';
  return Number.isSafeInteger(runPhase.round) ? `${state} (r${runPhase.round})` : state;
}

function fmtFenceTuple(node) {
  const rev = node?.assignmentRev ?? '—';
  const epoch = node?.epoch ?? '—';
  const hop = node?.hop ?? '—';
  const seq = node?.reportSeq ?? '—';
  return `rev=${rev} · epoch=${epoch} · hop=${hop} · seq=${seq}`;
}

// Pure formatter shared by the CLI, initial page and the polling script.
// Dynamic content still goes through escapeHtml or textContent at the sink.
export function fmtRounds(rounds, source, configured) {
  if (!rounds) return '—';
  const show = (value) => value === 0 ? 'unset' : value ?? '—';
  const pair = (r) => `soft ${show(r.soft)} / hard ${show(r.hard)}`;
  const changed = configured && (configured.soft !== rounds.soft || configured.hard !== rounds.hard);
  return pair(rounds) + (source ? ` (${source})` : '') + (changed ? ` · config ${pair(configured)}` : '');
}

function statusBadgeClass(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'online' || s === 'done' || s === 'available' || s === 'pass' || s === 'configured' || s === 'clear') return 'badge ok';
  if (s === 'running' || s === 'degraded' || s === 'progress' || s === 'elevated') return 'badge warn';
  if (s === 'failed' || s === 'blocked' || s === 'cancelled' || s === 'estop' || s === 'invalid' || s.startsWith('engaged')) return 'badge err';
  return 'badge muted';
}

function formatDeviceSafetyOverview(ds) {
  const safe = ds && typeof ds === 'object' ? ds : {};
  if (!safe.configured) {
    return {
      value: 'none configured',
      sub: 'no devices.json configured · read-only',
    };
  }
  if (safe.status === 'invalid') {
    return {
      value: 'invalid config',
      sub: `source=${fmt(safe.source)} · error=${fmt(safe.error, 'invalid registry')}`,
    };
  }
  const count = safe.deviceCount ?? 0;
  const leaseLabel = safe.hasActiveElevationLease ? `active(${safe.activeElevationCount ?? 1})` : 'none';
  return {
    value: `${count} device${count === 1 ? '' : 's'}`,
    sub: `tiers=${fmt(safe.highestPerceptionTier)}/${fmt(safe.highestActuationTier)} · dryRun=${fmt(safe.dryRunStatus)} · lease=${leaseLabel} · estop=${fmt(safe.estopStatus, 'clear')}`,
  };
}

function renderSsrOverview(snapshot) {
  if (!snapshot) {
    return '<div class="cards"><div class="card"><div class="label">Snapshot</div><div class="value">Loading…</div></div></div>';
  }
  const swarm = snapshot.swarm || {};
  const episodes = snapshot.episodes || {};
  const counts = episodes.latestTaskStatusCounts || {};
  const selfMem = snapshot.selfMem || {};
  const worktrees = snapshot.worktrees || {};
  const selfEvo = snapshot.selfEvo || {};
  const rounds = swarm.workerRoundsMixed ? 'vary by node' : fmtRounds(swarm.workerRounds);
  const dsOverview = formatDeviceSafetyOverview(snapshot.deviceSafety);

  return `<div class="cards">
    <div class="card">
      <div class="label">Fleet Online</div>
      <div class="value">${escapeHtml(swarm.runningCount ?? 0)} / ${escapeHtml(swarm.totalConfigured ?? 0)}</div>
      <div class="sub">mode=${escapeHtml(fmt(swarm.mode, 'stopped'))} · host=${escapeHtml(fmt(swarm.bindHost))} · basePort=${escapeHtml(fmt(swarm.basePort))}</div>
    </div>
    <div class="card">
      <div class="label">Fleet Settings</div>
      <div class="value">Loopback Only</div>
      <div class="sub">worker allowSelfPatch=false · worker rounds ${escapeHtml(rounds)} · concurrent nodes=${escapeHtml(fmt(swarm.concurrencyLimit))}</div>
    </div>
    <div class="card">
      <div class="label">Episodes</div>
      <div class="value">${escapeHtml(episodes.count ?? 0)} events</div>
      <div class="sub">tasks=${escapeHtml(episodes.taskCount ?? 0)} · done=${escapeHtml(counts.done ?? 0)} · running=${escapeHtml(counts.running ?? 0)} · failed=${escapeHtml(counts.failed ?? 0)}</div>
    </div>
    <div class="card">
      <div class="label">Subsystems</div>
      <div class="value">mem=${escapeHtml(fmt(selfMem.status, 'unavailable'))}</div>
      <div class="sub">worktrees=${escapeHtml(worktrees.count ?? 0)} (${escapeHtml(fmt(worktrees.status, 'unavailable'))}) · self-evo=${escapeHtml(fmt(selfEvo.status, 'unavailable'))}</div>
    </div>
    <div class="card">
      <div class="label">Device Safety</div>
      <div class="value">${escapeHtml(dsOverview.value)}</div>
      <div class="sub">${escapeHtml(dsOverview.sub)}</div>
    </div>
  </div>`;
}

function renderSsrFleetRows(snapshot) {
  const fleet = Array.isArray(snapshot?.fleet) ? snapshot.fleet : [];
  if (fleet.length === 0) {
    return '<tr><td colspan="9" class="empty">No fleet nodes configured.</td></tr>';
  }
  return fleet
    .map((node) => {
      const dotClass = node.online ? 'dot online' : node.alive ? 'dot warn' : 'dot offline';
      const selfPatchText = node.allowSelfPatch ? 'true' : 'false';
      const idleText = node.idleWhileRunningMs === null || node.idleWhileRunningMs === undefined
        ? '—'
        : `${node.idleWhileRunningMs}ms / steers=${node.unreadSteerCount ?? 0}`;
      const roleModel = `${fmt(node.role)}${node.tier ? `/${node.tier}` : ''}${node.model ? ` · ${node.model}` : ''}`;
      return `<tr>
        <td><span class="${dotClass}"></span><strong>${escapeHtml(fmt(node.id))}</strong></td>
        <td>${escapeHtml(roleModel)}</td>
        <td><span class="${statusBadgeClass(node.status)}">${escapeHtml(fmt(node.status))}</span>${node.pid ? ` <span class="mono muted">pid ${escapeHtml(node.pid)}</span>` : ''}</td>
        <td class="mono">${escapeHtml(fmtPhase(node.runPhase))}${node.nonBlocking ? ' · nonBlocking' : ''}</td>
        <td class="mono">${escapeHtml(fmt(node.activeTaskId))}</td>
        <td class="mono">${escapeHtml(fmtFenceTuple(node))}</td>
        <td class="mono">selfPatch=${escapeHtml(selfPatchText)} · selfEvo=${escapeHtml(fmt(node.selfEvoMode))} · ${escapeHtml(fmtRounds(node.rounds, node.roundsSource, node.configuredRounds))}</td>
        <td class="mono">${escapeHtml(idleText)}</td>
        <td class="mono path">${escapeHtml(fmt(node.worktreePath))}</td>
      </tr>`;
    })
    .join('');
}

function renderSsrEpisodeRows(snapshot) {
  const recent = Array.isArray(snapshot?.episodes?.recent) ? snapshot.episodes.recent : [];
  if (recent.length === 0) {
    return '<tr><td colspan="8" class="empty">No episodes recorded yet in episodes.jsonl.</td></tr>';
  }
  return recent
    .map((ep) => {
      const fence = `rev=${fmt(ep.assignmentRev)} · e=${fmt(ep.epoch)} · h=${fmt(ep.hop)} · seq=${fmt(ep.reportSeq)}`;
      return `<tr>
        <td class="mono">${escapeHtml(fmt(ep.ts))}</td>
        <td class="mono">${escapeHtml(fmt(ep.event))}</td>
        <td class="mono">${escapeHtml(fmt(ep.taskId))}</td>
        <td class="mono">${escapeHtml(fmt(ep.target))}</td>
        <td><span class="${statusBadgeClass(ep.status)}">${escapeHtml(fmt(ep.status))}</span></td>
        <td class="mono">${escapeHtml(fence)}</td>
        <td>${escapeHtml(fmt(ep.goal))}</td>
        <td class="mono path">${escapeHtml(fmt(ep.workdir))}</td>
      </tr>`;
    })
    .join('');
}

function renderSsrBottomPanels(snapshot) {
  const selfMem = snapshot?.selfMem || {};
  const memStats = selfMem.stats || null;
  const worktrees = snapshot?.worktrees || {};
  const wtItems = Array.isArray(worktrees.items) ? worktrees.items : [];
  const rollback = snapshot?.rollbackHint || {};
  const commands = rollback.commands || {};
  const selfEvo = snapshot?.selfEvo || {};
  const audit = selfEvo.audit || null;

  const memEndpoint = selfMem.url ? String(selfMem.url).replace(/^https?:\/\//i, '') : '—';
  const memHtml = `<div class="panel">
    <h3>Self-Mem (<code>/v1/stats</code>)</h3>
    <div class="kv-list">
      <div><span>Status</span><span class="${statusBadgeClass(selfMem.status)}">${escapeHtml(fmt(selfMem.status, 'unavailable'))}</span></div>
      <div><span>Endpoint</span><span class="mono">${escapeHtml(memEndpoint)}</span></div>
      <div><span>Ledger Mode</span><span class="mono">${escapeHtml(fmt(selfMem.ledgerMode))}</span></div>
      <div><span>Sources / Notes</span><span class="mono">${escapeHtml(fmt(memStats?.sources))} / ${escapeHtml(fmt(memStats?.notes))}</span></div>
      <div><span>Canvas</span><span class="mono">${escapeHtml(fmt(memStats?.canvas))}</span></div>
      <div><span>Canvas Chars</span><span class="mono">${memStats?.usedChars !== null && memStats?.usedChars !== undefined ? `${escapeHtml(memStats.usedChars)} / ${escapeHtml(fmt(memStats.maxSelfChars))}` : '—'}</span></div>
    </div>
  </div>`;

  const wtListHtml = wtItems.length > 0
    ? wtItems.map((wt) => `<li class="mono">${escapeHtml(fmt(wt.worker))} · ${escapeHtml(fmt(wt.branch))}${wt.dirty ? ' (dirty)' : ''} · ${escapeHtml(fmt(wt.worktreePath))}</li>`).join('')
    : '<li class="muted">No active worktrees (unavailable or none created).</li>';

  const wtHtml = `<div class="panel">
    <h3>Worktrees &amp; <code>wse undo</code> Rollback</h3>
    <ul class="clean-list">${wtListHtml}</ul>
    <div class="cmd-box mono">
      <div>${escapeHtml(fmt(commands.changed, 'wse changed --limit 20'))}</div>
      <div>${escapeHtml(fmt(commands.diff, 'wse diff <path-or-id>'))}</div>
      <div>${escapeHtml(fmt(commands.undo, 'wse undo <path-or-id>'))}</div>
    </div>
  </div>`;

  const evoCfg = selfEvo.config || {};
  const evoOverview = audit?.overview || null;
  const evoGravity = audit?.shellGravity || null;
  const evoTok = audit?.tokenOverhead || null;
  const evoHtml = `<div class="panel">
    <h3>Self-Evo Telemetry</h3>
    <div class="kv-list">
      <div><span>Audit Summary</span><span class="${statusBadgeClass(selfEvo.status)}">${escapeHtml(fmt(selfEvo.status, 'unavailable'))}</span></div>
      <div><span>Default modes (Flagship / Worker)</span><span class="mono">${evoCfg.enabled === false ? 'off' : escapeHtml(`${fmt(evoCfg.flagshipMode)} / ${fmt(evoCfg.workerMode)}`)}</span></div>
      <div><span>Hint budget (Tokens per session / Cards per round)</span><span class="mono">${escapeHtml(evoCfg.maxTokensPerSession === null ? 'unset' : fmt(evoCfg.maxTokensPerSession))} / ${escapeHtml(fmt(evoCfg.maxCardsPerRound))}</span></div>
      <div><span>Calls / Failed</span><span class="mono">${evoOverview ? `${escapeHtml(fmt(evoOverview.totalCallsScanned))} / ${escapeHtml(fmt(evoOverview.failedCallsObserved))}` : 'unavailable'}</span></div>
      <div><span>Shell Gravity Calls</span><span class="mono">${evoGravity ? escapeHtml(fmt(evoGravity.calls)) : 'unavailable'}</span></div>
      <div><span>Net Reflex Token Delta</span><span class="mono">${evoTok ? `${escapeHtml(fmt(evoTok.netTokensSaved))} (${escapeHtml(fmt(evoTok.netTokenReductionPct))}%)` : 'unavailable'}</span></div>
    </div>
  </div>`;

  const ds = snapshot?.deviceSafety || {};
  const dsConfigured = Boolean(ds.configured);
  const dsStatus = fmt(ds.status, 'none configured');
  const dsDevices = Array.isArray(ds.devices) ? ds.devices : [];
  const dsLeaseText = dsConfigured
    ? (ds.hasActiveElevationLease
        ? `active (${ds.activeElevationCount ?? 1})${ds.nextElevationExpiresAt ? ` · exp=${ds.nextElevationExpiresAt}` : ''}`
        : 'none')
    : '—';
  const dsTiersText = dsConfigured && ds.highestPerceptionTier
    ? `${fmt(ds.highestPerceptionTier)} / ${fmt(ds.highestActuationTier)}`
    : '—';
  const dsDeviceListHtml = dsDevices.length > 0
    ? `<ul class="clean-list">${dsDevices.map((d) => `<li class="mono">${escapeHtml(fmt(d.deviceId))} · ${escapeHtml(fmt(d.platform))} · ${escapeHtml(fmt(d.perceptionTier))}/${escapeHtml(fmt(d.actuationTier))} · dryRun=${escapeHtml(d.dryRun ? 'true' : 'false')}${d.estop ? ' · ESTOP' : ''}${d.elevationActive ? ' · elevated' : ''}</li>`).join('')}</ul>`
    : '';

  const dsHtml = `<div class="panel">
    <h3>Device Safety (Read-Only)</h3>
    <div class="kv-list">
      <div><span>Registry</span><span><span class="${statusBadgeClass(dsStatus)}">${escapeHtml(dsStatus)}</span>${ds.source ? ` <span class="mono muted">${escapeHtml(ds.source)}</span>` : ''}</span></div>
      <div><span>Devices</span><span class="mono">${escapeHtml(dsConfigured ? `${ds.deviceCount ?? 0} (${ds.onlineCount ?? 0} online)` : 'none configured')}</span></div>
      <div><span>Max Tiers (Perception / Actuation)</span><span class="mono">${escapeHtml(dsTiersText)}</span></div>
      <div><span>dryRun Posture</span><span class="mono">${escapeHtml(dsConfigured ? fmt(ds.dryRunStatus) : '—')}</span></div>
      <div><span>Active Elevation Lease</span><span class="mono">${escapeHtml(dsLeaseText)}</span></div>
      <div><span>E-Stop State</span><span class="${statusBadgeClass(dsConfigured ? fmt(ds.estopStatus, 'clear') : 'none configured')}">${escapeHtml(dsConfigured ? fmt(ds.estopStatus, 'clear') : 'none configured')}</span></div>
      ${ds.error ? `<div><span>Error</span><span class="mono">${escapeHtml(ds.error)}</span></div>` : ''}
    </div>
    ${dsDeviceListHtml}
  </div>`;

  return `<div class="panels-3">${memHtml}${wtHtml}${evoHtml}${dsHtml}</div>`;
}

/**
 * Render a zero-external-link, XSS-safe single-page HTML board view.
 *
 * @param {{ snapshot?: object | null, pollMs?: number }} [options]
 * @returns {string}
 */
export function renderBoardHtml({ snapshot = null, pollMs = 2000 } = {}) {
  const safePollMs = Number.isSafeInteger(pollMs) && pollMs >= 200 ? pollMs : 2000;
  const presetLabel = snapshot?.swarm?.presetId ? `${snapshot.swarm.presetId}` : 'cortico-swarm';
  const updatedAt = snapshot?.generatedAt || '—';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Cortico Swarm Bridge — Read-Only Board</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f8fa;
      --surface: #ffffff;
      --surface-alt: #f0f3f6;
      --border: #d0d7de;
      --text: #1f2328;
      --muted: #656d76;
      --accent: #0969da;
      --ok-bg: #dafbe1;
      --ok-fg: #116329;
      --warn-bg: #fff8c5;
      --warn-fg: #7d4e00;
      --err-bg: #ffebe9;
      --err-fg: #a40e26;
      --muted-bg: #eaeef2;
      --muted-fg: #57606a;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --surface-alt: #1f2630;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #58a6ff;
        --ok-bg: rgba(46, 160, 67, 0.2);
        --ok-fg: #56d364;
        --warn-bg: rgba(210, 153, 34, 0.2);
        --warn-fg: #e3b341;
        --err-bg: rgba(248, 81, 73, 0.2);
        --err-fg: #ff7b72;
        --muted-bg: rgba(110, 118, 129, 0.2);
        --muted-fg: #9da7b3;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      background: var(--bg);
      color: var(--text);
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.45;
    }
    .container { max-width: 1360px; margin: 0 auto; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; }
    .muted { color: var(--muted); }
    .path { max-width: 260px; overflow-wrap: anywhere; }
    header.topbar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
    }
    .title-group h1 { margin: 0; font-size: 20px; display: inline-flex; align-items: center; gap: 10px; }
    .pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--surface-alt);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    button {
      cursor: pointer;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      border-radius: 6px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
    }
    button:hover { border-color: var(--accent); }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .card, .panel, .section-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px;
    }
    .card .label { font-size: 12px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }
    .card .value { font-size: 22px; font-weight: 700; margin: 4px 0; font-variant-numeric: tabular-nums; }
    .card .sub { font-size: 12px; color: var(--muted); }
    .section-box { margin-bottom: 18px; overflow-x: auto; }
    .section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; gap: 8px; flex-wrap: wrap; }
    .section-head h2 { margin: 0; font-size: 15px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-top: 1px solid var(--border); vertical-align: top; }
    th { border-top: none; color: var(--muted); font-size: 12px; font-weight: 600; white-space: nowrap; }
    td.empty { text-align: center; color: var(--muted); padding: 18px; }
    .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 7px; vertical-align: middle; }
    .dot.online { background: #2da44e; }
    .dot.warn { background: #d29922; }
    .dot.offline { background: #8b949e; }
    .badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge.warn { background: var(--warn-bg); color: var(--warn-fg); }
    .badge.err { background: var(--err-bg); color: var(--err-fg); }
    .badge.muted { background: var(--muted-bg); color: var(--muted-fg); }
    .panels-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 12px; }
    .panel h3 { margin: 0 0 10px 0; font-size: 14px; }
    .kv-list { display: flex; flex-direction: column; gap: 6px; }
    .kv-list > div { display: flex; justify-content: space-between; gap: 8px; border-bottom: 1px dashed var(--border); padding-bottom: 4px; }
    .kv-list > div:last-child { border-bottom: none; }
    .clean-list { margin: 0 0 10px 0; padding-left: 16px; font-size: 12px; }
    .cmd-box { background: var(--surface-alt); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; line-height: 1.6; }
    .error-banner {
      display: none;
      margin-bottom: 12px;
      padding: 8px 12px;
      border-radius: 6px;
      background: var(--err-bg);
      color: var(--err-fg);
      font-size: 12px;
      font-weight: 600;
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="title-group">
        <h1>Cortico Swarm Bridge <span class="pill">READ-ONLY PROJECTION</span></h1>
        <div class="muted mono" id="subtitle">${escapeHtml(presetLabel)} · poll=${escapeHtml(safePollMs)}ms · updated=<span id="updated-at">${escapeHtml(updatedAt)}</span></div>
      </div>
      <div class="controls">
        <span class="pill" id="poll-status">Polling: Active (${escapeHtml(safePollMs)}ms)</span>
        <button type="button" id="btn-toggle-poll">Pause Polling</button>
        <button type="button" id="btn-refresh">Refresh Now</button>
      </div>
    </header>

    <div class="error-banner" id="error-banner"></div>

    <section id="overview-root">${renderSsrOverview(snapshot)}</section>

    <section class="section-box">
      <div class="section-head">
        <h2>Node Status Matrix</h2>
        <span class="muted mono" id="fleet-meta">4-tuple fence: (assignmentRev, epoch, hop, reportSeq)</span>
      </div>
      <table>
        <thead>
          <tr>
            <th>Node</th>
            <th>Role / Model</th>
            <th>Status</th>
            <th>Run Phase</th>
            <th>Active Task</th>
            <th>Commit Fence</th>
            <th>Settings &amp; Rounds</th>
            <th>Idle / Steers</th>
            <th>Worktree</th>
          </tr>
        </thead>
        <tbody id="fleet-body">${renderSsrFleetRows(snapshot)}</tbody>
      </table>
    </section>

    <section class="section-box">
      <div class="section-head">
        <h2>Recent Episodes</h2>
        <span class="muted mono" id="episodes-meta">append-only episodes.jsonl</span>
      </div>
      <table>
        <thead>
          <tr>
            <th>Timestamp</th>
            <th>Event</th>
            <th>Task ID</th>
            <th>Target</th>
            <th>Status</th>
            <th>Fence</th>
            <th>Goal</th>
            <th>Workdir</th>
          </tr>
        </thead>
        <tbody id="episodes-body">${renderSsrEpisodeRows(snapshot)}</tbody>
      </table>
    </section>

    <section id="bottom-root">${renderSsrBottomPanels(snapshot)}</section>
  </div>

  <script>
    (function () {
      var pollMs = ${safePollMs};
      var fmtRounds = ${fmtRounds.toString()};
      var polling = true;
      var timerId = null;

      var overviewRoot = document.getElementById('overview-root');
      var fleetBody = document.getElementById('fleet-body');
      var episodesBody = document.getElementById('episodes-body');
      var bottomRoot = document.getElementById('bottom-root');
      var updatedAtEl = document.getElementById('updated-at');
      var pollStatusEl = document.getElementById('poll-status');
      var toggleBtn = document.getElementById('btn-toggle-poll');
      var refreshBtn = document.getElementById('btn-refresh');
      var errorBanner = document.getElementById('error-banner');

      function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function fmtVal(val, fallback) {
        if (val === null || val === undefined || val === '') return fallback === undefined ? '—' : fallback;
        return String(val);
      }

      function badgeClass(status) {
        var s = String(status || '').toLowerCase();
        if (s === 'online' || s === 'done' || s === 'available' || s === 'pass' || s === 'configured' || s === 'clear') return 'badge ok';
        if (s === 'running' || s === 'degraded' || s === 'progress' || s === 'elevated') return 'badge warn';
        if (s === 'failed' || s === 'blocked' || s === 'cancelled' || s === 'estop' || s === 'invalid' || s.indexOf('engaged') === 0) return 'badge err';
        return 'badge muted';
      }

      function makeCard(label, value, sub) {
        var card = el('div', 'card');
        card.appendChild(el('div', 'label', label));
        card.appendChild(el('div', 'value', value));
        card.appendChild(el('div', 'sub', sub));
        return card;
      }

      function makeKvRow(label, valueNodeOrText, mono) {
        var row = el('div');
        row.appendChild(el('span', null, label));
        if (typeof valueNodeOrText === 'object' && valueNodeOrText !== null && valueNodeOrText.nodeType) {
          row.appendChild(valueNodeOrText);
        } else {
          row.appendChild(el('span', mono ? 'mono' : null, fmtVal(valueNodeOrText)));
        }
        return row;
      }

      function renderSnapshot(snap) {
        if (!snap || typeof snap !== 'object') return;
        updatedAtEl.textContent = fmtVal(snap.generatedAt);

        var swarm = snap.swarm || {};
        var episodes = snap.episodes || {};
        var counts = episodes.latestTaskStatusCounts || {};
        var selfMem = snap.selfMem || {};
        var worktrees = snap.worktrees || {};
        var selfEvo = snap.selfEvo || {};
        var rounds = swarm.workerRoundsMixed ? 'vary by node' : fmtRounds(swarm.workerRounds);

        var cardsWrap = el('div', 'cards');
        cardsWrap.appendChild(makeCard(
          'Fleet Online',
          fmtVal(swarm.runningCount, '0') + ' / ' + fmtVal(swarm.totalConfigured, '0'),
          'mode=' + fmtVal(swarm.mode, 'stopped') + ' · host=' + fmtVal(swarm.bindHost) + ' · basePort=' + fmtVal(swarm.basePort)
        ));
        cardsWrap.appendChild(makeCard(
          'Fleet Settings',
          'Loopback Only',
          'worker allowSelfPatch=false · worker rounds ' + rounds + ' · concurrent nodes=' + fmtVal(swarm.concurrencyLimit)
        ));
        cardsWrap.appendChild(makeCard(
          'Episodes',
          fmtVal(episodes.count, '0') + ' events',
          'tasks=' + fmtVal(episodes.taskCount, '0') + ' · done=' + fmtVal(counts.done, '0') + ' · running=' + fmtVal(counts.running, '0') + ' · failed=' + fmtVal(counts.failed, '0')
        ));
        cardsWrap.appendChild(makeCard(
          'Subsystems',
          'mem=' + fmtVal(selfMem.status, 'unavailable'),
          'worktrees=' + fmtVal(worktrees.count, '0') + ' (' + fmtVal(worktrees.status, 'unavailable') + ') · self-evo=' + fmtVal(selfEvo.status, 'unavailable')
        ));
        var ds = snap.deviceSafety || {};
        var dsConfigured = Boolean(ds.configured);
        var dsCardVal = !dsConfigured
          ? 'none configured'
          : (ds.status === 'invalid'
              ? 'invalid config'
              : (fmtVal(ds.deviceCount, '0') + ' device' + ((ds.deviceCount || 0) === 1 ? '' : 's')));
        var dsLeaseCard = ds.hasActiveElevationLease ? ('active(' + fmtVal(ds.activeElevationCount, '1') + ')') : 'none';
        var dsCardSub = !dsConfigured
          ? 'no devices.json configured · read-only'
          : (ds.status === 'invalid'
              ? ('source=' + fmtVal(ds.source) + ' · error=' + fmtVal(ds.error, 'invalid registry'))
              : ('tiers=' + fmtVal(ds.highestPerceptionTier) + '/' + fmtVal(ds.highestActuationTier) + ' · dryRun=' + fmtVal(ds.dryRunStatus) + ' · lease=' + dsLeaseCard + ' · estop=' + fmtVal(ds.estopStatus, 'clear')));
        cardsWrap.appendChild(makeCard('Device Safety', dsCardVal, dsCardSub));
        overviewRoot.replaceChildren(cardsWrap);

        var fleet = Array.isArray(snap.fleet) ? snap.fleet : [];
        if (fleet.length === 0) {
          var emptyRow = el('tr');
          var emptyCell = el('td', 'empty', 'No fleet nodes configured.');
          emptyCell.colSpan = 9;
          emptyRow.appendChild(emptyCell);
          fleetBody.replaceChildren(emptyRow);
        } else {
          var fleetRows = fleet.map(function (node) {
            var tr = el('tr');

            var tdNode = el('td');
            tdNode.appendChild(el('span', node.online ? 'dot online' : (node.alive ? 'dot warn' : 'dot offline')));
            tdNode.appendChild(el('strong', null, fmtVal(node.id)));
            tr.appendChild(tdNode);

            var roleText = fmtVal(node.role) + (node.tier ? '/' + node.tier : '') + (node.model ? ' · ' + node.model : '');
            tr.appendChild(el('td', null, roleText));

            var tdStatus = el('td');
            tdStatus.appendChild(el('span', badgeClass(node.status), fmtVal(node.status)));
            if (node.pid) {
              tdStatus.appendChild(el('span', 'mono muted', ' pid ' + node.pid));
            }
            tr.appendChild(tdStatus);

            var phaseStr = node.runPhase && typeof node.runPhase === 'object'
              ? (fmtVal(node.runPhase.state, 'unknown') + (Number.isInteger(node.runPhase.round) ? ' (r' + node.runPhase.round + ')' : ''))
              : '—';
            if (node.nonBlocking) phaseStr += ' · nonBlocking';
            tr.appendChild(el('td', 'mono', phaseStr));

            tr.appendChild(el('td', 'mono', fmtVal(node.activeTaskId)));

            var fenceStr = 'rev=' + fmtVal(node.assignmentRev) + ' · epoch=' + fmtVal(node.epoch) + ' · hop=' + fmtVal(node.hop) + ' · seq=' + fmtVal(node.reportSeq);
            tr.appendChild(el('td', 'mono', fenceStr));

            var roundStr = fmtRounds(node.rounds, node.roundsSource, node.configuredRounds);
            tr.appendChild(el('td', 'mono', 'selfPatch=' + (node.allowSelfPatch ? 'true' : 'false') + ' · selfEvo=' + fmtVal(node.selfEvoMode) + ' · ' + roundStr));

            var idleStr = (node.idleWhileRunningMs === null || node.idleWhileRunningMs === undefined)
              ? '—'
              : (node.idleWhileRunningMs + 'ms / steers=' + fmtVal(node.unreadSteerCount, '0'));
            tr.appendChild(el('td', 'mono', idleStr));

            tr.appendChild(el('td', 'mono path', fmtVal(node.worktreePath)));
            return tr;
          });
          fleetBody.replaceChildren.apply(fleetBody, fleetRows);
        }

        var recent = Array.isArray(episodes.recent) ? episodes.recent : [];
        if (recent.length === 0) {
          var epEmptyRow = el('tr');
          var epEmptyCell = el('td', 'empty', 'No episodes recorded yet in episodes.jsonl.');
          epEmptyCell.colSpan = 8;
          epEmptyRow.appendChild(epEmptyCell);
          episodesBody.replaceChildren(epEmptyRow);
        } else {
          var epRows = recent.map(function (ep) {
            var tr = el('tr');
            tr.appendChild(el('td', 'mono', fmtVal(ep.ts)));
            tr.appendChild(el('td', 'mono', fmtVal(ep.event)));
            tr.appendChild(el('td', 'mono', fmtVal(ep.taskId)));
            tr.appendChild(el('td', 'mono', fmtVal(ep.target)));
            var tdStat = el('td');
            tdStat.appendChild(el('span', badgeClass(ep.status), fmtVal(ep.status)));
            tr.appendChild(tdStat);
            tr.appendChild(el('td', 'mono', 'rev=' + fmtVal(ep.assignmentRev) + ' · e=' + fmtVal(ep.epoch) + ' · h=' + fmtVal(ep.hop) + ' · seq=' + fmtVal(ep.reportSeq)));
            tr.appendChild(el('td', null, fmtVal(ep.goal)));
            tr.appendChild(el('td', 'mono path', fmtVal(ep.workdir)));
            return tr;
          });
          episodesBody.replaceChildren.apply(episodesBody, epRows);
        }

        var panelsWrap = el('div', 'panels-3');

        var memPanel = el('div', 'panel');
        var memH3 = el('h3', null, 'Self-Mem (/v1/stats)');
        memPanel.appendChild(memH3);
        var memKv = el('div', 'kv-list');
        var memStats = selfMem.stats || null;
        memKv.appendChild(makeKvRow('Status', el('span', badgeClass(selfMem.status), fmtVal(selfMem.status, 'unavailable'))));
        memKv.appendChild(makeKvRow('Endpoint', fmtVal(selfMem.url), true));
        memKv.appendChild(makeKvRow('Ledger Mode', fmtVal(selfMem.ledgerMode), true));
        memKv.appendChild(makeKvRow('Sources / Notes', fmtVal(memStats && memStats.sources) + ' / ' + fmtVal(memStats && memStats.notes), true));
        memKv.appendChild(makeKvRow('Canvas', fmtVal(memStats && memStats.canvas), true));
        memKv.appendChild(makeKvRow('Canvas Chars', memStats && memStats.usedChars !== null && memStats.usedChars !== undefined ? (memStats.usedChars + ' / ' + fmtVal(memStats.maxSelfChars)) : '—', true));
        memPanel.appendChild(memKv);
        panelsWrap.appendChild(memPanel);

        var wtPanel = el('div', 'panel');
        wtPanel.appendChild(el('h3', null, 'Worktrees & wse undo Rollback'));
        var wtUl = el('ul', 'clean-list');
        var wtItems = Array.isArray(worktrees.items) ? worktrees.items : [];
        if (wtItems.length === 0) {
          wtUl.appendChild(el('li', 'muted', 'No active worktrees (unavailable or none created).'));
        } else {
          wtItems.forEach(function (wt) {
            wtUl.appendChild(el('li', 'mono', fmtVal(wt.worker) + ' · ' + fmtVal(wt.branch) + (wt.dirty ? ' (dirty)' : '') + ' · ' + fmtVal(wt.worktreePath)));
          });
        }
        wtPanel.appendChild(wtUl);
        var cmdBox = el('div', 'cmd-box mono');
        var cmds = (snap.rollbackHint && snap.rollbackHint.commands) || {};
        cmdBox.appendChild(el('div', null, fmtVal(cmds.changed, 'wse changed --limit 20')));
        cmdBox.appendChild(el('div', null, fmtVal(cmds.diff, 'wse diff <path-or-id>')));
        cmdBox.appendChild(el('div', null, fmtVal(cmds.undo, 'wse undo <path-or-id>')));
        wtPanel.appendChild(cmdBox);
        panelsWrap.appendChild(wtPanel);

        var evoPanel = el('div', 'panel');
        evoPanel.appendChild(el('h3', null, 'Self-Evo Telemetry'));
        var evoKv = el('div', 'kv-list');
        var evoCfg = selfEvo.config || {};
        var audit = selfEvo.audit || null;
        var evoOverview = audit && audit.overview;
        var evoGravity = audit && audit.shellGravity;
        var evoTok = audit && audit.tokenOverhead;
        evoKv.appendChild(makeKvRow('Audit Summary', el('span', badgeClass(selfEvo.status), fmtVal(selfEvo.status, 'unavailable'))));
        evoKv.appendChild(makeKvRow('Default modes (Flagship / Worker)', evoCfg.enabled === false ? 'off' : fmtVal(evoCfg.flagshipMode) + ' / ' + fmtVal(evoCfg.workerMode), true));
        evoKv.appendChild(makeKvRow('Hint budget (Tokens per session / Cards per round)', (evoCfg.maxTokensPerSession === null ? 'unset' : fmtVal(evoCfg.maxTokensPerSession)) + ' / ' + fmtVal(evoCfg.maxCardsPerRound), true));
        evoKv.appendChild(makeKvRow('Calls / Failed', evoOverview ? (fmtVal(evoOverview.totalCallsScanned) + ' / ' + fmtVal(evoOverview.failedCallsObserved)) : 'unavailable', true));
        evoKv.appendChild(makeKvRow('Shell Gravity Calls', evoGravity ? fmtVal(evoGravity.calls) : 'unavailable', true));
        evoKv.appendChild(makeKvRow('Net Reflex Token Delta', evoTok ? (fmtVal(evoTok.netTokensSaved) + ' (' + fmtVal(evoTok.netTokenReductionPct) + '%)') : 'unavailable', true));
        evoPanel.appendChild(evoKv);
        panelsWrap.appendChild(evoPanel);

        var dsPanel = el('div', 'panel');
        dsPanel.appendChild(el('h3', null, 'Device Safety (Read-Only)'));
        var dsKv = el('div', 'kv-list');
        var dsStatus = fmtVal(ds.status, 'none configured');
        var dsRegWrap = el('span');
        dsRegWrap.appendChild(el('span', badgeClass(dsStatus), dsStatus));
        if (ds.source) {
          dsRegWrap.appendChild(el('span', 'mono muted', ' ' + ds.source));
        }
        dsKv.appendChild(makeKvRow('Registry', dsRegWrap));
        dsKv.appendChild(makeKvRow('Devices', dsConfigured ? (fmtVal(ds.deviceCount, '0') + ' (' + fmtVal(ds.onlineCount, '0') + ' online)') : 'none configured', true));
        dsKv.appendChild(makeKvRow('Max Tiers (Perception / Actuation)', dsConfigured && ds.highestPerceptionTier ? (fmtVal(ds.highestPerceptionTier) + ' / ' + fmtVal(ds.highestActuationTier)) : '—', true));
        dsKv.appendChild(makeKvRow('dryRun Posture', dsConfigured ? fmtVal(ds.dryRunStatus) : '—', true));
        var dsLeaseStr = dsConfigured
          ? (ds.hasActiveElevationLease ? ('active (' + fmtVal(ds.activeElevationCount, '1') + ')' + (ds.nextElevationExpiresAt ? (' · exp=' + ds.nextElevationExpiresAt) : '')) : 'none')
          : '—';
        dsKv.appendChild(makeKvRow('Active Elevation Lease', dsLeaseStr, true));
        var dsEstopStr = dsConfigured ? fmtVal(ds.estopStatus, 'clear') : 'none configured';
        dsKv.appendChild(makeKvRow('E-Stop State', el('span', badgeClass(dsEstopStr), dsEstopStr)));
        if (ds.error) {
          dsKv.appendChild(makeKvRow('Error', fmtVal(ds.error), true));
        }
        dsPanel.appendChild(dsKv);
        var dsList = Array.isArray(ds.devices) ? ds.devices : [];
        if (dsList.length > 0) {
          var dsUl = el('ul', 'clean-list');
          dsList.forEach(function (d) {
            var line = fmtVal(d.deviceId) + ' · ' + fmtVal(d.platform) + ' · ' + fmtVal(d.perceptionTier) + '/' + fmtVal(d.actuationTier) + ' · dryRun=' + (d.dryRun ? 'true' : 'false');
            if (d.estop) line += ' · ESTOP';
            if (d.elevationActive) line += ' · elevated';
            dsUl.appendChild(el('li', 'mono', line));
          });
          dsPanel.appendChild(dsUl);
        }
        panelsWrap.appendChild(dsPanel);

        bottomRoot.replaceChildren(panelsWrap);
      }

      async function fetchAndRender() {
        try {
          var res = await fetch('/api/snapshot', { cache: 'no-store' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          var data = await res.json();
          errorBanner.style.display = 'none';
          errorBanner.textContent = '';
          renderSnapshot(data);
        } catch (err) {
          errorBanner.style.display = 'block';
          errorBanner.textContent = 'Snapshot poll error: ' + (err && err.message ? err.message : String(err));
        }
      }

      function scheduleNext() {
        if (timerId) clearTimeout(timerId);
        if (!polling) return;
        timerId = setTimeout(async function () {
          await fetchAndRender();
          scheduleNext();
        }, pollMs);
      }

      toggleBtn.addEventListener('click', function () {
        polling = !polling;
        if (polling) {
          toggleBtn.textContent = 'Pause Polling';
          pollStatusEl.textContent = 'Polling: Active (' + pollMs + 'ms)';
          fetchAndRender().then(scheduleNext);
        } else {
          if (timerId) clearTimeout(timerId);
          timerId = null;
          toggleBtn.textContent = 'Resume Polling';
          pollStatusEl.textContent = 'Polling: Paused';
        }
      });

      refreshBtn.addEventListener('click', function () {
        fetchAndRender();
      });

      scheduleNext();
    })();
  </script>
</body>
</html>
`;
}
