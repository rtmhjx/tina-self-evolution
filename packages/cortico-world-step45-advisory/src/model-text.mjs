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
export const started = { zh: '离线计数与回执分析已载入。', en: 'Offline counter and receipt analysis loaded.' };
export const summaries = {
  step45_brief: { zh: '按出现次数列出所给快照中的改进线索。', en: 'Rank supplied counters.' },
  step45_route: { zh: '按时间顺序归类同一任务的回执。', en: 'Classify a task’s receipt history.' },
  step45_measure: { zh: '比较两组计数，标出观测范围和时间是否可比。', en: 'Compare two sets of counters and their observation windows.' },
};

const count = { type: 'number', minimum: 0 };
const label = { type: 'string', minLength: 1 };
const counters = ['baseCalls', 'baseHits', 'baseFailures', 'calls', 'hours', 'hits', 'failures'];
// These optional scope records use the same four keys. checkScope validates
// their identities together, including the two target build references.
const arm = { type: 'object', description: '{stream,model,build,unit}' };

export const STEP45_TOOL_DECLS = Object.freeze([
  {
    name: 'step45_brief', tags: ['read'],
    description: 'Rank counters, null if empty.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['stats'],
      properties: {
        stats: { type: 'object', description: 'summary.{totalCalls,realFailedCalls}, repairLoop.callsInLoops, waste.{duplicateCalls,emptyTail0bCount}, source?' },
      },
    },
  },
  {
    name: 'step45_route', tags: ['read'],
    description: 'Classify one task in time order. Hints only.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['events'],
      properties: {
        events: { type: 'array', items: { type: 'object' }, description: '{tool,receipt?,error?,failed?,running?,duplicate?}' },
      },
    },
  },
  {
    name: 'step45_measure', tags: ['read'],
    description: 'Compare rates. Reference uses trace scopes, effective_call unit and no overlap. Local thresholds are descriptive.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['taskId', 'digest', 'topic', ...counters],
      properties: {
        taskId: label, digest: label, topic: label,
        ...Object.fromEntries(counters.map(key => [key, count])),
        minCalls: count, minHours: count, minFloor: count, policy: { type: 'string', enum: ['either', 'both'] },
        source: { type: 'string', enum: SOURCES },
        scope: { type: 'object', description: 'Target {stream,model,baseBuild,build,unit}' },
        baseScope: arm, sampleScope: arm, overlap: { type: 'boolean', description: 'Concurrent changes.' },
      },
    },
  },
]);
