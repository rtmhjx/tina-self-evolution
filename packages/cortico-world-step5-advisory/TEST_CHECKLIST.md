# Internal Beta Test Checklist (`0.1.0-beta.2`)

Use this checklist when mounting `cortico-world-step5-advisory-0.1.0-beta.2.tgz` in an isolated Cortico `0.3.0` (`api: 6`) test instance.

## Pre-Mount
- [ ] Node.js `>= 22` verified (`node -v`).
- [ ] Clean isolated test instance only (do not mount into production).
- [ ] Confirm `package.json` has `"cortico": { "kind": "world", "api": 6, "describe": "describe.json" }` and zero external dependencies.

## Install & Enable (Cortico 0.3.0)
- [ ] Run `cd <Cortico>/extensions && corepack pnpm add <abs-path>/cortico-world-step5-advisory-0.1.0-beta.2.tgz`.
- [ ] Run `pnpm check:extension <Cortico>/extensions/node_modules/cortico-world-step5-advisory` and verify `0` failed checks (`envPromptVars()` and `webUi().config` owner `world:step5`).
- [ ] Restart Cortico and verify `step5` stays disabled by default (`enabled: false`).
- [ ] Add `"worlds": { "step5": { "enabled": true, "maxToolCases": 500 } }` to deployment `config.json` and restart.
- [ ] Verify `step5.started` event is emitted on start and `worlds.step5.envPrompt` is registered.

## Unit & Tool Smoke Tests (Read-Only)
- [ ] `node --test tests/step5.test.mjs` passes all cases (including frozen 30-episode fixture with `regressions === 0`).
- [ ] `step5_ablate`: CRLF and LF inputs yield identical SHA-256 when `normalizeEol: true`; returns `removedIndex`, `netCharsSaved`, `afterChars`, `afterUtf8Bytes`.
- [ ] `step5_ablate`: rejects out-of-range index and throws `RangeError('prefix budget')` when `afterChars > limit`.
- [ ] `step5_replay`: missing/malformed observations throw `TypeError` containing both `adapterName` and `caseId`.
- [ ] `step5_replay`: rejects `tokens: null` by default; with `allowNullTokens: true` counts `tokenCoveredCases` and `missingTokenCases` separately.
- [ ] `step5_replay`: with `baseline` set, attaches `paired: { regressions, recoveries, bothPassed, bothFailed, netPassedDelta }` to candidate adapters.
- [ ] `step5_replay`: rejects `cases.length > 500` with `RangeError` guiding bulk runs to ESM `import { replay } from 'cortico-world-step5-advisory'`.

## Uninstall & Rollback
- [ ] Remove `"step5"` from `worlds` in `config.json` and restart Cortico.
- [ ] Run `cd <Cortico>/extensions && corepack pnpm remove cortico-world-step5-advisory`.
- [ ] Confirm no leftover files or prompt mutations remain (prior `step5.started` event log entries are expected).