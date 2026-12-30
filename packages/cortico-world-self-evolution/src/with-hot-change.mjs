import { fileURLToPath } from 'node:url';
import { modelLanguage } from './model-text.mjs';

// The desktop supplies the bridge definition only for an explicitly combined deployment.
// No second registry or rule store. Preserve the standalone bridge's routing and hold semantics.
export function combinedWorkspace(files, bridge) {
  if (bridge?.id !== 'hot-change') throw new Error('Expected the Hot Change definition');
  const tools = [...files.describe.tools, ...bridge.describe.tools];
  const names = tools.map(tool => tool.name);
  if (new Set(names).size !== tools.length) throw new Error('Duplicate workspace tool name');
  function childContext(ctx) {
    const section = ctx.cfg?.hotChange;
    if (section?.enabled !== true || Array.isArray(section)) {
      throw new TypeError('Combined workspace requires hotChange.enabled=true. Restart after changing the deployment profile.');
    }
    const cfg = { ...bridge.defaults(), ...section };
    if (Array.isArray(cfg.reservedToolNames)) {
      cfg.reservedToolNames = [...new Set([...cfg.reservedToolNames, ...names])];
    }
    return {
      ...ctx, id: files.id, cfg,
      persist(patch) {
        ctx.persist?.({ hotChange: patch });
        Object.assign(cfg, patch);
      },
    };
  }
  const owner = 'world:workspace';
  return {
    id: files.id, label: files.label,
    describe: { tools, events: [...files.describe.events, ...bridge.describe.events] },
    defaults: () => ({ ...files.defaults(), hotChange: { ...bridge.defaults(), enabled: true } }),
    preflight(ctx) {
      files.preflight?.(ctx);
      bridge.preflight?.(childContext(ctx));
    },
    create(ctx) {
      const child = childContext(ctx);
      const work = files.create(ctx);
      const hot = bridge.create(child);
      async function stop(opts) {
        const results = await Promise.allSettled([hot, work].map(async part => part.stop(opts)));
        const errors = results.filter(item => item.status === 'rejected').map(item => item.reason);
        if (errors.length) throw new AggregateError(errors, 'Workspace shutdown failed');
      }
      return {
        id: files.id,
        tools: () => [...work.tools(), ...hot.tools()],
        envPromptVars: () => ({ ...work.envPromptVars(), ...hot.envPromptVars() }),
        webUi(language = 'zh') {
          const base = work.webUi(language);
          const extra = hot.webUi(language);
          const a = base.promptDocs[0], b = extra.promptDocs[0];
          const combined = work.envPromptVars() !== null;
          const path = modelLanguage(ctx) === 'en' ? '../HOT_PROMPT.en.md' : '../HOT_PROMPT.md';
          const label = language === 'zh' || language === 'zh-Hant' ? '工作区与热加载' : 'Workspace and Hot Change';
          return {
            ...extra, label, lamps: [...base.lamps, ...extra.lamps],
            config: extra.config.map(group => ({
              ...group, id: owner, owner,
              schema: {
                ...group.schema,
                properties: Object.fromEntries(Object.entries(group.schema.properties).map(([key, schema]) => {
                  if (!key.startsWith('worlds.hot-change.')) throw new Error('Unexpected Hot Change setting');
                  return [key.replace('worlds.hot-change.', 'worlds.workspace.hotChange.'), schema];
                })),
              },
            })),
            promptDocs: [{
              ...b, title: label, key: a.key,
              path: combined ? fileURLToPath(new URL(path, import.meta.url)) : b.path,
              vars: combined ? [...a.vars, ...b.vars] : b.vars,
            }],
          };
        },
        async start(host) {
          try {
            await work.start(host);
            await hot.start(host);
          } catch (error) {
            try { await stop(); }
            catch (cleanup) { throw new AggregateError([error, cleanup], 'Workspace startup failed'); }
            throw error;
          }
        },
        stop,
      };
    },
  };
}
