import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import { FREE_SEARCH_DEFAULTS, FREE_SEARCH_ID, FREE_SEARCH_LABEL, type FreeSearchConfigSection } from './config.ts';
import { FREE_SEARCH_TOOL_DECLS, FreeSearchWorld, type FreeSearchWorldOptions } from './world.ts';

export const FREE_SEARCH: WorldDefinition<FreeSearchConfigSection> = {
  id: FREE_SEARCH_ID,
  label: FREE_SEARCH_LABEL,
  defaults: () => ({
    ...FREE_SEARCH_DEFAULTS,
    engines: { ...FREE_SEARCH_DEFAULTS.engines },
  }),
  create(ctx) {
    const { modelLanguage } = ctx as typeof ctx & Pick<FreeSearchWorldOptions, 'modelLanguage'>;
    return new FreeSearchWorld({ cfg: ctx.cfg, timezone: ctx.timezone, modelLanguage });
  },
  describe: {
    tools: describeTools(FREE_SEARCH_TOOL_DECLS, {
      free_search: {
        zh: '用多个免 key 搜索引擎搜索网页，返回标题、网址和摘要。',
        en: 'Searches the web through multiple keyless engines and returns titles, URLs and snippets.',
      },
    }),
    events: [
      {
        type: `${FREE_SEARCH_ID}.started`,
        description: { zh: '免费搜索 World 挂载记录，仅归档。', en: 'Archive-only record that the free-search World was mounted.' },
      },
    ],
  },
};
