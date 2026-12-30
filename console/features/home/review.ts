import type { WebUi } from 'cortico/web/shared/client-panel.ts';
import { reviewLabels as S } from './strings-review.ts';

/** The Bot's live /api/status contribution. Saved settings can differ until restart,
 * and a configured memory still needs a usable Git installation. */
export interface LocalReview {
  memoryEnabled: boolean;
  evolution: {
    mode: 'off' | 'shadow' | 'active';
    afterCalls: number;
    failOpenErrors: number;
    reviewErrors: number;
  };
}

export function reviewStatus(ui: WebUi) {
  const el = ui.h('details', 'home-review');
  const state = ui.h('summary');
  const hint = ui.h('p', 'home-note');
  const counts = ui.h('p', 'home-note');
  el.append(state, hint, counts);
  el.hidden = true;

  // Preserve keyboard focus and disclosure state across the home page refresh.
  function render(value?: LocalReview) {
    const evo = value?.evolution;
    if (typeof value?.memoryEnabled !== 'boolean' || !evo || !['off', 'shadow', 'active'].includes(evo.mode)) {
      el.hidden = true;
      return;
    }
    const [mode, detail] = S[evo.mode];
    const label = [value.memoryEnabled ? S.notesOn : S.notesOff, mode].join(' · ');
    if (state.textContent !== label) state.textContent = label;
    if (hint.textContent !== detail) hint.textContent = detail;
    const complete = [evo.afterCalls, evo.failOpenErrors, evo.reviewErrors].every(n => Number.isSafeInteger(n) && n >= 0);
    const errors = evo.failOpenErrors + evo.reviewErrors;
    const metrics = !complete || evo.mode === 'off' ? '' : `${S.observed} ${evo.afterCalls} · ${S.errors} ${errors}`;
    if (counts.textContent !== metrics) counts.textContent = metrics;
    counts.hidden = !metrics;
    el.hidden = false;
  }
  return { el, render };
}
