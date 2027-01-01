import { scoreEvidence, sourceOf } from './evidence.mjs';
export { isFailedReceipt, scoreEvidence } from './evidence.mjs';
import { createHash } from 'node:crypto';

const UTF8_ENCODER = new TextEncoder();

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
      if (!Number.isFinite(next)) throw new RangeError('sum exceeds the finite range');
      if (Math.abs(sum) >= Math.abs(val)) {
        comp += (sum - next) + val;
      } else {
        comp += (val - next) + sum;
      }
      sum = next;
    },
    value() {
      if (!Number.isFinite(sum + comp)) throw new RangeError('sum exceeds the finite range');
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

// Boolean compatibility view. For new evaluations, scoreEvidence retains
// the reason and distinguishes an unresolved result from a failure.
export function scoreReplayCase(record, opts = {}) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new TypeError('opts must be an object');
  return scoreEvidence(record, opts).passed === true;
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

function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function changeSummary(before, after, index, limit) {
  if (limit !== null && after.length > limit) throw new RangeError('prefix budget');
  const beforeUtf8Bytes = UTF8_ENCODER.encode(before).byteLength;
  const afterUtf8Bytes = UTF8_ENCODER.encode(after).byteLength;
  return {
    removedIndex: index,
    beforeSha256: digest(before), sha256: digest(after),
    beforeChars: before.length, afterChars: after.length, netCharsSaved: before.length - after.length,
    beforeUtf8Bytes, afterUtf8Bytes, netUtf8BytesSaved: beforeUtf8Bytes - afterUtf8Bytes,
    offline: true, onlineVerified: false,
  };
}

function withoutIndex(list, index) {
  if (!Number.isInteger(index) || index < 0 || index >= list.length) throw new RangeError('index out of range: ' + index);
  return list.slice(0, index).concat(list.slice(index + 1));
}

// Prefix lengths are UTF-16 units. Byte counts and digests refer to the
// actual serialized candidate, independent of any provider's tokenizer.
export function ablate(lines, index, opts = null) {
  if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string')) {
    throw new TypeError('lines must be an array of strings');
  }
  const { limit, normalizeEol } = parseAblateOptions(opts);
  const active = normalizeEol ? lines.map(normalizeLineEol) : lines;
  const prefix = withoutIndex(active, index).join('\n');
  return {
    ...changeSummary(active.join('\n'), prefix, index, limit),
    kind: 'prompt', prefix, removedLineChars: active[index].length,
  };
}

// Use the same fields as the host's model-facing ToolSchema. Keeping
// handlers and local runtime state out of the returned object matters even
// for an offline experiment. Neither operation mutates the installed tools.
export function ablateTools(tools, index, opts = null) {
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
  const names = new Set();
  const specs = tools.map(tool => {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim() || names.has(tool.name) ||
        typeof tool.description !== 'string' || !tool.parameters ||
        typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) {
      throw new TypeError('expected unique ToolSchema entries with name, description and parameters');
    }
    names.add(tool.name);
    return { name: tool.name, description: tool.description, parameters: tool.parameters };
  });
  const candidate = withoutIndex(specs, index);
  const { limit } = parseAblateOptions(opts);
  const after = JSON.stringify(candidate);
  return {
    ...changeSummary(JSON.stringify(specs), after, index, limit),
    kind: 'tools', removedTool: specs[index].name,
    beforeTools: specs.length, afterTools: candidate.length, tools: JSON.parse(after),
  };
}

function parseObservation(obs, adapterName, caseId, allowNullTokens, source) {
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
      passed: obs[0], basis: obs[0] === null ? 'unresolved' : 'reported', source: sourceOf(source),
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

    if (obs.passed != null && typeof obs.passed !== 'boolean') {
      throw new TypeError(`bad observation for adapter "${adapterName}" on case "${caseId}": invalid passed`);
    }
    const evidence = obs.tool || obs.receipt !== undefined || obs.phase || obs.outcome || obs.state ||
      obs.cancelled || obs.running || obs.failed || obs.ok === false ||
      obs.dryRun === true || obs.doneReason === 'action_planned';
    const result = evidence ? scoreEvidence(obs) : {
      passed: obs.passed, basis: obs.passed === null ? 'unresolved' : 'reported',
    };
    return {
      passed: result.passed, basis: result.basis,
      source: sourceOf(obs.source ?? source),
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

// Keep resolved pairs and successful pairs apart. A quick failure can make
// an aggregate look cheaper without improving the cost of completed work.
function costPairs() {
  const tokens = createKahanAccumulator();
  const ms = createKahanAccumulator();
  const rounds = createKahanAccumulator();
  let count = 0;
  let tokenPairs = 0;
  return {
    get size() { return count; },
    add(a, b) {
      count++;
      if (a.tokens !== null && b.tokens !== null) {
        tokenPairs++;
        tokens.add(b.tokens - a.tokens);
      }
      ms.add(b.ms - a.ms);
      rounds.add(b.rounds - a.rounds);
    },
    deltas() {
      return {
        tokenPairs, tokenDelta: tokenPairs ? tokens.value() : null,
        msDelta: count ? ms.value() : null, roundDelta: count ? rounds.value() : null,
      };
    },
  };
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
    source,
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
  if (entries.length === 0) throw new TypeError('at least one adapter is required');
  for (const [name, run] of entries) {
    if (typeof run !== 'function') {
      throw new TypeError(`adapter "${name}" must be a function`);
    }
  }

  const results = Object.create(null);
  const vectors = new Map();

  for (const [name, run] of entries) {
    let passedSum = 0;
    let unknownCases = 0;
    const sources = Object.create(null);
    const bases = Object.create(null);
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
    const vector = baseline != null ? new Array(caseList.length) : null;

    for (let i = 0; i < caseList.length; i += 1) {
      const caseId = caseList[i];
      const parsed = parseObservation(run(caseId), name, caseId, allowNullTokens, source);
      const { passed, tokens, ms, rounds, hasInputTokens, inputTokens, hasOutputTokens, outputTokens } = parsed;

      if (passed !== null && typeof passed !== 'boolean') {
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

      if (passed === true) passedSum++;
      if (passed === null) unknownCases++;
      sources[parsed.source] = (sources[parsed.source] ?? 0) + 1;
      bases[parsed.basis] = (bases[parsed.basis] ?? 0) + 1;
      if (vector) vector[i] = { passed, tokens, ms, rounds, source: parsed.source, basis: parsed.basis };
      msAcc.add(ms);
      roundsAcc.add(rounds);
    }

    const totalRounds = roundsAcc.value();
    const summary = {
      passed: passedSum, failed: caseList.length - passedSum - unknownCases,
      unknownCases, resolvedCases: caseList.length - unknownCases,
      offline: true, onlineVerified: false, sources, bases,
      tokens: tokenCoveredCases ? tokensAcc.value() : null,
      ms: msAcc.value(),
      rounds: totalRounds,
      totalCases: caseList.length,
      tokenCoveredCases,
      missingTokenCases,
    };

    if (sawTokenBreakdown) {
      summary.inputTokens = inputTokenCoveredCases ? inputTokensAcc.value() : null;
      summary.outputTokens = outputTokenCoveredCases ? outputTokensAcc.value() : null;
      summary.inputTokenCoveredCases = inputTokenCoveredCases;
      summary.outputTokenCoveredCases = outputTokenCoveredCases;
    }
    if (promptCharsSaved !== undefined && promptCharsSaved !== null) {
      const estimate = promptCharsSaved * totalRounds;
      if (!Number.isFinite(estimate)) throw new RangeError('character estimate exceeds the finite range');
      summary.estimatedPromptCharsSaved = estimate;
      summary.promptEstimateBasis = 'provided_chars_per_round';
    }

    if (vector) vectors.set(name, vector);
    results[name] = summary;
  }

  if (baseline !== undefined && baseline !== null) {
    const base = vectors.get(baseline);
    for (const [name, candidate] of vectors) {
      if (name === baseline) continue;
      const paired = { regressions: 0, recoveries: 0, bothPassed: 0, bothFailed: 0, netPassedDelta: 0 };
      const resolved = costPairs();
      const successful = costPairs();
      let mixedSourcePairs = 0;
      let receiptPairs = 0;
      for (let i = 0; i < caseList.length; i++) {
        const a = base[i], b = candidate[i];
        if (a.passed === null || b.passed === null) continue;
        resolved.add(a, b);
        if (a.source !== b.source) mixedSourcePairs++;
        if (a.basis === 'receipt' && b.basis === 'receipt') receiptPairs++;
        if (a.passed && b.passed) {
          paired.bothPassed++;
          successful.add(a, b);
        } else if (a.passed) paired.regressions++;
        else if (b.passed) paired.recoveries++;
        else paired.bothFailed++;
      }
      paired.netPassedDelta = paired.recoveries - paired.regressions;
      results[name].paired = paired;
      results[name].pairedCoverage = { mixedSourcePairs, receiptPairs };
      results[name].pairedCosts = {
        resolvedPairs: resolved.size, unresolvedPairs: caseList.length - resolved.size,
        ...resolved.deltas(),
      };
      results[name].bothPassedCosts = { pairs: successful.size, ...successful.deltas() };
    }
  }

  return results;
}
