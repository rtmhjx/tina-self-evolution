import type { ToolOutcome } from 'cortico/core/types.ts';

/** A missing acknowledgement leaves the input in doubt, even on timeout. */
export type CuaState = 'accepted' | 'observed' | 'rejected' | 'permission' | 'unavailable' | 'failed' | 'unknown' | 'partial';
export type CuaStep = ToolOutcome & { state?: CuaState };

const evidence = {
  accepted:    { phase: 'accepted',  outcome: 'pending',          dispatched: true },
  observed:    { phase: 'completed', outcome: 'succeeded',        dispatched: false },
  rejected:    { phase: 'blocked',   outcome: 'rejected',         dispatched: false },
  permission:  { phase: 'blocked',   outcome: 'needs_permission', dispatched: false },
  unavailable: { phase: 'blocked',   outcome: 'unavailable',      dispatched: false },
  failed:      { phase: 'failed',    outcome: 'failed',           dispatched: false },
  unknown:     { phase: 'unknown',   outcome: 'unknown',          dispatched: null },
  partial:     { phase: 'failed',    outcome: 'failed',           dispatched: true },
} as const;

/** Core 0.3 delivers text and blobs. Keep the first line machine readable
 * even when Core appends attachment handles or interruption notices. */
export function cuaReceipt(action: boolean, step: CuaStep): ToolOutcome {
  const { state, text, ...rest } = step;
  const key = state ?? (step.failed ? 'rejected' : action ? 'accepted' : 'observed');
  const header = {
    kind: action ? 'action' : 'observation',
    ...evidence[key], effect: 'unknown',
    screenshot: !!step.blobs?.length,
  };
  return { ...rest, text: `${JSON.stringify(header)}\n${text}` };
}
