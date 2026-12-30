import { ablate, ablateTools, replay } from './core.mjs';
import { STEP5_TOOL_DECLS, modelLanguage, promptPaths, started, summaries } from './model-text.mjs';
import { uiStrings } from './strings.mjs';

export { STEP5_TOOL_DECLS };
export { ablate, ablateTools, isFailedReceipt, isNonNegNum, kahanSum, replay, scoreEvidence, scoreReplayCase } from './core.mjs';
export const STEP5_DEFAULTS = Object.freeze({ enabled: false, maxToolCases: null });

function resolveMaxToolCases(cfg) {
  const value = cfg?.maxToolCases;
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('cfg.maxToolCases must be a positive integer');
  return value;
}

function runRemoval({ lines, tools, index, limit, normalizeEol, includeCandidate = lines !== undefined }) {
  if ((lines === undefined) === (tools === undefined)) throw new TypeError('provide exactly one of lines or tools');
  if (typeof includeCandidate !== 'boolean') throw new TypeError('includeCandidate must be a boolean');
  const result = lines !== undefined
    ? ablate(lines, index, { limit, normalizeEol })
    : ablateTools(tools, index, { limit });
  if (!includeCandidate) {
    delete result.tools;
    delete result.prefix;
  }
  return result;
}

// Keep optional user budgets outside model arguments. Set the same limit
// on this instance's schema without changing another stream's definition.
function replaySpec(limit) {
  const spec = STEP5_TOOL_DECLS[1];
  if (limit === null) return spec;
  const { parameters } = spec;
  const { properties } = parameters;
  return {
    ...spec,
    parameters: {
      ...parameters,
      properties: { ...properties, cases: { ...properties.cases, maxItems: limit } },
    },
  };
}

function runReplay({ cases, observations, baseline, allowNullTokens, promptCharsSaved, source }, limit) {
  if (!Array.isArray(cases)) throw new TypeError('cases must be an array of unique case IDs');
  if (limit !== null && cases.length > limit) {
    throw new RangeError(`step5_replay received ${cases.length} cases, exceeding maxToolCases (${limit})`);
  }
  if (!observations || typeof observations !== 'object' || Array.isArray(observations)) {
    throw new TypeError('observations must be an object');
  }
  const adapters = Object.create(null);
  for (const [name, table] of Object.entries(observations)) {
    if (!table || typeof table !== 'object' || Array.isArray(table)) {
      throw new TypeError(`observations.${name} must be an object`);
    }
    adapters[name] = id => Object.hasOwn(table, id) ? table[id] : undefined;
  }
  return replay(cases, adapters, { baseline, allowNullTokens, promptCharsSaved, source });
}

export class Step5World {
  id = 'step5';

  constructor(ctx = {}) {
    this.ctx = ctx;
    this.cfg = { ...STEP5_DEFAULTS, ...ctx.cfg };
    this.limit = resolveMaxToolCases(this.cfg);
  }

  envPromptVars() { return {}; }

  preflight() {
    resolveMaxToolCases(this.cfg);
    return { ok: true };
  }

  tools() {
    return [
      { ...STEP5_TOOL_DECLS[0], handler: async args => JSON.stringify(runRemoval(args ?? {})) },
      { ...replaySpec(this.limit), handler: async args => JSON.stringify(runReplay(args ?? {}, this.limit)) },
    ];
  }

  webUi(language = 'zh') {
    const copy = uiStrings(language);
    return {
      config: [{
        id: 'step5-limits', owner: 'world:step5',
        schema: {
          type: 'object', title: 'Step 5', description: copy.description,
          properties: {
            'worlds.step5.maxToolCases': {
              // The host maps an empty numeric field to zero unless nullable.
              type: 'integer', minimum: 1, nullable: true,
              title: copy.budget, description: copy.budgetInfo,
            },
          },
        },
      }],
      promptDocs: [{
        key: 'worlds.step5.envPrompt', title: 'Step 5', description: copy.description,
        path: promptPaths[modelLanguage(this.ctx)], role: 'envPrompt', vars: [],
      }],
    };
  }

  async start(host) {
    await host?.pushEvent?.({
      type: 'step5.started', ts: new Date().toISOString(), source: this.id,
      origin: 'internal', senderKey: this.id, text: started[modelLanguage(this.ctx)],
    }, { deliver: false });
  }

  async stop() {}
}

export const STEP5 = {
  id: 'step5', label: 'Step 5 Advisory',
  defaults: () => ({ ...STEP5_DEFAULTS }),
  preflight: ctx => { resolveMaxToolCases(ctx?.cfg); },
  create: ctx => new Step5World(ctx),
  describe: {
    tools: STEP5_TOOL_DECLS.map(spec => ({ ...spec, summary: summaries[spec.name] })),
    events: [{ type: 'step5.started', description: started }],
  },
};

export default STEP5;
