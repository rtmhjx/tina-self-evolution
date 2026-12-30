import { fileURLToPath } from 'node:url';
import { SOURCES } from './evidence.mjs';

export function modelLanguage(ctx) {
  const value = typeof ctx?.modelLanguage === 'function' ? ctx.modelLanguage() : ctx?.modelLanguage;
  return (value ?? ctx?.cfg?.modelLanguage) === 'en' ? 'en' : 'zh';
}

export const promptPaths = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};
export const started = { zh: '离线删减试验与回放比较已载入。', en: 'Offline removal tests and replay comparisons loaded.' };
export const summaries = {
  step5_ablate: { zh: '在副本中移除一条提示或一个工具签名，计算实际字节差。', en: 'Remove one prompt line or tool signature from a copy.' },
  step5_replay: { zh: '配对比较同一批记录，列出结果和成本的覆盖范围。', en: 'Compare corresponding cases and report cost coverage.' },
};

export const STEP5_TOOL_DECLS = Object.freeze([
  {
    name: 'step5_ablate', tags: ['read'],
    description: 'Remove one line or tool from a copy. Compare UTF-8 bytes, UTF-16 lengths and SHA-256.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['index'],
      properties: {
        lines: { type: 'array', items: { type: 'string' }, minItems: 1 },
        tools: { type: 'array', minItems: 1, items: { type: 'object' }, description: 'Unique {name,description,parameters}.' },
        index: { type: 'integer', minimum: 0, description: 'Zero-based.' },
        limit: { type: ['number', 'null'], minimum: 0, description: 'Output UTF-16 budget.' },
        normalizeEol: { type: 'boolean', description: 'Prompt only, default true.' },
        includeCandidate: { type: 'boolean', description: 'Return copy. Default true for lines, false for tools.' },
      },
    },
  },
  {
    name: 'step5_replay', tags: ['read'],
    description: 'Offline paired costs use resolved cases, candidate minus baseline.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['cases', 'observations'],
      properties: {
        cases: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 } },
        observations: {
          type: 'object',
          description: 'adapter > ID > [passed,tokens,ms,rounds] or object with those keys. passed may be null or derived from tool + receipt. inputTokens + outputTokens can supply tokens.',
        },
        baseline: { type: 'string', minLength: 1 },
        source: { type: 'string', enum: SOURCES },
        allowNullTokens: { type: 'boolean', description: 'Track missing counts.' },
        promptCharsSaved: { type: ['number', 'null'], minimum: 0, description: 'Estimated per round.' },
      },
    },
  },
]);
