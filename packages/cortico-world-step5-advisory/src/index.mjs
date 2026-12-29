/**
 * Cortico 0.3.0 World entry point (cortico.kind = 'world', cortico.api = 6).
 * Strictly read-only Step 5 offline prompt ablation and multi-adapter replay comparator.
 * Maintained by Coopanion Self Evolution.
 */
import { fileURLToPath } from 'node:url';
import {
  ablate,
  isFailedReceipt,
  isNonNegNum,
  kahanSum,
  replay,
  scoreReplayCase,
} from './core.mjs';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export const STEP5_DEFAULTS = Object.freeze({
  enabled: false,
  maxToolCases: 500,
});

const TOOL_SUMMARIES = Object.freeze({
  step5_ablate: {
    zh: '单行提示消融：归一 EOL，返回净省字符、UTF-8 字节与 SHA-256。',
    en: 'Single-line prompt ablation with EOL normalization and SHA-256.',
  },
  step5_replay: {
    zh: '离线多适配器回放评分（≤maxToolCases）：Kahan 求和与成对回归矩阵。',
    en: 'Offline replay scoring (<= maxToolCases) with Kahan sum and paired deltas.',
  },
});

export const STEP5_TOOL_DECLS = Object.freeze([
  {
    name: 'step5_ablate',
    description: 'Remove one prompt line; return net chars saved, UTF-8 bytes, prefix, and SHA-256.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lines: {
          type: 'array',
          items: { type: 'string' },
          description: 'Rule-per-line prompt strings.',
        },
        index: {
          type: 'integer',
          minimum: 0,
          description: '0-based index to remove.',
        },
        limit: {
          type: ['number', 'null'],
          minimum: 0,
          description: 'Max UTF-16 chars for prefix.',
        },
        normalizeEol: {
          type: 'boolean',
          description: 'Normalize CRLF/CR to LF (default true).',
        },
      },
      required: ['lines', 'index'],
    },
  },
  {
    name: 'step5_replay',
    description: 'Score pre-recorded observations (<= maxToolCases) with Kahan sum and optional paired deltas.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cases: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description: 'Unique case IDs (<= maxToolCases; use ESM replay() for bulk).',
        },
        observations: {
          type: 'object',
          description: 'adapterName -> { caseId: [passed,tokens,ms,rounds] | {passed,tokens?,inputTokens?,outputTokens?,ms,rounds} }.',
          additionalProperties: {
            type: 'object',
            additionalProperties: {
              oneOf: [
                {
                  type: 'array',
                  minItems: 4,
                  maxItems: 4,
                  items: [
                    { type: 'boolean' },
                    { type: ['number', 'null'], minimum: 0 },
                    { type: 'number', minimum: 0 },
                    { type: 'number', minimum: 0 },
                  ],
                },
                {
                  type: 'object',
                  required: ['passed', 'ms', 'rounds'],
                  properties: {
                    passed: { type: 'boolean' },
                    tokens: { type: ['number', 'null'], minimum: 0 },
                    inputTokens: { type: ['number', 'null'], minimum: 0 },
                    outputTokens: { type: ['number', 'null'], minimum: 0 },
                    ms: { type: 'number', minimum: 0 },
                    rounds: { type: 'number', minimum: 0 },
                  },
                },
              ],
            },
          },
        },
        baseline: {
          type: 'string',
          minLength: 1,
          description: 'Baseline adapter key for paired deltas.',
        },
        allowNullTokens: {
          type: 'boolean',
          description: 'Allow null tokens and track missingTokenCases (default false).',
        },
        promptCharsSaved: {
          type: ['number', 'null'],
          minimum: 0,
          description: 'Chars saved per round for estimatedPromptCharsSaved.',
        },
      },
      required: ['cases', 'observations'],
    },
  },
]);

function resolveMaxToolCases(cfg) {
  const raw = cfg?.maxToolCases ?? STEP5_DEFAULTS.maxToolCases;
  if (!Number.isInteger(raw) || raw < 1) {
    throw new TypeError('cfg.maxToolCases must be a positive integer');
  }
  return raw;
}

function runReplayFromToolArgs(rawArgs, cfg) {
  const args = rawArgs ?? {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('arguments must be an object');
  }
  const { cases, observations, baseline, allowNullTokens, promptCharsSaved } = args;
  if (!Array.isArray(cases)) {
    throw new TypeError('cases must be an array of unique case IDs');
  }
  const maxToolCases = resolveMaxToolCases(cfg);
  if (cases.length > maxToolCases) {
    throw new RangeError(
      `step5_replay tool call received ${cases.length} cases, exceeding maxToolCases (${maxToolCases}). `
      + "For bulk 10k+ benchmarks, run offline via ESM import: import { replay } from 'cortico-world-step5-advisory'.",
    );
  }
  if (!observations || typeof observations !== 'object' || Array.isArray(observations)) {
    throw new TypeError('observations must be an object');
  }
  const adapters = Object.create(null);
  for (const [name, table] of Object.entries(observations)) {
    if (!table || typeof table !== 'object' || Array.isArray(table)) {
      throw new TypeError(`observations.${name} must be an object`);
    }
    adapters[name] = (caseId) => (Object.hasOwn(table, caseId) ? table[caseId] : undefined);
  }
  return replay(cases, adapters, { baseline, allowNullTokens, promptCharsSaved });
}

export class Step5World {
  id = 'step5';

  constructor(opts = {}) {
    this.cfg = { ...STEP5_DEFAULTS, ...(opts.cfg ?? {}) };
    resolveMaxToolCases(this.cfg);
  }

  envPromptVars() {
    return {};
  }

  preflight() {
    resolveMaxToolCases(this.cfg);
    return { ok: true };
  }

  tools() {
    return [
      {
        ...STEP5_TOOL_DECLS[0],
        handler: async (rawArgs) => {
          const args = rawArgs ?? {};
          return JSON.stringify(
            ablate(args.lines, args.index, {
              limit: args.limit ?? null,
              normalizeEol: args.normalizeEol ?? true,
            }),
          );
        },
      },
      {
        ...STEP5_TOOL_DECLS[1],
        handler: async (rawArgs) => JSON.stringify(runReplayFromToolArgs(rawArgs, this.cfg)),
      },
    ];
  }

  webUi() {
    return {
      config: [
        {
          id: 'step5-limits',
          owner: 'world:step5',
          schema: {
            type: 'object',
            title: 'Step 5 Advisory',
            description: 'Offline ablation and replay slice guardrails.',
            properties: {
              'worlds.step5.maxToolCases': {
                type: 'integer',
                title: 'Max tool-call replay cases',
                description: 'Maximum cases accepted by step5_replay tool calls (bulk runs use ESM replay()).',
                minimum: 1,
                default: STEP5_DEFAULTS.maxToolCases,
              },
            },
          },
        },
      ],
      promptDocs: [
        {
          key: 'worlds.step5.envPrompt',
          title: 'Step 5 · Advisory',
          description: 'Read-only offline prompt ablation and multi-adapter replay comparator.',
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
        type: 'step5.started',
        ts: new Date().toISOString(),
        source: this.id,
        origin: 'internal',
        senderKey: this.id,
        text: 'Step 5 read-only advisory World mounted (offline ablate/replay).',
      });
    }
  }

  async stop() {}
}

export const STEP5 = {
  id: 'step5',
  label: 'Step 5 Advisory',
  defaults: () => ({ ...STEP5_DEFAULTS }),
  create: (ctx = {}) => new Step5World({ cfg: ctx.cfg }),
  describe: {
    tools: STEP5_TOOL_DECLS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      tags: t.tags,
      summary: { ...(TOOL_SUMMARIES[t.name] ?? { zh: t.description, en: t.description }) },
    })),
    events: [
      {
        type: 'step5.started',
        description: {
          zh: 'Step 5 只读建议 World 已挂载（含 EOL 归一消融、Kahan 求和、成对矩阵与工具上限）。',
          en: 'Step 5 read-only advisory World mounted (EOL-normalized ablate, Kahan replay, paired deltas, tool cap).',
        },
      },
    ],
  },
};

export default STEP5;
export {
  ablate,
  isFailedReceipt,
  isNonNegNum,
  kahanSum,
  replay,
  scoreReplayCase,
};