# Changelog

## 3.5.2

### Added

- Structured and line-leading bracketed tool failure receipt detection (`ok: false`, `status`, `[not found]`, and related standard markers), while preserving strict line-start boundaries so quoted log text and JSON snippets are not misclassified.
- Cross-workspace write mismatch signal for a `write_file` call immediately followed by a failing or unchanged `workspace_run`, `workspace_read`, or `workspace_edit` verification, with a structured signal and actionable hint.
- Layered audit statistics separating tool-layer failures from business assertion failures (`assertionFailures`, `businessCheckFailures`, `failureLayers`), while keeping `RUN exit=0` assertion failures out of tool-layer failure counts.

### Tests

- Added regression coverage for structured/bracketed failures, false-positive boundaries, cross-workspace mismatch detection, and layered assertion statistics.
