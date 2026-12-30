# Changelog

## 4.1.0 · Step 4 review

- Add synchronous `reviewStep4(args, config)` at `cortico-self-evo/review` with TypeScript declarations. Share the three read-only operations of `step4_advise` without loading the host or SQLite.
- Add `self-evo review --input <request.json|-> [--require-scope] [--json]` and `self-evo --version`. Review takes one supplied JSON request, writes no report and never discovers replay inputs.
- Keep the older Step 4/5 tools and existing replay, trial and audit commands intact. Include the shared code's notices, source comparison script and compatibility tests.

## 4.0.0 · Step 4

Compare changes against recorded tool outcomes within a task. Start in shadow mode. A retry or a hint alone cannot confirm success.


## Unreleased · Tina fork

- Bundled cards only describe observed tool errors. New model names carry no implicit tier.
- Hook statistics separate attached input, repeated errors, same-target retries and independent task samples. Device results preserve permission, dispatch and observation distinctions.
- Replay honors stream filters on explicit inputs and never infers a rescue from unrelated calls. The simulated matrix has no default shell preference.
- Ledger trials default to snapshots only. An explicit staged trial supports guarded rollback after evaluation. An accepted replay carries no production verdict.
- Legacy hook records are upgraded only when their normalized contents match the previous bundled catalog. Custom locks and historical events remain in place.

## 3.5.2

### Added

- Structured and line-leading bracketed tool failure receipt detection (`ok: false`, `status`, `[not found]`, and related standard markers), while preserving strict line-start boundaries so quoted log text and JSON snippets are not misclassified.
- Cross-workspace write mismatch signal for a `write_file` call immediately followed by a failing or unchanged `workspace_run`, `workspace_read`, or `workspace_edit` verification, with a structured signal and actionable hint.
- Layered audit statistics separating tool-layer failures from business assertion failures (`assertionFailures`, `businessCheckFailures`, `failureLayers`), while keeping `RUN exit=0` assertion failures out of tool-layer failure counts.

### Tests

- Added regression coverage for structured/bracketed failures, false-positive boundaries, cross-workspace mismatch detection, and layered assertion statistics.
