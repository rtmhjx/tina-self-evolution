// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { createConsoleUi } from '../console/base/ui/index.ts';
import { reviewStatus } from '../console/features/home/review.ts';
import { reviewLabels as S } from '../console/features/home/strings-review.ts';

const abort = new AbortController();
afterEach(() => document.body.replaceChildren());

function mount() {
  const ui = createConsoleUi({
    doc: document, overlayHost: document.body, signal: abort.signal,
    memo: { get: (_, fallback) => fallback, set() {} },
  });
  const panel = reviewStatus(ui);
  document.body.append(panel.el);
  return panel;
}

it('shows the running mode and actual memory availability, even when they differ', () => {
  const { el, render } = mount();
  const summary = el.querySelector('summary');
  const evolution = { mode: 'shadow', afterCalls: 9, failOpenErrors: 1, reviewErrors: 2 };
  expect(el.hidden).toBe(true);
  render({ memoryEnabled: false, evolution });
  expect(el.hidden).toBe(false);
  expect(summary.textContent).toContain(S.notesOff);
  expect(summary.textContent).toContain(S.shadow[0]);
  summary.focus();
  summary.click();
  expect(el.open).toBe(true);
  expect(el.textContent).toContain(S.observed + ' 9');
  expect(el.textContent).toContain(S.errors + ' 3');
  render({ memoryEnabled: true, evolution: { ...evolution, mode: 'active', afterCalls: 11 } });
  expect(el.open).toBe(true);
  expect(document.activeElement).toBe(summary);
  expect(summary.textContent).toContain(S.notesOn);
  expect(el.textContent).toContain(S.active[1]);
  expect(el.textContent).toContain(S.observed + ' 11');
  render({ memoryEnabled: true, evolution: { ...evolution, mode: 'off' } });
  expect(el.textContent).toContain(S.off[0]);
  expect(el.textContent).not.toContain(S.observed);
});

it('does not turn absent Bot counters into zeros or leave stale readings on view', () => {
  const { el, render } = mount();
  render({ memoryEnabled: true, evolution: { mode: 'shadow' } });
  expect(el.textContent).toContain(S.shadow[1]);
  expect(el.textContent).not.toContain(S.errors);
  expect(el.textContent).not.toContain('NaN');
  render({ memoryEnabled: true, evolution: { mode: 'other' } });
  expect(el.hidden).toBe(true);
  render();
  expect(el.hidden).toBe(true);
});
