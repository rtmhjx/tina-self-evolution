# Changelog

All notable changes to `cortico-world-step5-advisory` are documented in this file.
Maintained by Coopanion Self Evolution.

## 4.1.0

- Import the pure analysis helpers from `cortico-world-step5-advisory/review` without registering a World. The optional World remains disabled by default.
- Treat explicit dry runs, planned actions, cancellations and running jobs as unresolved even when a supplied pass flag or exit header suggests success.

- Added removal of an ordered tool schema, candidate digests, UTF-8 byte counts and optional candidate output.
- Preserved the existing tuple, object and ESM replay interfaces. Unresolved cases, receipt basis and paired cost coverage now appear separately. Both-passed costs exclude faster failures. A token total with no reported counts is now null.
- Case budgets now apply only when configured. An existing positive `maxToolCases` is honored by both the tool schema and the handler.
- Added Chinese and English model prompts, localized UI text and silent mount events. All analyses explicitly identify their offline scope.

## 0.1.0-beta.2

- **Cortico 0.3.0 extension-check contract (P1-1 & P1-2)**: added `envPromptVars()` on `Step5World` and updated `webUi().config` to the standard `ConfigGroup` schema (`id: 'step5-limits'`, `owner: 'world:step5'`, `schema.properties['worlds.step5.maxToolCases']`) so `pnpm check:extension` passes with zero errors and zero owner warnings.
- **Null-prototype adapter maps (P2-1)**: switched `replay()` result table and `step5_replay` adapter table to `Object.create(null)` so `__proto__` adapter keys are preserved safely instead of invoking `Object.prototype.__proto__`.
- **Early `maxToolCases` validation (P2-2)**: validate `cfg.maxToolCases` (positive finite integer) eagerly in `Step5World` construction (`create()`) and `preflight()`.
- **Conservative `scoreReplayCase()` fallback (P2-3)**: tightened unrecognized non-empty receipts without explicit `passed`/`ok`/`failed` flags to return `false` rather than `true`.
- **Token & schema slimming**: trimmed redundant prose in `src/ENV_PROMPT.md` and `describe.json` tool parameter descriptions while keeping full schema semantics.

## 0.1.0-beta.1

- **Standalone split (Step 5 only)**: split cleanly from `cortico-world-step4-advisory` as a dedicated read-only World (`step5_ablate`, `step5_replay`) with `enabled: false` by default and `step5.started` lifecycle event.
- **Ablate hardening (Gap 4)**: `ablate(lines, index, opts)` accepts `{ limit = null, normalizeEol = true }` (keeping numeric 3rd arg backward-compatible), normalizes CRLF/CR to LF by default, and returns `{ removedIndex, prefix, sha256, removedLineChars, netCharsSaved, beforeChars, afterChars, afterUtf8Bytes }`.
- **Null-token & token-breakdown support (Gaps 1 & 2)**: `replay()` supports `allowNullTokens: true` to count `tokenCoveredCases` and `missingTokenCases` separately instead of coercing `null` to `0`, plus optional `inputTokens`/`outputTokens` breakdown and `promptCharsSaved * rounds` estimator.
- **Context-rich errors (Gap 3)**: throws `TypeError` containing both `adapterName` and `caseId` for missing or malformed observations.
- **Receipt-aware scoring helper (Gap 5)**: exports `scoreReplayCase(record, { probeExitAsPass })` anchored on terminal status and non-run workspace receipt headers (`READ`/`WRITE`/`EDIT`/`SEARCH`/`JOB ... done exit=0`).
- **Kahan summation & paired matrix (Gap 6)**: uses Kahan-Babuska-Neumaier compensated summation for `tokens`/`ms`/`rounds` (plus optional `inputTokens`/`outputTokens`) and computes `paired: { regressions, recoveries, bothPassed, bothFailed, netPassedDelta }` when `baseline` is specified.
- **Tool-call payload guard (Gap 7)**: `step5_replay` enforces `cases.length <= (cfg.maxToolCases ?? 500)` and throws a `RangeError` pointing bulk 10k+ runs to direct ESM import.
- **Frozen paired fixture**: bundles `tests/fixtures/paired_episodes_30.json` (30 multi-turn episodes with non-null `inputTokens` and `outputTokens`).