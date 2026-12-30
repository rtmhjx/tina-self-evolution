import { BASE_GUIDANCE, GUIDANCE_RULES } from './model-text.mjs';

export const GUIDANCE_VERSION = 2;
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_MEMORY_GUIDANCE' });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Profile selection is explicit. No model ranking, inference, tools or I/O. */
export function normalizeMemoryGuidance(value = {}) {
  if (!isObject(value)) throw invalid('memoryGuidance must be an object');
  const mode = value.mode === undefined ? 'minimal' : value.mode;
  if (!['minimal', 'guided'].includes(mode)) throw invalid('memoryGuidance.mode must be minimal or guided');
  const overrides = value.rules === undefined ? {} : value.rules;
  if (!isObject(overrides)) throw invalid('memoryGuidance.rules must be an object');
  for (const [key, enabled] of Object.entries(overrides)) {
    if (!Object.hasOwn(GUIDANCE_RULES, key)) throw invalid(`Unknown memory guidance rule: ${key}`);
    if (typeof enabled !== 'boolean') throw invalid(`memoryGuidance.rules.${key} must be boolean`);
  }
  return Object.freeze({
    mode,
    rules: Object.freeze(Object.fromEntries(Object.keys(GUIDANCE_RULES).map(key => [key, overrides[key] ?? true]))),
  });
}

/** This is a value snapshot; the Persona decides when to persist it per session. */
export function buildMemoryGuidance(value) {
  const normalized = normalizeMemoryGuidance(value);
  const lines = [BASE_GUIDANCE];
  if (normalized.mode === 'guided') {
    for (const [key, text] of Object.entries(GUIDANCE_RULES)) {
      if (normalized.rules[key]) lines.push(text);
    }
  }
  return Object.freeze({
    version: GUIDANCE_VERSION,
    ...normalized,
    segment: Object.freeze({
      title: 'Memory and evidence',
      text: lines.join('\n'),
      sourceKey: 'selfMem.memoryGuidance',
    }),
  });
}
