# Changelog

## 4.1.0

- Keep worker reporting separate from flagship acceptance. This version aligns the CLI and its companion modules with the 4.1.0 desktop.

## 4.0.0 · Step 4

Use the Swarm CLI to create isolated streams and track peer work. Keep your current configuration and data directory when testing an upgrade.


## Unreleased

- New flagship and worker templates leave reminders, round limits and hop budgets unset. Existing explicit settings survive initialization, planning and restart.
- Per-node reasoning options and Self-Evo hint settings propagate into deployment templates. The board distinguishes current settings from file edits and reports heterogeneous workers.
- Added task continuation, revision and cancellation to the CLI and mock. Waiting checks the latest acknowledged report sequence. A host can expose a separate result and acceptance lookup.
- Local service children now inherit a minimal environment by default.

## 0.2.1

- Added optional read-only probing for companion package `cortico-world-device-hands` in `cortico-swarm doctor` (checking `CORTICO_DEVICE_HANDS_DIR` and `node_modules` fallback without failing 6-package standalone deployments when absent).
- Added optional read-only **Device Safety** projection (`deviceSafety` in `/api/snapshot` and Fleet Board UI) reading `.cortico-swarm/devices.json`, declared `swarm.json` device registries, or `--devices <path>` to display device count, highest perception/actuation tiers, `dryRun` posture, active elevation leases, and E-stop status with full HTML/`textContent` escaping and graceful `none configured` fallback (zero write controls).

## 0.2.0

- Added `cortico-swarm board` (`src/board.mjs` + `src/board-html.mjs`), a zero-dependency, strictly read-only, loopback-only Fleet Board HTTP server (`GET /`, `GET /api/snapshot`, `GET /healthz`, `405` on mutating methods) and `--once [--json]` snapshot mode.
- Aggregated live node online lights, 4-tuple commit fences (`assignmentRev`, `epoch`, `hop`, `reportSeq`), `episodes.jsonl` history and status counts, `self-mem` `/v1/stats` probes, git worktree lists, optional redacted `self-evo` telemetry, and `wse changed` / `wse undo` rollback hints without fabricating metrics.
- Enforced strict CSP headers, zero external URLs, and HTML/`textContent` XSS escaping for untrusted task goals.

## 0.1.0

- Initial MIT release of `cortico-swarm-cli` (`node >=24`, zero third-party dependencies).
- Added `init`, `doctor`, `up` (`mock` & `byok`), `down`, `status`, `worktree`, and `dispatch` commands with `--json` support.
- Added privacy-free `1-flagship-2-workers` fleet preset enforcing `127.0.0.1` loopback binding, default fleet cap `<= 3`, worker `allowSelfPatch: false`, and `{ soft: 24, hard: 30 }` round limits.
- Added cross-platform process tree manager (POSIX process group termination and Windows `taskkill /PID <pid> /T /F` handling).
