import { isFailedReceipt, scoreEvidence, sourceOf } from './evidence.mjs';

export { isFailedReceipt, scoreEvidence };

export const BRIEF_TASKS = Object.freeze({
  repair: 'calls in repair loops',
  duplicate: 'duplicate calls',
  empty: 'empty job tails',
  failure: 'reported execution failures',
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

export const CATEGORY_CODES = new Set([
  'edit-mismatch',
  'arg-error',
  'probe',
  'precheck',
  'syntax',
  'dependency',
  'cwd',
  'timeout',
  'python',
  'hard-error',
  'other',
]);

// Kept as a named export for local readers. A floor is only a user-supplied
// comparison marker. The reference window is independent of local settings.
export const DEFAULT_MIN_FLOOR = 0;
export const REFERENCE_WINDOW = Object.freeze({ minCalls: 1000, minHours: 24, policy: 'either' });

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
const RUN_EXIT_ANY_RE = /^RUN exit=(\d+)\b/;
export function isNonNegNum(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

export function runExitCode(receipt) {
  const m = RUN_EXIT_ANY_RE.exec(String(receipt ?? '').trim());
  return m ? Number(m[1]) : null;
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

/** Map caller-supplied ev.error strictly into CATEGORY_CODES without echoing raw text. */
function normalizeErrorCategory(err) {
  if (err === undefined || err === null) return '';
  if (typeof err === 'string') {
    const trimmed = err.trim();
    if (!trimmed) return '';
    return CATEGORY_CODES.has(trimmed) ? trimmed : classifyReceipt(trimmed);
  }
  if (typeof err === 'object') {
    const name = typeof err.name === 'string' ? err.name : '';
    const msg = typeof err.message === 'string' ? err.message : '';
    const combined = `${name} ${msg}`.trim();
    return combined ? classifyReceipt(combined) : 'other';
  }
  const text = String(err).trim();
  if (!text) return '';
  return CATEGORY_CODES.has(text) ? text : classifyReceipt(text);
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
  // Counts can overlap. Ranking them does not assign a cause or estimate
  // a saving by adding the categories together.
  // Old exports can contain mixed-unit counters. Preserve them as counts
  // without inventing a per-call rate or requiring users to rewrite data.
  const candidates = Object.keys(metrics).filter(key => metrics[key] > 0)
    .sort((a, b) => metrics[b] - metrics[a])
    .map(topic => {
      const count = metrics[topic];
      return { topic, count, rate: count <= calls ? count / calls : null };
    });
  if (!candidates.length) return null;
  const { topic } = candidates[0];
  return {
    topic, evidence: metrics, calls, candidates,
    task: BRIEF_TASKS[topic],
    prediction: 'lower topic rate without increasing the reported failure rate',
    source: sourceOf(stats.source), offline: true, onlineVerified: false,
  };
}

// Legacy action strings are optional hints. A streak is evidence, never a
// stop condition. A cancelled event describes that event only.
export function routeAdvice(events = []) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  let previous = '';
  let streak = 0;
  let action = 'idle';
  let category = null;
  let lastFailureCategory;
  let state = 'unknown';
  for (const ev of events) {
    const evidence = scoreEvidence(ev);
    const tool = String(ev.tool ?? '');
    const error = normalizeErrorCategory(ev.error);
    state = evidence.state;
    if (state === 'unknown' && evidence.basis === 'unresolved' && error) state = 'failed';
    category = state === 'failed' ? error || classifyReceipt(ev.receipt?.text ?? ev.receipt) : null;
    if (category) lastFailureCategory = category;
    const key = `${tool}\0${category}`;
    streak = category ? (key === previous ? streak + 1 : 1) : 0;
    previous = key;
    if (category) action = ROUTE_ADVICE[category] ?? 'inspect-failure';
    else if (state === 'cancelled' || state === 'blocked') action = state;
    else if (tool === 'workspace_job' && ev.empty && ev.running) action = 'wait';
    else if (state === 'pending') action = 'pending';
    else if (ev.duplicate && ['workspace_write', 'workspace_edit'].includes(tool)) action = 'verify-postimage';
    else if (ev.duplicate && tool === 'workspace_read' && ev.sameVersion) action = 'reuse';
    else action = 'continue';
  }
  return {
    action, advisoryOnly: true, blocking: false, streak, category, lastEventState: state,
    offline: true, onlineVerified: false,
    ...(lastFailureCategory && { lastFailureCategory }),
  };
}

function ratioLt(aNum, aDen, bNum, bDen) {
  if ([aNum, aDen, bNum, bDen].every(Number.isSafeInteger)) {
    return BigInt(aNum) * BigInt(bDen) < BigInt(bNum) * BigInt(aDen);
  }
  return aNum / aDen < bNum / bDen;
}

function ratioLe(aNum, aDen, bNum, bDen) {
  if ([aNum, aDen, bNum, bDen].every(Number.isSafeInteger)) {
    return BigInt(aNum) * BigInt(bDen) <= BigInt(bNum) * BigInt(aDen);
  }
  return aNum / aDen <= bNum / bDen;
}

function checkScope(target, baseline, sample) {
  const scopes = [target, baseline, sample];
  if (scopes.every(value => value == null)) return 'unspecified';
  for (const item of scopes) {
    if (item != null && (typeof item !== 'object' || Array.isArray(item))) throw new TypeError('invalid scope');
  }
  if (!baseline || !sample) return 'incomplete';
  for (const key of ['stream', 'model', 'unit']) {
    const values = scopes.map(item => item?.[key]);
    const known = values.filter(value => value != null);
    if (known.some(value => typeof value !== 'string' || !value.trim())) throw new TypeError('invalid scope');
    if (new Set(known).size > 1) return 'mismatch';
    if (!baseline[key] || !sample[key]) return 'incomplete';
  }
  // Builds may differ deliberately. Compare each to its registered identity.
  if ((target?.baseBuild && target.baseBuild !== baseline.build) ||
      (target?.build && target.build !== sample.build)) return 'mismatch';
  if (!target?.stream || !target?.model || !target?.unit || !target?.baseBuild || !target?.build ||
      ![baseline.build, sample.build].every(v => typeof v === 'string' && v.trim())) return 'incomplete';
  return 'matched';
}

export function thresholds({ minCalls = null, minHours = null, minFloor = null, policy = 'either' } = {}) {
  if (![minCalls, minHours, minFloor].every(v => v === null || isNonNegNum(v))) {
    throw new TypeError('invalid observation thresholds');
  }
  if (!['both', 'either'].includes(policy)) throw new TypeError('policy must be both or either');
  return { minCalls, minHours, minFloor, policy };
}

function windowFacts({ minCalls, minHours, minFloor = null, policy }, { calls, hours, baseCalls }, eligible) {
  const volumeMet = minCalls === null ? null : calls >= minCalls;
  const timeMet = minHours === null ? null : hours >= minHours;
  const floorMet = minFloor === null ? null : Math.min(baseCalls, calls) >= minFloor;
  const flags = [volumeMet, timeMet].filter(value => value !== null);
  const met = policy === 'both' ? flags.every(Boolean) : flags.some(Boolean);
  const configured = flags.length || floorMet !== null;
  return {
    minCalls, minHours, minFloor, policy, timeMet, volumeMet, floorMet,
    met: configured ? eligible && floorMet !== false && (!flags.length || met) : null,
  };
}

// Raw rate arithmetic is available for legacy unscoped snapshots. It cannot
// turn a reported change into a verified deployment or authorize a rollout.
export function evaluateMeasure(args = {}) {
  const { taskId, digest, topic, baseCalls, baseHits, baseFailures, calls, hours, hits, failures,
    scope, baseScope, sampleScope, overlap = null } = args;
  for (const [value, field] of [[taskId, 'task'], [digest, 'candidate digest'], [topic, 'topic']]) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(field + ' required');
  }
  if (overlap !== null && typeof overlap !== 'boolean') throw new TypeError('overlap must be a boolean');
  const counters = [baseCalls, baseHits, baseFailures, calls, hits, failures];
  if (![...counters, hours].every(isNonNegNum) || Math.max(hits, failures) > calls ||
      Math.max(baseHits, baseFailures) > baseCalls) throw new TypeError('invalid counts');

  const source = sourceOf(args.source);
  const scopeStatus = checkScope(scope, baseScope, sampleScope);
  const nonempty = calls > 0 && baseCalls > 0;
  const aligned = scopeStatus === 'matched' || scopeStatus === 'unspecified';
  const comparable = aligned && nonempty;
  const local = thresholds(args);
  const window = windowFacts(local, args, comparable);
  const { met: thresholdsMet, ...reference } = windowFacts(REFERENCE_WINDOW, args, true);
  // Raw elapsed hours stay unrounded. To match the main meter a caller
  // declares the same scope, effective-call unit and absence of overlap.
  const limitations = [];
  if (scopeStatus !== 'matched') limitations.push('scope_' + scopeStatus);
  if (!nonempty) limitations.push('empty_window');
  if (scope?.unit !== 'effective_call') limitations.push('unit_unconfirmed');
  if (overlap !== false) limitations.push(overlap ? 'overlapping_changes' : 'overlap_unknown');
  if (source !== 'trace') limitations.push('source_unconfirmed');
  if (!counters.every(Number.isSafeInteger)) limitations.push('approximate_counts');
  if (!thresholdsMet) limitations.push('window_open');

  const improved = comparable ? ratioLt(hits, calls, baseHits, baseCalls) : null;
  const safe = comparable ? ratioLe(failures, calls, baseFailures, baseCalls) : null;
  const rates = (n, count, failed) => ({
    topicRate: n ? count / n : null,
    failureRate: n ? failed / n : null,
  });
  return {
    ok: true, taskId: taskId.trim(), digest: digest.trim(), topic: topic.trim(),
    phase: comparable ? 'compared' : 'observe',
    decision: !aligned ? 'incomparable_scope' : !nonempty ? 'insufficient_sample' : 'descriptive_only',
    source, offline: true, onlineVerified: false, requiresHumanReview: false,
    scopeStatus, overlap, improved, safe,
    lowVolume: window.volumeMet === null ? null : !window.volumeMet,
    sample: { calls, hours, hits, failures, ...rates(calls, hits, failures) },
    baseline: { calls: baseCalls, hits: baseHits, failures: baseFailures, ...rates(baseCalls, baseHits, baseFailures) },
    thresholds: local, window,
    referenceWindow: { ...reference, thresholdsMet, comparable: limitations.length === 0, limitations },
  };
}
