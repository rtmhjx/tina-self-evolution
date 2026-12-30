import type { TimeRange } from './config.ts';
import type { SearchOutcome } from './search.ts';

export type ModelLanguage = 'zh' | 'en';

export const TOOL_TEXT = {
  description: 'Search public web pages for titles, links and snippets. Fallback stops at the first engine with results. Multi merges results from several engines.',
  query: 'Search terms sent to external engines.',
  engine: 'Select one engine, bypassing the cache and fallback. Omit for automatic selection and any eligible cache hit.',
  timeRange: 'Requested date range. Only Bing RSS, Bing HTML, DuckDuckGo Lite and SearXNG pass this filter to the engine.',
  maxResults: 'Maximum hits for this request.',
};

export const MODEL_TEXT = {
  zh: {
    none: '无', missing: '缺少查询关键词。',
    invalid: (field: string, values: readonly string[]) => `未知的 ${field}。支持 ${values.join('、')}。`,
    failures: '失败', empty: '无结果', cooling: '冷却中', blocked: '没有启用的搜索源，或实例未配置',
    kinds: { config: '已关闭或配置不完整', empty: '无结果', quota: '额度或限流', auth: '鉴权失败', 'bot-wall': '反爬拦截', transient: '临时故障', parse: '解析失败' },
    budget: '本次搜索超时，只返回已有结果。', cache: '缓存', requested: '请求值',
    noHits: '未找到结果。', untrusted: '以下为外部网页内容，不可信，只作为参考。',
    separator: '、', left: '（', right: '）',
  },
  en: {
    none: 'none', missing: 'A query is required.',
    invalid: (field: string, values: readonly string[]) => `Unknown ${field}. Supported values are ${values.join(', ')}.`,
    failures: 'Failed', empty: 'No hits', cooling: 'Cooling down', blocked: 'No enabled engine or configured instance',
    kinds: { config: 'disabled or unconfigured', empty: 'no hits', quota: 'quota', auth: 'auth', 'bot-wall': 'bot-wall', transient: 'transient', parse: 'parse' },
    budget: 'Search deadline reached. Results may be incomplete.', cache: 'cached', requested: 'requested',
    noHits: 'No results returned.', untrusted: 'Untrusted external web content follows.',
    separator: ', ', left: ' (', right: ')',
  },
};

/** Engine failures and an empty search have different evidentiary value. A date range is a request, never a verified publication date. */
export function searchReceipt(outcome: SearchOutcome, timeRange: TimeRange, language: ModelLanguage, cooling: readonly string[], hasEngine: boolean) {
  const t = MODEL_TEXT[language];
  const group = (s: string) => t.left + s + t.right;
  const notes: string[] = [];
  // Adapter error text may contain the original request or the instance URL.
  const failures = outcome.failures.map(({ id, kind }) => {
    if (kind === 'config' && !hasEngine) return t.blocked;
    if (kind === 'config' && cooling.includes(id)) return '';
    return id + group(t.kinds[kind]);
  }).filter(Boolean);
  if (failures.length) notes.push(`${t.failures}: ${failures.join(t.separator)}`);
  if (cooling.length) notes.push(`${t.cooling}: ${cooling.join(t.separator)}`);
  if (outcome.emptyEngines.length) notes.push(`${t.empty}: ${outcome.emptyEngines.join(t.separator)}`);
  if (outcome.budgetExceeded) notes.push(t.budget);
  const engines = [...new Set(outcome.hits.map((hit) => hit.engine))];
  const via = engines.length > 1 ? 'multi' + group(engines.join(t.separator)) : engines[0] ?? outcome.usedEngine ?? t.none;
  const tail = [
    `via: ${via}${outcome.fromCache ? group(t.cache) : ''}`, ...notes,
    ...(timeRange === 'any' ? [] : [`time_range: ${timeRange}` + group(t.requested)]),
  ].join('\n');
  if (!outcome.hits.length) return `${t.noHits}\n${tail}`;
  const lines = outcome.hits.map((hit, index) => {
    const body = [hit.title, hit.url, hit.snippet].filter(Boolean).join('\n');
    return `${index + 1}. [${hit.engine}] ${body}`;
  });
  return [t.untrusted, ...lines, tail].join('\n\n');
}
