/**
 * Reduce Core events and tool receipts to local facts at the boundary.
 * The journal has no column for a message, argument, screenshot, note body or error text.
 */
import { extractToolErrorCode, mobileOperation, receiptState as state } from 'cortico-self-evo/telemetry-signals.mjs';
export { interpretReceipt as receipt } from 'cortico-self-evo/telemetry-signals.mjs';
import { createHash } from 'node:crypto';
import type { EventEnvelope, ModelSpec, ToolSchema } from 'cortico/core/types.ts';

export function key(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Only failed calls enter this grouping. A path, message or stack trace must
 * never become a label. The index retains only equality of short machine codes. */
export function failureGroup(text: string): string | undefined {
  const code = extractToolErrorCode(text.split('\n', 1)[0], true);
  if (code && code.length <= 96) return key('machine-error', code);
}

/** A provider, its requested model and its reasoning settings share one history. */
export function modelKey(provider: string, spec: Partial<ModelSpec>): string {
  return key('model-v1', provider, spec.model, spec.thinking, spec.reasoningEffort, spec.temperature,
    spec.maxTokens, spec.contextWindow);
}

export function toolKey(tool: ToolSchema): string {
  return key(tool.name, tool.description, tool.parameters);
}

export interface Case {
  id: string;
  basis: 'task' | 'delivery' | 'mixed' | 'unassigned';
  source: string;
  reply: string;
}

const channels = new Map(Object.entries({
  phone: 'mobile', mobile: 'mobile', peer_worker: 'none', qq_bridge: 'qq', room: 'room', idle_wake: 'none',
  health_report: 'none', pet_touch: 'none', console: 'console', screen: 'none', camera: 'camera_say',
}));

function route(event: EventEnvelope): [string, string] {
  if (event.source === 'console' && event.type === 'console.message') return ['console', 'console'];
  if (event.source === 'coolink-app' && event.type === 'coolink-app.message'
    && event.meta?.source_kind === 'phone' && event.meta.reply_channel === event.source) {
    return ['coolink', event.source];
  }
  if (event.source === 'milkcoo-app' && event.type.startsWith('coo_mobile.')) {
    const kind = event.meta?.source_kind;
    if (typeof kind === 'string' && channels.has(kind) && channels.get(kind) === event.meta?.reply_channel) {
      return [kind, channels.get(kind)!];
    }
  }
  return ['unverified', 'none'];
}

/** A reissued task keeps its key across workers and epochs. Batches without a task stay labelled as deliveries. */
export function delivery(events: readonly EventEnvelope[]): Case | undefined {
  const inputs = events.filter(e => e.contextDelivery !== 'archive-only'
    && (e.origin === 'external' || (e.source === 'console' && e.type === 'console.message')
      || (e.source === 'peer-stream' && /^peer\.(dispatch|steer|cancel)$/.test(e.type))));
  if (!inputs.length) return;
  const first = inputs[0];
  const task = first.meta?.taskId;
  if (typeof task === 'string' && task && inputs.every(e =>
    e.source === 'peer-stream' && /^peer\.(dispatch|steer|cancel)$/.test(e.type) && e.meta?.taskId === task)) {
    return { id: key('peer-task', task), basis: 'task', source: 'peer', reply: 'peer' };
  }
  // Only the authenticated BYOK inbox stamps this metadata. A quoted
  // report in a conversation carries no task authority. Keep retries together.
  if (typeof task === 'string' && task && inputs.every(e =>
    e.source === 'swarm-inbox' && e.type === 'peer.report' && e.meta?.taskId === task
    && e.senderKey && e.senderKey === e.meta.reportId
    && ['assignmentRev', 'epoch', 'hop', 'reportSeq'].every(k =>
      Number.isSafeInteger(e.meta?.[k]) && Number(e.meta?.[k]) > 0))) {
    return { id: key('peer-task', task), basis: 'task', source: 'peer_review', reply: 'none' };
  }
  const [source, reply] = route(first);
  const id = key('delivery', inputs.map(e => [e.run, e.cursor, e.ts]));
  if (inputs.length !== 1) return { id, basis: 'mixed', source: 'mixed', reply: 'none' };
  return { id, basis: 'delivery', source, reply };
}

export type Result = 'returned' | 'observed' | 'planned' | 'pending' | 'succeeded' | 'rejected'
  | 'needs_permission' | 'unavailable' | 'failed' | 'unknown' | 'conflict';

export interface Fact {
  surface: 'desktop' | 'pet' | 'mobile' | 'memory' | 'peer' | 'workspace' | 'tool';
  result: Result;
  operation?: string;
}

type Packet = Record<string, unknown>;

export function memoryTool(name: string): boolean {
  return name.startsWith('mem_') || name === 'self_memory_patch';
}

const proxy = (name: string) => name === 'world_hot_change' || name === 'world_operator';

/** Tool arguments are JSON objects. Object order is immaterial for matching retries. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => [k, canonical(v)]));
}

function object(value: unknown): Packet {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Packet : {};
}

/** Provider-facing JSON and legacy flat arguments must identify the same operation family. */
export function target(name: string, args: Packet): string {
  if (name === 'coodock_use') {
    const { action, argsJson, ...flat } = args;
    let input = args.input ? object(args.input) : flat;
    if (argsJson !== undefined) {
      if (typeof argsJson !== 'string' || argsJson.length > 65536 || Object.keys(flat).length) {
        return key(name, 'invalid', args);
      }
      try { input = object(JSON.parse(argsJson)); } catch { return key(name, 'invalid', argsJson); }
    }
    // Exclude transport controls only for actions where a new operation can be a retry.
    // Keep the full semantic payload (including speech text) inside the local digest.
    // For device_result the operation id identifies WHAT is being queried.
    if (action === 'device_request' || action === 'capture') {
      const { wait_ms, operation_id, ...intent } = input;
      return key(name, action, canonical(intent));
    }
    return key(name, action, canonical(input));
  }
  if (proxy(name)) {
    const child = typeof args.tool === 'string' && !proxy(args.tool) ? target(args.tool, object(args.args)) : null;
    return key(name, args.action, args.id, child);
  }
  // A different window, command, search or file cannot repair the originating call.
  return key(name, canonical(args));
}

export function nativeReceipt(event: EventEnvelope) {
  const row = event.meta;
  if (event.origin !== 'external') return;
  if (event.source === 'workspace' && event.type === 'workspace.job' && typeof row?.jobId === 'string' && row.jobId) {
    return { operation: key('workspace.job', row.jobId), kind: 'result', result: state(row, false) };
  }
  if (event.source !== 'milkcoo-app' || event.type !== 'coo_mobile.native_receipt'
    || row?.source_kind !== 'native_receipt' || row.reply_channel !== 'none') return;
  const kind = row.receipt_kind;
  if (kind !== 'admission' && kind !== 'result' && kind !== 'effect') return;
  const operation = mobileOperation(row);
  if (!operation) return;
  const result = state(row, false);
  return { operation, kind, result: row.path === '/native/capture' && result === 'succeeded' ? 'observed' as const : result };
}
