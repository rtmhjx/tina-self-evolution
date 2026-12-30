/** A return describes a tool protocol. Only an independent acceptance test can establish a business outcome. */
import type { Case, Result } from './facts.ts';

export type Arm = 'reference' | 'control' | 'shadow' | 'adopted';

export interface Comparison {
  arm: Arm;
  basis: Case['basis'];
  mixed: boolean;
  change: number;
  cases: number;
  recalled: number;
  noRetry: number;
  /** Total observed calls after a failure through the first matching retry. Null if no case retried. */
  callsToRetry: number | null;
  elapsedMs: number;
  measuredResponses: number;
  responseTokens: number | null;
  results: Partial<Record<Result, number>>;
}

/**
 * The registered question is fixed before sampling. A retry needs an explicit return,
 * observation or effect. A missing retry cannot improve the rate. Task completion is unmeasured.
 */
export const question = {
  metric: 'first comparable retry returned, observed or succeeded per assigned independent task',
  direction: 'higher', hours: 24, calls: 1000, rule: 'either',
} as const;

export function evaluate(rows: Comparison[], calls: number, durationMs: number) {
  const ready = calls > 0 && (calls >= question.calls || durationMs >= question.hours * 3_600_000);
  function totals(arm: Arm) {
    const sample = rows.find(r => r.basis === 'task' && !r.mixed && r.arm === arm);
    const cases = sample?.cases ?? 0;
    const counts = sample?.results;
    const returns = (counts?.returned ?? 0) + (counts?.observed ?? 0) + (counts?.succeeded ?? 0);
    return { cases, returns, rate: cases ? returns / cases : null };
  }
  const control = totals('control'), reference = totals('reference');
  const decision = !ready ? 'waiting'
    : reference.rate === null || control.rate === null ? 'insufficient_independent_tasks'
    : reference.rate > control.rate ? 'review_reference' : 'no_observed_gain';
  return { question, calls, durationMs, ready, control, reference, decision };
}
