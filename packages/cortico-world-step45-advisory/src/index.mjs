import { buildBriefFromStats, evaluateMeasure, routeAdvice, thresholds } from './core.mjs';
import { STEP45_TOOL_DECLS, modelLanguage, promptPaths, started, summaries } from './model-text.mjs';
import { uiStrings } from './strings.mjs';

export { STEP45_TOOL_DECLS };
export { buildBriefFromStats, classifyReceipt, evaluateMeasure, isFailedReceipt, isNonNegNum, routeAdvice, scoreEvidence } from './core.mjs';
export const STEP45_DEFAULTS = Object.freeze({ enabled: false, ...thresholds() });

export class Step45World {
  id = 'step45';

  constructor(ctx = {}) {
    this.ctx = ctx;
    this.cfg = { ...STEP45_DEFAULTS, ...ctx.cfg };
    this.window = thresholds(this.cfg);
  }

  tools() {
    const run = {
      step45_brief: args => buildBriefFromStats(args.stats),
      step45_route: args => routeAdvice(args.events),
      step45_measure: args => evaluateMeasure({ ...this.window, ...args }),
    };
    return STEP45_TOOL_DECLS.map(spec => ({
      ...spec,
      handler: async (args = {}) => JSON.stringify(run[spec.name](args)),
    }));
  }

  envPromptVars() { return {}; }

  webUi(language = 'zh') {
    return {
      config: [],
      promptDocs: [{
        key: 'worlds.step45.envPrompt', role: 'envPrompt', vars: [],
        title: 'Step 4/5', description: uiStrings(language),
        path: promptPaths[modelLanguage(this.ctx)],
      }],
    };
  }

  async start(host) {
    await host?.pushEvent?.({
      type: 'step45.started', ts: new Date().toISOString(), source: this.id,
      origin: 'internal', senderKey: this.id, text: started[modelLanguage(this.ctx)],
    }, { deliver: false });
  }

  async stop() {}
}

export const STEP45 = {
  id: 'step45', label: 'Step 4/5 Advisory',
  defaults: () => ({ ...STEP45_DEFAULTS }),
  preflight: ctx => { thresholds(ctx?.cfg); },
  create: ctx => new Step45World(ctx),
  describe: {
    tools: STEP45_TOOL_DECLS.map(spec => ({ ...spec, summary: summaries[spec.name] })),
    events: [{ type: 'step45.started', description: started }],
  },
};

export default STEP45;
