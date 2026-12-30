/** Only Core knows why a generated tool call never reached its handler. Observe its paired records. */
import {
  NOT_EXECUTED_BARRIER, NOT_EXECUTED_INCOMPLETE, NOT_EXECUTED_INTERRUPTED,
  NOT_EXECUTED_LOOP_STOPPED, NOT_EXECUTED_STREAM_ABORTED, TOOL_FAILED_BAD_ARGS, UNKNOWN_TOOL,
} from 'cortico/core/markers.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';

const skipped = new Map<string, string>([
  [UNKNOWN_TOOL, 'unknown_tool'], [TOOL_FAILED_BAD_ARGS, 'invalid_arguments'],
  [NOT_EXECUTED_INCOMPLETE, 'incomplete'], [NOT_EXECUTED_BARRIER, 'held'],
  [NOT_EXECUTED_INTERRUPTED, 'interrupted'], [NOT_EXECUTED_LOOP_STOPPED, 'stopped'],
  [NOT_EXECUTED_STREAM_ABORTED, 'stream_aborted'],
]);

/** A legitimate read could return text identical to a Core marker. A dispatched call takes precedence. */
export class Dispatch {
  private readonly calls = new Set<string>();
  private readonly started = new Set<string>();

  ran(call: string) { this.started.add(call); }

  observe({ item }: ContextRecord) {
    if (item.type === 'function_call') {
      this.calls.add(item.call_id);
    } else if (item.type === 'function_call_output' && this.calls.delete(item.call_id)
      && !this.started.delete(item.call_id) && typeof item.output === 'string') {
      const reason = skipped.get(item.output);
      if (reason) return { reason, call: item.call_id };
    }
  }
}
