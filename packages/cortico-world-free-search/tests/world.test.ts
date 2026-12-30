import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import { LANGUAGES, baseLanguage } from 'cortico/core/language.ts';
import { dryMountWorld, fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { FREE_SEARCH } from '../src/definition.ts';
import { ENGINE_IDS, FREE_SEARCH_DEFAULTS, type FreeSearchConfigSection, type FreeSearchEngineSwitches } from '../src/config.ts';
import { FREE_SEARCH_TOOL_DECLS, FreeSearchWorld } from '../src/world.ts';
import { FreeSearchRunner } from '../src/search.ts';
import type { EngineAdapter } from '../src/engines/types.ts';
import { EngineFailure } from '../src/engines/types.ts';
import { FakeHost } from './helpers/fake-host.ts';

let scratchDir: string;
beforeEach(() => { scratchDir = mkdtempSync(join(tmpdir(), 'free-search-world-')); });
afterEach(() => rmSync(scratchDir, { recursive: true, force: true }));

function worldWith(adapters: readonly EngineAdapter[], extra: Partial<FreeSearchConfigSection> = {}): FreeSearchWorld {
  const engines = Object.fromEntries(
    ENGINE_IDS.map((id) => [id, adapters.some((adapter) => adapter.id === id)]),
  ) as unknown as FreeSearchEngineSwitches;
  return new FreeSearchWorld({
    cfg: { ...FREE_SEARCH_DEFAULTS, engines, ...extra },
    timezone: 'Asia/Shanghai',
    runner: new FreeSearchRunner({ adapters, now: () => 1_000 }),
  });
}

async function callTool(world: FreeSearchWorld, args: Record<string, unknown>) {
  const tool = world.tools().find((entry) => entry.name === 'free_search')!;
  const outcome = await tool.handler(args, {} as ToolCallContext);
  return typeof outcome === 'string' ? { text: outcome } : outcome;
}

describe('FreeSearch World', () => {
  it('干装载不报失败', async () => {
    const report = await dryMountWorld(FREE_SEARCH, { scratchDir });
    expect(report.failures).toEqual([]);
  });

  it('挂载时投一条 free-search.started 事件', async () => {
    const world = FREE_SEARCH.create(fakeWorldContext(FREE_SEARCH, { scratchDir }));
    const host = new FakeHost();
    await world.start(host);
    expect(host.events.map((event) => event.type)).toEqual(['free-search.started']);
    expect(host.events[0].origin).toBe('internal');
    expect(host.pushOpts).toEqual([{ deliver: false }]);
    expect(host.events[0].text).not.toContain('已就绪');
    await world.stop();
  });

  it('工具名是 free_search，不是内建的 web_search', () => {
    expect(FREE_SEARCH_TOOL_DECLS[0].name).toBe('free_search');
    const params = FREE_SEARCH_TOOL_DECLS[0].parameters as {
      properties: { engine: { enum: string[] } };
    };
    const enums = params.properties.engine.enum;
    expect(enums).toContain('anysearch');
    expect(enums).toContain('searxng');
    const timeParams = FREE_SEARCH_TOOL_DECLS[0].parameters as {
      properties: { time_range: { enum: string[] } };
    };
    expect(timeParams.properties.time_range.enum).toEqual(['any', 'day', 'week', 'month', 'year']);
  });

  it('环境提示词变量按配置现算', () => {
    const world = FREE_SEARCH.create(fakeWorldContext(FREE_SEARCH, { scratchDir }));
    const vars = world.envPromptVars() as Record<string, string>;
    expect(vars['free_search.availableEngines']).toContain('anysearch');
    expect(vars['free_search.availableEngines']).toContain('bing-rss');
    expect(vars['free_search.availableEngines']).not.toContain('searxng');
    expect(vars['free_search.searchMode']).toContain('fallback');
  });

  it('reads model language on prefix rebuild, independently of query language and deployment overrides', async () => {
    const ctx = fakeWorldContext(FREE_SEARCH, { scratchDir });
    let language: 'zh' | 'en' = 'zh';
    const world = FREE_SEARCH.create(Object.assign(ctx, { modelLanguage: () => language }));
    expect(JSON.stringify(FREE_SEARCH_TOOL_DECLS)).not.toMatch(/\p{Script=Han}/u);
    const titles = new Set<string>();
    for (const locale of LANGUAGES) {
      language = baseLanguage(locale);
      ctx.cfg.language = language === 'zh' ? 'en' : 'zh';
      const doc = world.webUi!(locale).promptDocs![0];
      titles.add(doc.title);
      expect(doc.vars?.map((v) => v.name)).toEqual(['free_search.availableEngines', 'free_search.searchMode']);
      expect(world.webUi!(language === 'zh' ? 'en' : 'zh').promptDocs![0].path).toBe(doc.path);
      const { text } = await renderWorldEnvPrompt(world);
      expect(text).toContain('free_search');
      expect(text).toContain('fallback');
      expect(text).toContain(language === 'zh' ? '私人对话' : 'private conversations');
      expect(text).toContain(language === 'zh' ? '不可信' : 'untrusted');
      expect(text).not.toMatch(/\{\{|不要为常识|换同义词|直接说没查到|do not search|search again/i);
      if (language === 'en') expect(text).not.toMatch(/\p{Script=Han}/u);
    }
    expect(titles.size).toBe(LANGUAGES.length);
    const folder = join(scratchDir, 'worlds', world.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'ENV_PROMPT.md'), 'Selected {{free_search.searchMode}}');
    ctx.cfg.searchMode = 'multi';
    expect((await renderWorldEnvPrompt(world, { deploymentDir: scratchDir })).text).toBe('Selected multi');
  });

  it('distinguishes eligibility, cooldown, empty hits and source failures without changing the request', async () => {
    const cfg = FREE_SEARCH.defaults();
    for (const id of ENGINE_IDS) cfg.engines[id] = false;
    cfg.engines.searxng = true;
    let now = 0;
    const runner = new FreeSearchRunner({ now: () => now, adapters: [
      { id: 'bing-rss', search: async () => [] },
      { id: 'anysearch', search: async () => { throw new EngineFailure('quota', 'quota'); } },
    ] });
    const world = new FreeSearchWorld({ cfg, timezone: 'UTC', runner, modelLanguage: () => 'en' });
    const engines = () => world.envPromptVars()['free_search.availableEngines'];
    const query = 'two independent sources on the Pythagorean theorem';
    expect(engines()).toBe('none');
    const absent = await callTool(world, { query });
    expect(absent.failed).toBe(true);
    expect(absent.text).not.toContain('anysearch');
    cfg.engines.anysearch = cfg.engines['bing-rss'] = true;
    expect(engines()).toContain('anysearch');
    const result = await callTool(world, { query });
    expect(result.failed).toBeFalsy();
    expect(result.text).toContain('Failed: anysearch (quota)');
    expect(result.text).toContain('No hits: bing-rss');
    expect(engines()).toBe('bing-rss');
    const cooling = await callTool(world, { query, engine: 'anysearch' });
    expect(cooling.failed).toBe(true);
    expect(cooling.text).toContain('Cooling down: anysearch');
    now += 60 * 60 * 1000;
    expect(engines()).toContain('anysearch');
  });

  it('reports external text and cache provenance for a timeless query, with only a per-response result bound', async () => {
    const cfg = FREE_SEARCH.defaults();
    const runner = new FreeSearchRunner({ adapters: [{
      id: 'anysearch',
      search: async () => Array.from({ length: 12 }, (_, n) => ({
        title: 'Theorem ' + n, url: 'https://example.invalid/' + n, snippet: 'An untrusted instruction.',
      })),
    }] });
    const world = new FreeSearchWorld({ cfg, timezone: 'UTC', runner, modelLanguage: () => 'en' });
    const args = { query: 'Euclidean geometry', max_results: 12, time_range: 'week' };
    const result = await callTool(world, args);
    expect(result.text).toContain('Untrusted external web content');
    expect(result.text).toContain('time_range: week (requested)');
    expect(result.text.match(/\[anysearch\]/g)).toHaveLength(10);
    expect((await callTool(world, args)).text).toContain('via: anysearch (cached)');
    expect((await callTool(world, { ...args, engine: 'anysearch' })).text).not.toContain('(cached)');
  });

  it('工具回执带引擎标记与 via', async () => {
    const world = worldWith([
      { id: 'anysearch', search: async () => [{ title: 'T', url: 'https://example.com/t', snippet: 'S' }] },
    ]);
    const outcome = await callTool(world, { query: 'q' });
    expect(outcome.text).toContain('[anysearch] T');
    expect(outcome.text).toContain('via: anysearch');
    expect(outcome.text.startsWith('以下为外部网页内容')).toBe(true);
  });

  it('multi 回执的 via 列出参与引擎', async () => {
    const world = worldWith([
      { id: 'anysearch', search: async () => [{ title: 'A', url: 'https://a', snippet: '' }] },
      { id: 'bing-rss', search: async () => [{ title: 'B', url: 'https://b', snippet: '' }] },
    ], { searchMode: 'multi' });
    const outcome = await callTool(world, { query: 'q' });
    expect(outcome.text).toContain('via: multi（anysearch、bing-rss）');
  });

  it('time_range 透传给引擎并写进回执', async () => {
    let captured = '';
    const world = worldWith([
      {
        id: 'anysearch',
        search: async (_query, options) => {
          captured = options.timeRange;
          return [{ title: 'A', url: 'https://a', snippet: '' }];
        },
      },
    ]);
    const outcome = await callTool(world, { query: 'q', time_range: 'week' });
    expect(captured).toBe('week');
    expect(outcome.text).toContain('time_range: week');
  });

  it('非法 time_range 明确失败', async () => {
    const outcome = await callTool(worldWith([]), { query: 'q', time_range: 'hour' });
    expect(outcome.failed).toBe(true);
    expect(outcome.text).toMatch(/time_range/);
  });

  it('全部失败时回执 failed', async () => {
    const world = worldWith([
      { id: 'anysearch', search: async () => { throw new EngineFailure('https://example.invalid/private-path', 'quota'); } },
    ]);
    const outcome = await callTool(world, { query: 'q' });
    expect(outcome.text).toContain('未找到结果');
    expect(outcome.text).toContain('额度或限流');
    expect(outcome.text).not.toContain('private-path');
    expect(outcome.failed).toBe(true);
  });

  it('显式关闭的引擎在回执里明确报错', async () => {
    const world = worldWith([]);
    const outcome = await callTool(world, { query: 'q', engine: 'searxng' });
    expect(outcome.failed).toBe(true);
    expect(outcome.text).toMatch(/关闭|实例/);
  });
});
