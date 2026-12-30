// Provider traces occur both in a separate reasoning field and inside native
// message envelopes. Filter the structured fields before capture. Never rewrite
// the caller's event, user prose, earlier Git revisions or journal entries.
const traceTypes = new Set([
  'reasoning', 'reasoning_text', 'summary_text', 'thinking', 'redacted_thinking', 'analysis',
]);
const traceFields = new Set([
  'reasoning', 'reasoning_text', 'reasoning_content', 'reasoning_details', 'thinking',
  'encrypted_content', 'rawLineBase64', 'originalLineBase64',
]);
export const isReasoningBlock = (value) => traceTypes.has(value?.type)
  || (value?.role === 'assistant' && value.channel === 'analysis')
  || value?.authority === 'assistant_reasoning';

export function withoutReasoning(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.filter((part) => !isReasoningBlock(part)).map(withoutReasoning);
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
  const trace = isReasoningBlock(value);
  const entries = [];
  for (const [key, part] of Object.entries(value)) {
    if (traceFields.has(key)) continue;
    if (trace && !['type', 'id', 'role', 'channel', 'authority', 'createdAt', 'timestamp', 'seq'].includes(key)) continue;
    if (key === 'summary' && value.role === 'assistant') continue;
    entries.push([key, withoutReasoning(part)]);
  }
  return Object.fromEntries(entries);
}


// Persona settings can change while a facet or the loopback importer is live.
export function capturedRecord(record, captureReasoning) {
  const enabled = typeof captureReasoning === 'function' ? captureReasoning() : captureReasoning;
  return enabled === false ? withoutReasoning(record) : record;
}
