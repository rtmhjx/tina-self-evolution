// Stable task identity survives reassignment. A worker, hop, round or call ID
// is never an independent task. Missing identity remains unknown.
import { createHash } from 'node:crypto';

export function taskIdentity(record) {
  // A host can positively identify an unassigned delivery. An argument
  // supplied by the model cannot override that decision.
  if (record?.taskId === null) return null;
  for (const row of [record, record?.task, record?.meta, record?.args, record?.args?.input, record?.context]) {
    const id = row?.taskId ?? row?.task_id ?? (row === record?.task ? row?.id : null);
    if (typeof id === 'string' && id.trim()) return id.trim();
    if (Number.isSafeInteger(id)) return String(id);
  }
  return null;
}

export function boundedAdd(keys, key, max = 512) {
  if (keys.has(key)) return false;
  if (keys.size >= max) keys.delete(keys.keys().next().value);
  keys.add(key);
  return true;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
}

// Anonymous or redacted arguments cannot prove the same operation was retried.
// Keep only a digest of the full invocation in volatile session state.
export function targetKey(tool, args, task = null) {
  if (!tool || !args || typeof args !== 'object' || !Object.keys(args).length) return null;
  return createHash('sha256').update(JSON.stringify([tool, canonical(args), task])).digest('hex');
}

// Older callers omit taskId and can still provide the legacy argument shape.
// Once a host supplies a task (including null), keep it authoritative until
// the host changes it or starts another session.
export function bindTask(state, ctx) {
  const prior = state.task;
  if (ctx.taskId !== undefined) {
    state.hostTask = true;
    state.task = taskIdentity(ctx);
  } else if (!state.hostTask) {
    state.task = taskIdentity(ctx) ?? prior;
  }
  return prior !== state.task;
}
