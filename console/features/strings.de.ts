import { productLabel } from '../product.ts';
import type { en } from './strings.ts';

export const S: Partial<typeof en> = {
  // advanced/features/prompts/index.ts
  button: "Gespräch löschen und neu starten",
  title: "Aktuelles Gespräch löschen und neu starten?",
  body: "Speichert Änderungen dieser Seite, löscht dann Coos aktuellen Gesprächskontext und startet mit dem aktualisierten Systemprompt neu. Das Löschen lässt sich nicht rückgängig machen. Memory und Persona bleiben erhalten.",
  clearing: "Neues Gespräch wird gestartet…",
  cleared: "Neues Gespräch gestartet",
  // release.ts
  updateDownloadingShort: (version: string) => `v${version} wird geladen`,
  updateReadyShort: (version: string) => `v${version} bereit`,
  updateFailedShort: (version: string) => `v${version} herunterladen`,
  repoHint: `Das ${productLabel}-Projekt auf GitHub öffnen`,
  updateDownloading: (version: string) => `${productLabel} ${version} wird im Hintergrund heruntergeladen`,
  updateReady: (version: string) => `${productLabel} ${version} ist heruntergeladen und wird beim Beenden installiert`,
  updateFailed: (version: string) => `${productLabel} ${version} wurde nicht heruntergeladen: manuell herunterladen`,
};
