# Hello Swarm Demo (5-Minute Offline "SWARM IT")

This demo uses temporary files, Git and local loopback workers. It does not need provider keys or make external network requests.

1. Creates a disposable sample Git repository in the OS temp directory.
2. Runs `cortico-swarm init` (`1 Flagship + 2 Workers`, `127.0.0.1` loopback only, `0600` random tokens) and `cortico-swarm up --mode mock --worktree`.
3. Dispatches two parallel tasks (`worker-a` and `worker-b`) into isolated `.cortico-swarm/worktrees/<worker>` branches while verifying Flagship remains non-blocking via `status --json`.
4. Edits module files using `cortico-world-self-evolution@3.5.5` (`workspaceRead` + `workspaceEdit`), runs unit tests in each worktree, and inspects `cortico-swarm worktree diff`.
5. Verifies `wse changed`, `wse diff`, and atomic rollback via `wse undo`.
6. Runs `cortico-self-evo@3.5.2` `self-evo audit` to emit a privacy-redacted Markdown report in `demo-output/swarm-audit-report.md`.
7. Tears down all child process trees with `cortico-swarm down` and confirms zero orphan processes remain.

## Run

From the source directory that contains `packages/`, `examples/` and `scripts/`

```bash
node examples/hello-swarm-demo/run-demo.mjs --json
```

Or directly inside `examples/hello-swarm-demo/` (automatically resolves `../../packages/*`):

### Linux / macOS

```bash
node run-demo.mjs
```

### Windows (PowerShell)

```powershell
node .\run-demo.mjs
```

Optional overrides (if companion packages live outside `../../packages/*` or `node_modules`):

```bash
CORTICO_WSE_DIR=/path/to/cortico-world-self-evolution \
CORTICO_SELF_EVO_DIR=/path/to/cortico-self-evo \
node run-demo.mjs --out-dir ./demo-output --json
```
