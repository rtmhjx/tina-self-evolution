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
