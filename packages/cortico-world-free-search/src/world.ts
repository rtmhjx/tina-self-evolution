/** 免费搜索 World：9 家免 key 引擎、串行回退或并行聚合。 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { nowIso } from 'cortico/core/util.ts';
import {
  ENGINE_IDS,
  FREE_SEARCH_CONFIG_GROUP,
  FREE_SEARCH_ID,
  FREE_SEARCH_LABEL,
  TIME_RANGES,
  type EngineId,
  type FreeSearchConfigSection,
  type TimeRange,
} from './config.ts';
import { FreeSearchRunner } from './search.ts';
import { MODEL_TEXT, TOOL_TEXT, searchReceipt, type ModelLanguage } from './model-text.ts';
import { CHECK_LABEL } from './status.ts';
import { PROMPT_LABELS } from './strings.ts';

const ENV_PROMPTS = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};
const ENV_PROMPT_KEY = `worlds.${FREE_SEARCH_ID}.envPrompt`;
const MAX_RESULTS = 10;
const DEFAULT_MAX_RESULTS = 5;

export const FREE_SEARCH_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'free_search',
    description: TOOL_TEXT.description,
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: TOOL_TEXT.query },
        engine: {
          type: 'string',
          enum: [...ENGINE_IDS],
          description: TOOL_TEXT.engine,
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_RESULTS,
          default: DEFAULT_MAX_RESULTS,
          description: TOOL_TEXT.maxResults,
        },
        time_range: {
          type: 'string',
          enum: [...TIME_RANGES],
          default: 'any',
          description: TOOL_TEXT.timeRange,
        },
      },
      required: ['query'],
    },
  },
];

export interface FreeSearchWorldOptions {
  /** `worlds.free-search` 活引用；每次搜索现读。 */
  cfg: FreeSearchConfigSection;
  timezone: string;
  /** Independent of the language sent to search engines. */
  modelLanguage?: () => ModelLanguage;
  /** 测试可注入；生产每个实例一份。 */
  runner?: FreeSearchRunner;
}

export class FreeSearchWorld implements World {
  readonly id = FREE_SEARCH_ID;
  private readonly runner: FreeSearchRunner;

  constructor(private readonly opts: FreeSearchWorldOptions) {
    this.runner = opts.runner ?? new FreeSearchRunner();
  }

  private get language(): ModelLanguage {
    return this.opts.modelLanguage?.() === 'en' ? 'en' : 'zh';
  }

  envPromptVars(): Record<string, string> {
    const t = MODEL_TEXT[this.language];
    const cfg = this.opts.cfg;
    // A previous failure does not bar the next attempt once its cooldown ends.
    const eligible = this.runner.checkpoints(cfg)
      .filter(({ state }) => state !== 'off' && state !== 'cooling')
      .map(({ id }) => id);
    return {
      'free_search.availableEngines': eligible.join(t.separator) || t.none,
      'free_search.searchMode': cfg.searchMode,
    };
  }

  tools(): ToolDef[] {
    return [{ ...FREE_SEARCH_TOOL_DECLS[0], handler: this.searchHandler.bind(this) }];
  }

  private lamps(): NonNullable<WorldWebUiDecl['lamps']> {
    const checkpoints = this.runner.checkpoints(this.opts.cfg);
    const enabled = checkpoints.filter((point) => point.state !== 'off');
    const ready = enabled.filter((point) => point.state === 'ready' || point.state === 'anonymous');
    const blocked = enabled.filter((point) => point.state === 'cooling' || point.state === 'failed');
    const failed = checkpoints.filter((point) => point.state === 'failed');
    return [
      {
        label: '引擎',
        state: ready.length > 0 ? 'online' : (enabled.length > 0 ? 'error' : 'offline'),
        hint: blocked.length
          ? `${ready.length}/${enabled.length} 家可用，${blocked.map((point) => point.label).join('、')} 被挡。`
          : `${ready.length}/${enabled.length} 家可用。`,
      },
      {
        label: '上次调用',
        state: this.runner.ledger.size === 0 ? 'offline' : (failed.length > 0 ? 'error' : 'online'),
        hint: this.runner.ledger.size === 0
          ? '本进程还没有调用过 free_search。'
          : (this.runner.lastUsedEngine
            ? `上次用 ${this.runner.lastUsedEngine} 拿到结果。`
            : `已记录 ${this.runner.ledger.size} 家，暂无成功结果。`),
      },
    ];
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const checkpoints = this.runner.checkpoints(this.opts.cfg);
    const labels = PROMPT_LABELS[language];
    return {
      label: FREE_SEARCH_LABEL,
      lamps: this.lamps(),
      badges: checkpoints.map((point) => ({
        label: point.label,
        value: CHECK_LABEL[point.state],
        tone: point.state === 'ready'
          ? 'on'
          : (point.state === 'anonymous' ? 'plain' : 'off'),
      })),
      config: [FREE_SEARCH_CONFIG_GROUP],
      promptDocs: [
        {
          key: ENV_PROMPT_KEY,
          title: labels.title,
          description: labels.description,
          path: ENV_PROMPTS[this.language],
          role: 'envPrompt',
          vars: [
            { name: 'free_search.availableEngines', description: labels.engines },
            { name: 'free_search.searchMode', description: labels.mode },
          ],
        },
      ],
    };
  }

  async start(host: WorldHost): Promise<void> {
    await host.pushEvent({
      type: `${FREE_SEARCH_ID}.started`,
      source: this.id,
      origin: 'internal',
      senderKey: this.id,
      ts: nowIso(this.opts.timezone),
      // The engine list belongs to the live prompt. Mounting alone neither
      // verifies network availability nor warrants a model request.
      text: 'free_search mounted. 已挂载搜索工具。',
    }, { deliver: false });
  }

  async stop(): Promise<void> {}

  private async searchHandler(args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    const language = this.language;
    const t = MODEL_TEXT[language];
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) return { text: t.missing, failed: true };
    const maxResults = typeof args.max_results === 'number' && Number.isFinite(args.max_results)
      ? Math.min(MAX_RESULTS, Math.max(1, Math.floor(args.max_results)))
      : DEFAULT_MAX_RESULTS;
    const engineRaw = typeof args.engine === 'string' ? args.engine.trim() : '';
    if (engineRaw && !(ENGINE_IDS as readonly string[]).includes(engineRaw)) {
      return {
        text: t.invalid('engine', ENGINE_IDS),
        failed: true,
      };
    }
    const timeRaw = typeof args.time_range === 'string' ? args.time_range.trim() : 'any';
    if (!(TIME_RANGES as readonly string[]).includes(timeRaw)) {
      return {
        text: t.invalid('time_range', TIME_RANGES),
        failed: true,
      };
    }
    const cfg = { ...this.opts.cfg, maxResults };
    const outcome = await this.runner.run(
      query,
      cfg,
      engineRaw ? engineRaw as EngineId : undefined,
      ctx?.signal,
      timeRaw as TimeRange,
    );
    // The runner uses a placeholder ID when all sources are off. Do not attribute a query to it.
    const configError = outcome.failures.some((f) => f.kind === 'config');
    const checkpoints = configError ? this.runner.checkpoints(cfg) : [];
    const hasEngine = !configError || !!engineRaw || checkpoints.some((p) => p.state !== 'off');
    const cooling = checkpoints.some((p) => p.id === engineRaw && p.state === 'cooling') ? [engineRaw] : outcome.cooling;
    const allFailed = !outcome.hits.length && outcome.failures.length > 0
      && (outcome.attempted.length === 0 || outcome.failures.length >= outcome.attempted.length);
    return {
      text: searchReceipt(outcome, timeRaw as TimeRange, language, cooling, hasEngine),
      ...(allFailed ? { failed: true as const } : {}),
    };
  }
}
