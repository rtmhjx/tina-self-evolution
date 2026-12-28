/**
 * Pure offline Step 5 evaluation core aligned with Cortico 0.3.0 World contract.
 * Strictly read-only: zero filesystem I/O, zero shell/network calls, zero live prompt mutation.
 * Maintained by Coopanion Self Evolution.
 */
import { createHash } from 'node:crypto';

const UTF8_ENCODER = new TextEncoder();

const RUN_EXIT_OK_RE = /^RUN exit=0\b/;
const RUN_EXIT_FAIL_RE = /^RUN exit=(?!0\b)\S+/;
const RUN_STEPS_OK_RE = /^RUN steps ([1-9]\d*)\/\1 ok\b(?!.*,\s*[1-9]\d*\s+failed\b)/;
const RUN_STEPS_FAIL_RE = /^RUN steps \d+\/\d+ ok,\s*[1-9]\d*\s+failed\b/;
const WORKSPACE_NONRUN_OK_RE = /^(?:READ|WRITE|EDIT|SEARCH)\b/;
const WORKSPACE_JOB_OK_RE = /^JOB\s+\S+\s+done\s+exit=0\b/;
const WORKSPACE_JOB_FAIL_RE = /^JOB\s+\S+\s+(?:done\s+exit=(?!0\b)\S+|failed\b)/;
const UNRECOGNIZED_FAIL_RE = /^(?:Error|TypeError|RangeError|SyntaxError|ReferenceError|Traceback|Exception|Fatal|ENOENT|EACCES)\b/i;

export function isNonNegNum(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

/**
 * Compensated floating-point accumulator (Kahan-Babuska-Neumaier) to eliminate
 * forward-vs-reverse IEEE-754 summation drift across large replay suites.
 */
function createKahanAccumulator() {
  let sum = 0;
  let comp = 0;
  return {
    add(val) {
      const next = sum + val;
      if (Math.abs(sum) >= Math.abs(val)) {
        comp += (sum - next) + val;
      } else {
        comp += (val - next) + sum;
      }
      sum = next;
    },
    value() {
      return sum + comp;
    },
  };
}

/** Pure compensated sum over an iterable of finite numbers. */
export function kahanSum(values) {
  if (!values || typeof values[Symbol.iterator] !== 'function') {
    throw new TypeError('values must be iterable');
  }
  const acc = createKahanAccumulator();
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('kahanSum requires finite numbers');
    }
    acc.add(v);
  }
  return acc.value();
}

/** Check whether a raw tool receipt header indicates terminal execution failure. */
export function isFailedReceipt(receipt) {
  const text = String(receipt ?? '').trim();
  if (!text) return false;
  return (
    text.startsWith('[tool failed]')
    || RUN_EXIT_FAIL_RE.test(text)
    || RUN_STEPS_FAIL_RE.test(text)
    || WORKSPACE_JOB_FAIL_RE.test(text)
  );
}

/**
 * Determine pass/fail ground truth for an offline replay record without keyword false positives.
 * Anchors on terminal execution status and known workspace receipt headers (READ/WRITE/EDIT/SEARCH/JOB),
 * returning false for unrecognized non-empty receipts without explicit status flags.
 */
export function scoreReplayCase(record, opts = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError('record must be an object');
  }
  if (opts !== undefined && (opts === null || typeof opts !== 'object' || Array.isArray(opts))) {
    throw new TypeError('opts must be an object');
  }
  const { probeExitAsPass = false } = opts ?? {};
  if (typeof probeExitAsPass !== 'boolean') {
    throw new TypeError('probeExitAsPass must be a boolean');
  }

  const isProbe = record.isProbeExit === true || record.metrics?.isProbeExit === true;
  if (probeExitAsPass && isProbe) {
    return true;
  }

  const hasReceipt = record.receipt !== undefined && record.receipt !== null;
  const receipt = hasReceipt ? String(record.receipt).trim() : '';
  if (receipt && isFailedReceipt(receipt)) {
    return false;
  }
  if (record.failed === true || record.ok === false || record.passed === false) {
    return false;
  }
  if (record.passed === true || record.failed === false || record.ok === true) {
    return true;
  }
  if (
    RUN_EXIT_OK_RE.test(receipt)
    || RUN_STEPS_OK_RE.test(receipt)
    || WORKSPACE_NONRUN_OK_RE.test(receipt)
    || WORKSPACE_JOB_OK_RE.test(receipt)
    || receipt.startsWith('RUN bg id=')
    || /^(?:ok|success)$/i.test(receipt)
  ) {
    return true;
  }
  if (receipt && UNRECOGNIZED_FAIL_RE.test(receipt)) {
    return false;
  }
  return false;
}

function normalizeLineEol(line) {
  return line.replace(/\r\n/g, '\n').replace(/\r$/g, '').replace(/\r/g, '\n');
}

function parseAblateOptions(opts) {
  if (opts === null || opts === undefined) {
    return { limit: null, normalizeEol: true };
  }
  if (typeof opts === 'number') {
    if (!isNonNegNum(opts)) {
      throw new TypeError('limit must be a non-negative finite number or null');
    }
    return { limit: opts, normalizeEol: true };
  }
  if (typeof opts === 'object' && !Array.isArray(opts)) {
    const limit = opts.limit ?? null;
    if (limit !== null && !isNonNegNum(limit)) {
      throw new TypeError('limit must be a non-negative finite number or null');
    }
    const normalizeEol = opts.normalizeEol ?? true;
    if (typeof normalizeEol !== 'boolean') {
      throw new TypeError('normalizeEol must be a boolean');
    }
    return { limit, normalizeEol };
  }
  throw new TypeError('opts must be an options object, a non-negative finite number, or null');
}

/**
 * Pure single-line prompt ablation helper.
 * Normalizes CRLF/CR line endings by default and reports UTF-16 char deltas, UTF-8 byte length, and SHA-256.
 */
export function ablate(lines, index, opts = null) {
  if (!Array.isArray(lines) || lines.some((l) => typeof l !== 'string')) {
    throw new TypeError('lines must be an array of strings');
  }
  if (!Number.isInteger(index) || index < 0 || index >= lines.length) {
    throw new RangeError(`index out of range: ${index}`);
  }
  const { limit, normalizeEol } = parseAblateOptions(opts);
  const activeLines = normalizeEol ? lines.map(normalizeLineEol) : lines.slice();

  const before = activeLines.join('\n');
  const nextLines = activeLines.slice(0, index).concat(activeLines.slice(index + 1));
  const prefix = nextLines.join('\n');

  if (limit !== null && prefix.length > limit) {
    throw new RangeError('prefix budget');
  }

  const sha256 = createHash('sha256').update(prefix, 'utf8').digest('hex');
  const beforeChars = before.length;
  const afterChars = prefix.length;

  return {
    removedIndex: index,
    prefix,
    sha256,
    removedLineChars: activeLines[index].length,
    netCharsSaved: beforeChars - afterChars,
    beforeChars,
    afterChars,
    afterUtf8Bytes: UTF8_ENCODER.encode(prefix).byteLength,
  };
}

function parseObservation(obs, adapterName, caseId, allowNullTokens) {
  if (obs === undefined) {
    throw new TypeError(`missing observation for adapter "${adapterName}" on case "${caseId}"`);
  }
  if (Array.isArray(obs)) {
    if (obs.length !== 4) {
      throw new TypeError(
        `bad observation for adapter "${adapterName}" on case "${caseId}": expected 4-element tuple`,
      );
    }
    return {
      passed: obs[0],
      tokens: obs[1],
      ms: obs[2],
      rounds: obs[3],
      hasInputTokens: false,
      inputTokens: undefined,
      hasOutputTokens: false,
      outputTokens: undefined,
    };
  }
  if (obs && typeof obs === 'object') {
    const hasInputTokens = Object.hasOwn(obs, 'inputTokens') && obs.inputTokens !== undefined;
    const hasOutputTokens = Object.hasOwn(obs, 'outputTokens') && obs.outputTokens !== undefined;
    const inputTokens = hasInputTokens ? obs.inputTokens : undefined;
    const outputTokens = hasOutputTokens ? obs.outputTokens : undefined;

    if (hasInputTokens && !(allowNullTokens && inputTokens === null) && !isNonNegNum(inputTokens)) {
      throw new TypeError(
        `bad observation for adapter "${adapterName}" on case "${caseId}": invalid inputTokens`,
      );
    }
    if (hasOutputTokens && !(allowNullTokens && outputTokens === null) && !isNonNegNum(outputTokens)) {
      throw new TypeError(
        `bad observation for adapter "${adapterName}" on case "${caseId}": invalid outputTokens`,
      );
    }

    let tokens = obs.tokens;
    if (tokens === undefined && hasInputTokens && hasOutputTokens) {
      tokens = inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens;
    }

    return {
      passed: obs.passed,
      tokens,
      ms: obs.ms,
      rounds: obs.rounds,
      hasInputTokens,
      inputTokens,
      hasOutputTokens,
      outputTokens,
    };
  }
  throw new TypeError(`bad observation for adapter "${adapterName}" on case "${caseId}"`);
}

/**
 * Pure multi-adapter offline replay comparator.
 * Uses null-prototype result map for __proto__ safety, context-rich diagnostics,
 * Kahan compensated summation, optional null-token accounting, optional token breakdown,
 * and paired regression/recovery matrix against a baseline.
 */
export function replay(cases, adapters, opts = {}) {
  if (typeof cases === 'string' || (!Array.isArray(cases) && !(cases && typeof cases[Symbol.iterator] === 'function'))) {
    throw new TypeError('unique cases required');
  }
  const caseList = Array.from(cases);
  if (!caseList.length || caseList.some((c) => typeof c !== 'string' || !c.trim())) {
    throw new TypeError('unique cases required');
  }
  if (new Set(caseList).size !== caseList.length) {
    throw new TypeError('unique cases required');
  }
  if (!adapters || typeof adapters !== 'object' || Array.isArray(adapters)) {
    throw new TypeError('adapters must be an object');
  }
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
    throw new TypeError('opts must be an object');
  }

  const {
    baseline = undefined,
    allowNullTokens = false,
    promptCharsSaved = undefined,
  } = opts ?? {};

  if (typeof allowNullTokens !== 'boolean') {
    throw new TypeError('allowNullTokens must be a boolean');
  }
  if (baseline !== undefined && baseline !== null) {
    if (typeof baseline !== 'string' || !baseline.trim()) {
      throw new TypeError('baseline must be a non-empty string');
    }
    if (!Object.hasOwn(adapters, baseline)) {
      throw new TypeError(`baseline adapter "${baseline}" not found in adapters`);
    }
  }
  if (promptCharsSaved !== undefined && promptCharsSaved !== null && !isNonNegNum(promptCharsSaved)) {
    throw new TypeError('promptCharsSaved must be a non-negative finite number or null');
  }

  const entries = Object.entries(adapters);
  for (const [name, run] of entries) {
    if (typeof run !== 'function') {
      throw new TypeError(`adapter "${name}" must be a function`);
    }
  }

  const results = Object.create(null);
  const passVectors = new Map();

  for (const [name, run] of entries) {
    let passedSum = 0;
    let tokenCoveredCases = 0;
    let missingTokenCases = 0;
    let sawTokenBreakdown = false;
    let inputTokenCoveredCases = 0;
    let outputTokenCoveredCases = 0;

    const tokensAcc = createKahanAccumulator();
    const msAcc = createKahanAccumulator();
    const roundsAcc = createKahanAccumulator();
    const inputTokensAcc = createKahanAccumulator();
    const outputTokensAcc = createKahanAccumulator();
    const passVec = new Array(caseList.length);

    for (let i = 0; i < caseList.length; i += 1) {
      const caseId = caseList[i];
      const parsed = parseObservation(run(caseId), name, caseId, allowNullTokens);
      const { passed, tokens, ms, rounds, hasInputTokens, inputTokens, hasOutputTokens, outputTokens } = parsed;

      if (typeof passed !== 'boolean') {
        throw new TypeError(`bad observation for adapter "${name}" on case "${caseId}": invalid passed`);
      }
      if (!isNonNegNum(ms) || !isNonNegNum(rounds)) {
        throw new TypeError(`bad observation for adapter "${name}" on case "${caseId}": invalid ms or rounds`);
      }
      if (tokens === null) {
        if (!allowNullTokens) {
          throw new TypeError(
            `bad observation for adapter "${name}" on case "${caseId}": tokens is null`,
          );
        }
        missingTokenCases += 1;
      } else if (isNonNegNum(tokens)) {
        tokenCoveredCases += 1;
        tokensAcc.add(tokens);
      } else {
        throw new TypeError(`bad observation for adapter "${name}" on case "${caseId}": invalid tokens`);
      }

      if (hasInputTokens || hasOutputTokens) {
        sawTokenBreakdown = true;
        if (hasInputTokens && inputTokens !== null) {
          inputTokensAcc.add(inputTokens);
          inputTokenCoveredCases += 1;
        }
        if (hasOutputTokens && outputTokens !== null) {
          outputTokensAcc.add(outputTokens);
          outputTokenCoveredCases += 1;
        }
      }

      passedSum += passed ? 1 : 0;
      passVec[i] = passed;
      msAcc.add(ms);
      roundsAcc.add(rounds);
    }

    const totalRounds = roundsAcc.value();
    const summary = {
      passed: passedSum,
      tokens: tokensAcc.value(),
      ms: msAcc.value(),
      rounds: totalRounds,
      totalCases: caseList.length,
      tokenCoveredCases,
      missingTokenCases,
    };

    if (sawTokenBreakdown) {
      summary.inputTokens = inputTokensAcc.value();
      summary.outputTokens = outputTokensAcc.value();
      summary.inputTokenCoveredCases = inputTokenCoveredCases;
      summary.outputTokenCoveredCases = outputTokenCoveredCases;
    }
    if (promptCharsSaved !== undefined && promptCharsSaved !== null) {
      summary.estimatedPromptCharsSaved = promptCharsSaved * totalRounds;
    }

    passVectors.set(name, passVec);
    results[name] = summary;
  }

  if (baseline !== undefined && baseline !== null) {
    const baseVec = passVectors.get(baseline);
    for (const [name, candVec] of passVectors.entries()) {
      if (name === baseline) continue;
      let regressions = 0;
      let recoveries = 0;
      let bothPassed = 0;
      let bothFailed = 0;
      for (let i = 0; i < caseList.length; i += 1) {
        const bPass = baseVec[i];
        const cPass = candVec[i];
        if (bPass && cPass) bothPassed += 1;
        else if (bPass && !cPass) regressions += 1;
        else if (!bPass && cPass) recoveries += 1;
        else bothFailed += 1;
      }
      results[name].paired = {
        regressions,
        recoveries,
        bothPassed,
        bothFailed,
        netPassedDelta: recoveries - regressions,
      };
    }
  }

  return results;
}
