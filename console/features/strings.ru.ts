import { productLabel } from '../product.ts';
import type { en } from './strings.ts';

export const S: Partial<typeof en> = {
  // advanced/features/prompts/index.ts
  button: "Очистить разговор и начать заново",
  title: "Очистить текущий разговор и начать заново?",
  body: "Сохраняет правки на этой странице, очищает контекст текущего разговора Coo и начинает заново с обновлённым системным промптом. Очистку нельзя отменить. Memory и личность сохраняются.",
  clearing: "Начинается новый разговор…",
  cleared: "Новый разговор начат",
  // release.ts
  updateDownloadingShort: (version: string) => `Загрузка v${version}`,
  updateReadyShort: (version: string) => `v${version} готова`,
  updateFailedShort: (version: string) => `Скачать v${version}`,
  repoHint: `Открыть проект ${productLabel} на GitHub`,
  updateDownloading: (version: string) => `${productLabel} ${version} загружается в фоне`,
  updateReady: (version: string) => `${productLabel} ${version} загружен и установится при выходе`,
  updateFailed: (version: string) => `${productLabel} ${version} не загрузился: скачать вручную`,
};
