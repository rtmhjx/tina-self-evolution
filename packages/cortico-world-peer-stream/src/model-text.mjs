import { fileURLToPath } from 'node:url';

// A model locale is independent of the language of the settings window.
// A plain API 6 host can set cfg.modelLanguage without a desktop callback.
export function modelLanguage(ctx) {
  const value = typeof ctx?.modelLanguage === 'function' ? ctx.modelLanguage() : ctx?.modelLanguage;
  return (value ?? ctx?.cfg?.modelLanguage) === 'en' ? 'en' : 'zh';
}

const docs = {
  zh: fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('../ENV_PROMPT.en.md', import.meta.url)),
};
export const promptPath = (ctx) => docs[modelLanguage(ctx)];

// The callback receiver still parses its wire headers. Only the local worker
// event is localized. Assignment data and task text pass through verbatim.
export function workerText(language) {
  return language === 'en' ? {
    directive: 'Assignment',
    reminder: 'Task update',
    open: 'The task is open. No peer_report receipt was recorded this round.',
    resumed: count => `[Restart] Unread instructions before restart: ${count}.`,
  } : {
    directive: '主脑指令',
    reminder: '任务状态',
    open: '任务尚未结单，本轮未记录 peer_report 回执。',
    resumed: count => `[重启自动重投] 副流重启前尚有 ${count} 条未读 steer。`,
  };
}
