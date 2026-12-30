<!-- Owner: src/index.mjs, bin/cortico-swarm.mjs -->
# cortico-swarm-cli

## Step 4 · 4.0.0

`npm install --save-exact cortico-swarm-cli@4.0.0`

Use the Swarm CLI to create isolated streams and track peer work. Keep your current configuration and data directory when testing an upgrade.

**cortico-swarm-cli 4.0.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.1 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

Zero-dependency, cross-platform (`linux` / `darwin` / `win32`) CLI scaffolder and process-tree manager for multi-stream Cortico swarms (`1 Flagship + 2 Workers + Self-Mem + Self-Evo`) on Node.js `>=24`.

## Defaults and credentials

- The built-in preset binds the control plane to `127.0.0.1`. Worker self-patching stays disabled.
- A new fleet starts with one flagship and two workers. Use `--allow-large-fleet` to provision more nodes. This process count is independent of the number of model rounds.
- `init` generates two private 32-byte tokens under `.secrets/`. It sets mode `0600` on POSIX and prints `icacls` guidance on Windows. `init --force` rewrites the scaffold and rotates the tokens.
- Templates store provider variable names. By default the local mock services and Self-Mem child get an isolated home and system startup variables. The Self-Mem child also gets its own token. A programmatic `mockEnv` replaces the default environment.

## Offline quickstart

Use Node.js 24 or later. These examples assume the `cortico-swarm` binary from this package is on your path. From this source directory, use `node bin/cortico-swarm.mjs` in its place. Worktree isolation also needs Git. In mock mode all requests stay on loopback and worker reports are simulated.

### Linux / macOS

```bash
# 1. Initialize a 1-flagship + 2-worker fleet directory
cortico-swarm init --dir ./my-swarm

# 2. Verify runtime health, schema, token permissions, and ports
cortico-swarm doctor --dir ./my-swarm --json

# 3. Boot offline loopback mock fleet (no external API keys or network required)
cortico-swarm up --dir ./my-swarm --mode mock --json

# 4. Inspect live fleet status
cortico-swarm status --dir ./my-swarm --json

# 5. Dispatch a task to worker-a (with 4-tuple commit fence + episodes.jsonl)
cortico-swarm dispatch --dir ./my-swarm --worker worker-a --task task-001 --goal "Add unit test" --wait --json

# 6. Stop all swarm child process trees cleanly
cortico-swarm down --dir ./my-swarm --json
```

### Windows (PowerShell 5.1+ / Windows Terminal)

```powershell
# 1. Initialize fleet directory (prints icacls ACL hints for .secrets/*.token)
cortico-swarm init --dir C:\work\my-swarm

# 2. Run diagnostics
cortico-swarm doctor --dir C:\work\my-swarm --json

# 3. Start and verify offline mock fleet (no systemd or Python required)
cortico-swarm up --dir C:\work\my-swarm --mode mock --json
cortico-swarm status --dir C:\work\my-swarm --json

# 4. Stop process trees cleanly (uses taskkill /T /F)
cortico-swarm down --dir C:\work\my-swarm --json
```

## Per-node model settings

The built-in flagship and workers start with `rounds: { soft: 0, hard: 0 }`. Zero leaves the corresponding setting unset. A positive `soft` configures a reminder and a positive `hard` sets a stop. Use nonnegative safe integers. When both are positive, `soft` must be at most `hard`. Existing values such as `24 / 30` and `48 / 64` continue to work, as do larger values. Missing fields in `swarm.json` default to zero. Reads never rewrite that file.

For a new fleet, copy the bundled preset and edit `flagship` or a `workerTemplates` entry. A worker inherits missing fields from `security.workerRounds`, and an explicit zero clears the inherited value. Run `cortico-swarm init --preset ./custom.json --dir ./my-swarm`. The following fragment illustrates independent settings for each role.

```json
{
  "flagship": { "reasoningEffort": "high", "rounds": { "soft": 80, "hard": 0 } },
  "workerTemplates": [
    { "thinking": false, "rounds": { "soft": 0, "hard": 150 } },
    { "rounds": { "soft": 0, "hard": 0 } }
  ]
}
```

- `reasoningEffort` uses the provider's own tier name with 1–64 characters and no whitespace. Supplying it enables `thinking` unless explicitly disabled. `thinking: false` drops the tier. Omit both fields for an endpoint that needs its previous default.
- `selfEvo.enabled: false` takes precedence over per-role and per-worker modes. The default hint budgets are 2,400 estimated tokens per session and two cards per round. `selfEvo.maxTokensPerSession: null` removes the token budget. These settings size optional hints independently of model rounds.
- `init` writes the same pair to each deployment's `rounds`, `loop.softCap` / `loop.hardCap` and `selfMem.rounds`. Existing templates remain operator-owned. The next launch reads `swarm.json` and computes a new plan. Restart nodes after editing their settings.
- `status --json` and `board --once --json` distinguish `rounds` and `configuredRounds`. `roundsSource` identifies a complete live pair, the startup record or the file (`live`, `startup`, `config`). If workers differ, `workerRoundsMixed` is true and `workerRounds` is null. Mock status reports settings without running a model.

## Dispatch and follow-up

Run `dispatch` with the worker and the existing task ID for a follow-up. The following actions use the same authenticated peer API in mock and host-managed modes.

| `--kind` | When to use it |
|---|---|
| `dispatch` (default) | Start a new task with `--goal`. |
| `steer` | Answer a decision request, return an async result or correct a running task. |
| `revise` | Return a completed task with a description of the defect in `--goal`. The worker keeps the original goal and increments the attempt. |
| `cancel` | Cancel the specified task. The optional `--goal` carries a reason. The command itself confirms cancellation. |

```bash
cortico-swarm dispatch --dir ./my-swarm --worker a --task ledger-01 --goal "Count all invoices" --wait
cortico-swarm dispatch --dir ./my-swarm --worker a --task ledger-01 --kind revise --goal "March was omitted" --wait
```

New assignments have no default hop limit. `--max-hops N` sets an explicit budget with `0` meaning unset. Omit the option on a follow-up to inherit the existing budget. An existing positive limit cannot be increased or cleared. Each command uses a single snapshot of the global epoch and assignment revision. Follow-ups also check the previous report sequence. An external reviewer can supply `--expected-epoch`, `--expected-assignment-rev` and `--expected-report-seq` to bind a decision to the snapshot they saw.

`--wait` accepts only a newer report matching the returned task ID, assignment revision, epoch and hop. A decision request returns `need_decision` and an async wait returns `progress` with `awaitingAsync: true`. Both produce a `waiting` entry in `episodes.jsonl`. A worker reporting `done` is separate from acceptance. Acceptance stays pending until a host supplies its own verdict. After a timeout or conflict, inspect the current status before deciding how to continue. The CLI never resends the operation automatically.

## Commands

| Command | Purpose |
|---|---|
| `init [--dir <path>] [--preset <id or path.json>] [--workers <n>] [--base-port <port>] [--force] [--allow-large-fleet]` | Scaffold sanitized `swarm.json`, `workers.json`, `presets/`, `.secrets/*.token`, and `byok/` templates |
| `doctor [--dir <path>] [--json]` | Check Node `>=24`, `git`, `swarm.json` schema, token permissions, port availability, and companion packages (including optional `cortico-world-device-hands` via `node_modules` or `CORTICO_DEVICE_HANDS_DIR`) |
| `up [--dir <path>] [--mode mock\|byok] [--worktree] [--repo <path>] [--json]` | Start the loopback mock fleet or prepare BYOK services and record `.runtime/state.json` |
| `status [--dir <path>] [--json]` | Probe running PIDs, HTTP `/v1/status` endpoints, and `episodes.jsonl` history |
| `down [--dir <path>] [--json]` | Terminate the entire swarm process tree across POSIX process groups or Windows `taskkill /T /F` |
| `worktree <create\|list\|diff\|remove> [--worker <id>] [--repo <path>] [--keep-branch] [--json]` | Manage isolated `.cortico-swarm/worktrees/<worker>` branches and export `diff --stat` |
| `dispatch [--kind <action>] --worker <id> --task <id> --goal <text> [--max-hops <n>] [--dir <path>] [--worktree] [--repo <path>] [--wait] [--json]` | Send a fenced task (`taskId`, `assignmentRev`, `epoch`, `hop`) and append to `episodes.jsonl` |
| `board [--dir <path>] [--host 127.0.0.1] [--port 7780] [--poll-ms 2000] [--devices <path>] [--once] [--json]` | Serve a strictly read-only loopback Fleet Board UI (`GET /`, `/api/snapshot`, `/healthz`) or emit a one-shot JSON snapshot |

## Read-Only Fleet Board (`cortico-swarm board`)

The Fleet Board is a zero-dependency, read-only projection over `statusSwarm`, `episodes.jsonl`, `self-mem` `/v1/stats`, active git worktrees, optional redacted `self-evo` telemetry, optional read-only Device Safety registry (`.cortico-swarm/devices.json`, declared `swarm.json` `deviceHands.registryPath` / `paths.devicesFile`, or `--devices <path>`, falling back cleanly to `none configured`), and `wse undo` rollback hints:

```bash
# One-shot JSON snapshot for scripts or CI
cortico-swarm board --dir ./my-swarm --once --json

# Live loopback web board (refuses non-loopback hosts; rejects non-GET/HEAD with 405)
cortico-swarm board --dir ./my-swarm --host 127.0.0.1 --port 7780
```

## Standalone BYOK and host integration

1. Export your API keys (`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`) and set companion package locations (`CORTICO_DIR`, `CORTICO_SELF_MEM_DIR`) or install them in `node_modules`.
2. Run `cortico-swarm up --dir ./my-swarm --mode byok`. The standalone CLI writes `byok/launch-plan.json`, checks prerequisites and starts the local Self-Mem service when ready. A host is responsible for starting the model nodes. Initial deployment templates are in `byok/deployments/*`.
3. A host with `runtime.resultTask` can expose `result --dir ./my-swarm --worker a --task ledger-01 [--wait] [--timeout-sec 30] [--json]` to inspect a receipt or a separate acceptance decision without dispatching again.

## Local regression tests

Run `node --test --test-concurrency=1 "test/**/*.test.mjs"` and `npm run lint` from the source directory. The optional cross-package test starts the adjacent Peer World with an in-memory host and a local callback receiver.
