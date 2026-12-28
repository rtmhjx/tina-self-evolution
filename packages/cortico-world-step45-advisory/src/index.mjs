/**
 * Cortico 0.3.0 World entry point (cortico.kind = 'world', cortico.api = 6).
 * Read-only advisory Step 4/5 extension skeleton with zero production side effects.
 */
import { fileURLToPath } from 'node:url';
import { DEFAULT_MIN_FLOOR, buildBriefFromStats, classifyReceipt, evaluateMeasure, isNonNegNum, routeAdvice } from './core.mjs';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export const STEP45_DEFAULTS = Object.freeze({
  enabled: false,
  minCalls: 1000,
  minHours: 24,
});

export const STEP45_TOOL_DECLS = Object.freeze([
  {
    name: 'step45_brief',
    description: 'Build a compact Step 4/5 candidate improvement brief from aggregated counters without echoing raw receipts.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        stats: { type: 'object', description: 'Aggregated summary/repairLoop/waste counters.' },
      },
      required: ['stats'],
    },
  },
  {
    name: 'step45_route',
    description: 'Return non-blocking advisory routing action for chronological job events.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        events: { type: 'array', description: 'Chronological job event objects.' },
      },
      required: ['events'],
    },
  },
  {
    name: 'step45_measure',
    description: 'Evaluate candidate metrics against baseline and return observe, withdraw, or request-review (human gate).',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string' },
        digest: { type: 'string' },
        topic: { type: 'string' },
        baseCalls: { type: 'number' },
        baseHits: { type: 'number' },
        baseFailures: { type: 'number' },
        calls: { type: 'number' },
        hours: { type: 'number' },
        hits: { type: 'number' },
        failures: { type: 'number' },
        minCalls: { type: 'number' },
        minHours: { type: 'number' },
      },
      required: ['taskId', 'digest', 'topic', 'baseCalls', 'baseHits', 'baseFailures', 'calls', 'hours', 'hits', 'failures'],
    },
  },
]);

export class Step45World {
  id = 'step45';

  constructor(opts = {}) {
    this.cfg = { ...STEP45_DEFAULTS, ...(opts.cfg ?? {}) };
  }

  tools() {
    return [
      {
        ...STEP45_TOOL_DECLS[0],
        handler: async (args) => JSON.stringify(buildBriefFromStats(args.stats)),
      },
      {
        ...STEP45_TOOL_DECLS[1],
        handler: async (args) => JSON.stringify(routeAdvice(args.events)),
      },
      {
        ...STEP45_TOOL_DECLS[2],
        handler: async (args) =>
          JSON.stringify(
            evaluateMeasure({
              ...args,
              minFloor: DEFAULT_MIN_FLOOR,
              minCalls: args.minCalls ?? this.cfg.minCalls,
              minHours: args.minHours ?? this.cfg.minHours,
            })
          ),
      },
    ];
  }

  envPromptVars() { return {}; }

  webUi() {
    return {
      config: [],
      promptDocs: [
        {
          key: 'worlds.step45.envPrompt',
          title: 'Step 4/5 · Advisory',
          description: 'Read-only advisory brief, routing hint, and human-gated measure check.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [],
        },
      ],
    };
  }

  async start(host) {
    if (host && typeof host.pushEvent === 'function') {
      await host.pushEvent({
        type: 'step45.started',
        ts: new Date().toISOString(),
        source: this.id,
        origin: 'internal',
        senderKey: this.id,
        text: 'Step 4/5 advisory World mounted (read-only).',
      }, { deliver: false });
    }
  }

  async stop() {}
}

export const STEP45 = {
  id: 'step45',
  label: 'Step 4/5 Advisory',
  defaults: () => ({ ...STEP45_DEFAULTS }),
  create: (ctx = {}) => new Step45World({ cfg: ctx.cfg }),
  describe: {
    tools: STEP45_TOOL_DECLS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      tags: t.tags,
      summary: {
        zh: t.description,
        en: t.description,
      },
    })),
    events: [
      {
        type: 'step45.started',
        description: {
          zh: 'Step 4/5 只读建议 World 已挂载。',
          en: 'Step 4/5 read-only advisory World mounted.',
        },
      },
    ],
  },
};

export default STEP45;
export { buildBriefFromStats, classifyReceipt, evaluateMeasure, isNonNegNum, routeAdvice };
