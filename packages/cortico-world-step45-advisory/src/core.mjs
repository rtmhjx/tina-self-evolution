/**
 * Step 4/5 offline core for Cortico World API 6.
 * Public-safe defaults: read-only, no shell/network/deploy adapters, no raw receipt echo.
 * No label regex lock, no 64-char hex digest lock, optional thresholds, non-negative numbers.
 */

export const BRIEF_TASKS = Object.freeze({
  repair: 'break repeated errors',
  duplicate: 'reuse unchanged reads',
  empty: 'wait on running job',
  failure: 'classify failures',
});

export const ROUTE_ADVICE = Object.freeze({
  probe: 'record-result',
  syntax: 'check-source',
  timeout: 'query-job',
  cwd: 'check-directory',
  dependency: 'check-environment',
  python: 'inspect-exception',
  precheck: 'revise-input',
  'edit-mismatch': 'reread-anchors',
  'arg-error': 'check-schema',
});

const CLASSIFY_PATTERNS = [
  ['precheck', /INVALID_URL_TOKEN|WORKSPACE_INPUT_REWRITTEN/i],
  ['syntax', /SyntaxError|syntax\s+error|ParserError|IndentationError/i],
  ['dependency', /ModuleNotFoundError|command\s+not\s+found|Cannot\s+find\s+module/i],
  ['edit-mismatch', /WORKSPACE_EDIT_(?:NOT_FOUND|ANCHOR_MISMATCH)/i],
  ['arg-error', /text must be a string|set 需要 section|Use a declared action and a stable intention id|pass either script or command/i],
  ['cwd', /WORKSPACE_NOT_FOUND|FileNotFoundError|No\s+such\s+file\s+or\s+directory|ENOENT/i],
  ['timeout', /timed?\s*out|deadline\s+exceeded/i],
  ['python', /Traceback\s*\(most\s+recent\s+call\s+last\)/i],
];

const HARD_ERROR_RE = /(?:traceback|syntaxerror|syntax\s+error|invalid\s+syntax|unexpected\s+token|no\s+such\s+file|command\s+not\s+found|permission\s+denied|filenotfounderror|assertionerror|indentationerror|modulenotfounderror)/i;

export function isNonNegNum(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

/** Return a fixed failure category without echoing raw receipt text. */
export function classifyReceipt(receipt) {
  const text = String(receipt ?? '');
  if (!text) return 'other';
  for (const [code, pattern] of CLASSIFY_PATTERNS) {
    if (pattern.test(text)) return code;
  }
  if (HARD_ERROR_RE.test(text)) return 'hard-error';
  return 'other';
}

/** Build a compact candidate improvement brief; return null on empty window. */
export function buildBriefFromStats(stats) {
  if (!stats || typeof stats !== 'object') {
    throw new TypeError('invalid snapshot');
  }
  const metrics = {
    repair: stats.repairLoop?.callsInLoops,
    duplicate: stats.waste?.duplicateCalls,
    empty: stats.waste?.emptyTail0bCount,
    failure: stats.summary?.realFailedCalls,
  };
  const calls = stats.summary?.totalCalls;
  if (!isNonNegNum(calls) || Object.values(metrics).some((v) => !isNonNegNum(v))) {
    throw new TypeError('invalid snapshot');
  }
  let topic = 'repair';
  for (const key of Object.keys(metrics)) {
    if (metrics[key] > metrics[topic]) topic = key;
  }
  if (!metrics[topic]) return null;
  return {
    topic,
    evidence: metrics,
    calls,
    task: BRIEF_TASKS[topic],
    prediction: 'lower topic rate without increasing real failure rate',
  };
}

/** Pure read-only routing advice for chronological events of one job; never blocks writes. */
export function routeAdvice(events = []) {
  if (!Array.isArray(events)) {
    throw new TypeError('events must be an array');
  }
  let streak = 0;
  let prev = '';
  let action = 'idle';
  let lastCategory = null;
  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      throw new TypeError('event must be an object');
    }
    const tool = String(ev.tool ?? '');
    // Accept stable labels, never return a caller-supplied error string verbatim.
    let code = '';
    if (ev.failed !== false && ev.ok !== true) {
      if (typeof ev.error === 'string' && Object.hasOwn(ROUTE_ADVICE, ev.error)) {
        code = ev.error;
      } else if (ev.error === 'hard-error' || ev.error === 'other') {
        code = ev.error;
      } else if (ev.error || ev.receipt || ev.failed || ev.ok === false) {
        const label = classifyReceipt([ev.error, ev.receipt].filter(v => typeof v === 'string').join(' '));
        if (label !== 'other' || ev.error || ev.failed || ev.ok === false || /^RUN exit=[1-9]/.test(String(ev.receipt))) {
          code = label;
        }
      }
    }
    lastCategory = code || null;
    const key = `${tool}\0${code}`;
    streak = code ? (key === prev ? streak + 1 : 1) : 0;
    prev = key;
    if (ev.cancelled) {
      action = 'stop';
      break;
    }
    if (streak >= 3) {
      action = 'stop-and-diagnose';
    } else if (code && (tool === 'workspace_run' || tool === 'workspace_read' || tool === 'workspace_edit' || tool === 'workspace_write' || tool === 'workspace_search')) {
      action = ROUTE_ADVICE[code] ?? 'inspect-failure';
    } else if (tool === 'workspace_job' && ev.empty && ev.running) {
      action = 'wait';
    } else if (ev.duplicate && (tool === 'workspace_write' || tool === 'workspace_edit')) {
      action = 'verify-postimage';
    } else if (ev.duplicate && tool === 'workspace_read' && ev.sameVersion) {
      action = 'reuse';
    } else {
      action = 'continue';
    }
  }
  return {
    action,
    advisoryOnly: true,
    blocking: false,
    streak,
    category: lastCategory,
  };
}

/**
 * Step 4/5 measurement gate.
 * Preserves real safety floor: non-empty task/digest/topic, ratio bounds, human request-review gate.
 * Drops format locks: accepts any non-empty digest ref and non-negative finite numbers.
 */
export function evaluateMeasure({
  taskId,
  digest,
  topic,
  baseCalls,
  baseHits,
  baseFailures,
  calls,
  hours,
  hits,
  failures,
  minCalls = 1000,
  minHours = 24,
} = {}) {
  const cleanTask = String(taskId ?? '').trim();
  const cleanDigest = String(digest ?? '').trim();
  const cleanTopic = String(topic ?? '').trim();
  if (!cleanTask) throw new TypeError('task required');
  if (!cleanDigest) throw new TypeError('candidate digest required');
  if (!cleanTopic) throw new TypeError('topic required');

  const nums = [baseCalls, baseHits, baseFailures, calls, hours, hits, failures, minCalls, minHours];
  if (nums.some((x) => !isNonNegNum(x))) {
    throw new TypeError('invalid counts');
  }
  if (Math.max(hits, failures) > calls || Math.max(baseHits, baseFailures) > baseCalls) {
    throw new TypeError('invalid counts');
  }

  const insufficient = baseCalls === 0 || calls === 0 || (calls < minCalls && hours < minHours);
  let phase;
  let improved = null;
  let safe = null;
  if (insufficient) {
    phase = 'observe';
  } else {
    improved = hits / calls < baseHits / baseCalls;
    safe = failures / calls <= baseFailures / baseCalls;
    phase = improved && safe ? 'request-review' : 'withdraw';
  }

  return {
    ok: true,
    taskId: cleanTask,
    digest: cleanDigest,
    topic: cleanTopic,
    phase,
    decision: insufficient ? 'insufficient_sample' : phase,
    requiresHumanReview: phase === 'request-review',
    improved,
    safe,
    sample: { calls, hours, hits, failures },
    baseline: { calls: baseCalls, hits: baseHits, failures: baseFailures },
    thresholds: { minCalls, minHours },
  };
}
