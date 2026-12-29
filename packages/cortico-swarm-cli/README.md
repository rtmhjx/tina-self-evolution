# cortico-swarm-cli

**cortico-swarm-cli 3.5.2-tina.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.1 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。 下文若使用已发布的旧版本号，安装的是对应历史版。

Zero-dependency, cross-platform (`linux` / `darwin` / `win32`) CLI scaffolder and process-tree manager for multi-stream Cortico swarms (`1 Flagship + 2 Workers + Self-Mem + Self-Evo`) on Node.js `>=24`.

## Security & Cost Guardrails by Default

- **Loopback-only control plane**: every service binds strictly to `127.0.0.1`.
- **Bounded default concurrency**: `init` caps fleets at `<= 3` concurrent nodes (`1 flagship + 2 workers`) unless `--allow-large-fleet` is explicitly passed.
- **Worker boundary**: every worker enforces `allowSelfPatch: false` and `{ soft: 24, hard: 30 }` round caps.
- **Private random tokens**: `init` generates 32-byte random hex tokens (`peer-stream.token` and `self-mem.token`) under `.secrets/` with `0600` permissions on POSIX and `icacls` ACL hints on Windows.
- **No hardcoded credentials**: provider templates reference environment variable names (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`).

## 5-Minute Quickstart (Linux / macOS / Windows)

Prerequisites: Node.js `>= 24.0.0` and `git` (for `--worktree` isolation).

### Linux / macOS

```bash
# 1. Initialize a 1-flagship + 2-worker fleet directory
npx cortico-swarm init --dir ./my-swarm

# 2. Verify runtime health, schema, token permissions, and ports
npx cortico-swarm doctor --dir ./my-swarm --json

# 3. Boot offline loopback mock fleet (no external API keys or network required)
npx cortico-swarm up --dir ./my-swarm --mode mock --json

# 4. Inspect live fleet status
npx cortico-swarm status --dir ./my-swarm --json

# 5. Dispatch a task to worker-a (with 4-tuple commit fence + episodes.jsonl)
npx cortico-swarm dispatch --dir ./my-swarm --worker worker-a --task task-001 --goal "Add unit test" --wait --json

# 6. Stop all swarm child process trees cleanly
npx cortico-swarm down --dir ./my-swarm --json
```

### Windows (PowerShell 5.1+ / Windows Terminal)

```powershell
# 1. Initialize fleet directory (prints icacls ACL hints for .secrets/*.token)
npx cortico-swarm init --dir C:\work\my-swarm

# 2. Run diagnostics
npx cortico-swarm doctor --dir C:\work\my-swarm --json

# 3. Start and verify offline mock fleet (no systemd or Python required)
npx cortico-swarm up --dir C:\work\my-swarm --mode mock --json
npx cortico-swarm status --dir C:\work\my-swarm --json

# 4. Stop process trees cleanly (uses taskkill /T /F)
npx cortico-swarm down --dir C:\work\my-swarm --json
```

## Commands

| Command | Purpose |
|---|---|
| `init [--dir <path>] [--preset 1-flagship-2-workers] [--workers <n>] [--base-port <port>] [--force] [--allow-large-fleet]` | Scaffold sanitized `swarm.json`, `workers.json`, `presets/`, `.secrets/*.token`, and `byok/` templates |
| `doctor [--dir <path>] [--json]` | Check Node `>=24`, `git`, `swarm.json` schema, token permissions, port availability, and companion packages (including optional `cortico-world-device-hands` via `node_modules` or `CORTICO_DEVICE_HANDS_DIR`) |
| `up [--dir <path>] [--mode mock\|byok] [--worktree] [--repo <path>] [--json]` | Launch the fleet process tree (`mock` loopback nodes or `byok` stack) and record `.runtime/state.json` |
| `status [--dir <path>] [--json]` | Probe running PIDs, HTTP `/v1/status` endpoints, and `episodes.jsonl` history |
| `down [--dir <path>] [--json]` | Terminate the entire swarm process tree across POSIX process groups or Windows `taskkill /T /F` |
| `worktree <create\|list\|diff\|remove> [--worker <id>] [--repo <path>] [--keep-branch] [--json]` | Manage isolated `.cortico-swarm/worktrees/<worker>` branches and export `diff --stat` |
| `dispatch --worker <id> --task <id> --goal <text> [--dir <path>] [--worktree] [--repo <path>] [--wait] [--json]` | Send a fenced task (`taskId`, `assignmentRev`, `epoch`, `hop`) and append to `episodes.jsonl` |
| `board [--dir <path>] [--host 127.0.0.1] [--port 7780] [--poll-ms 2000] [--devices <path>] [--once] [--json]` | Serve a strictly read-only loopback Fleet Board UI (`GET /`, `/api/snapshot`, `/healthz`) or emit a one-shot JSON snapshot |

## Read-Only Fleet Board (`cortico-swarm board`)

The Fleet Board is a zero-dependency, read-only projection over `statusSwarm`, `episodes.jsonl`, `self-mem` `/v1/stats`, active git worktrees, optional redacted `self-evo` telemetry, optional read-only Device Safety registry (`.cortico-swarm/devices.json`, declared `swarm.json` `deviceHands.registryPath` / `paths.devicesFile`, or `--devices <path>`, falling back cleanly to `none configured`), and `wse undo` rollback hints:

```bash
# One-shot JSON snapshot for scripts or CI
npx cortico-swarm board --dir ./my-swarm --once --json

# Live loopback web board (refuses non-loopback hosts; rejects non-GET/HEAD with 405)
npx cortico-swarm board --dir ./my-swarm --host 127.0.0.1 --port 7780
```

## Switching from `mock` to `byok` Mode

1. Export your API keys (`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`) and set companion package locations (`CORTICO_DIR`, `CORTICO_SELF_MEM_DIR`) or install them in `node_modules`.
2. Run `cortico-swarm up --dir ./my-swarm --mode byok` to validate prerequisites, write `byok/launch-plan.json`, and launch `cortico-self-mem` alongside the generated `byok/deployments/*` configurations.
