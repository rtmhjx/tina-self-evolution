# cortico-self-mem

**cortico-self-mem 3.5.2-tina.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.1 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。 下文若使用已发布的旧版本号，安装的是对应历史版。

Git-backed declarative memory engine for AI agents, built on **Node.js >= 24** ESM and built-in `node:sqlite` (WAL + FTS5) with zero third-party runtime dependencies.

It complements procedural skill/evolution cores (such as `cortico-self-evo`) with an auditable declarative memory substrate covering immutable verbatim sources (L0), promoted notes and bookmarks (L1..Ln), per-window ledgers, and an always-on Markdown canvas (`SELF.md` by default).

## Architecture

```
+-----------------------------------------------------------------------+
|                       Always-On System Context                        |
|   SELF.md Canvas (self_memory_patch)  +  Per-Window Ledger (LEDGER)   |
+-----------------------------------+-----------------------------------+
                                    | Git + ref_edges citations
+-----------------------------------v-----------------------------------+
|                     SQLite WAL + FTS5 Recall Index                    |
|  - recall_talk / recall_work / recall_bulk (FTS5 + identifier subword)|
|  - ref_edges graph + keyset cursor recallUnpromoted sweep             |
|  - window_ledgers O(1) section CAS with idempotency receipts          |
+-----------------------------------+-----------------------------------+
                                    | Incremental Sync & Slimming
+-----------------------------------v-----------------------------------+
|                  SharedGitMem Authority & L0 Archive                  |
|  - Append-only sources.sqlite (turns + optional reasoning traces)     |
|  - Git repository for entries/*.md, SELF.md, bots/<id>/LEDGER.md      |
+-----------------------------------------------------------------------+
```

## Key Capabilities

- **Zero Third-Party Dependencies**: Runs directly on Node.js >= 24.0.0 (`node:sqlite`, `node:http`, `node:crypto`, `node:child_process`) across Linux, macOS, and Windows.
- **FTS5 + Identifier Subword Search (`mem_search`)**: Indexes talk, work, and archive lanes with CJK unigram/bigram segmentation, camelCase/snake_case subword expansion, and signal-tier priors (`said`, `did`, `saw`, `sys`, `bulk`).
- **Reference Graph & Unpromoted Sweep (`mem_recall_unpromoted`)**: Tracks `src:`, `note:`, and `bot:` links via `ref_edges` and scans only genuinely uncited user/assistant turns using keyset pagination.
- **Window Ledger Section CAS (`mem_ledger`)**: Supports both Git commits (`ledgerMode: "git"`) and sub-millisecond SQLite WAL section-level compare-and-swap (`ledgerMode: "wal"`) with `expectedVersion` and `commandId` idempotency.
- **Permanent Canvas Evolution (`self_memory_patch`)**: Supports `promote`, `rewrite` (automatically archiving superseded phrasing into L1 notes), and `evict` (with optional pointer retention) against `SELF.md` or a custom `canvasFilename`.
- **Notes, Bookmarks & Unified Timeline (`mem_note`, `mem_bookmark`, `mem_timeline`, `mem_read`)**: Full Git revision history, 1-based line slicing, neighbor expansion, and strict character-budget truncation.
- **Loopback HTTP Server & MCP Stdio Server**: Binds `127.0.0.1` by default on configurable ports (`4310` for HTTP), enforces Bearer auth for non-loopback binds, and exposes v1/v2 model toolkits cleanly.

## Quick Start

### Verify Runtime (`doctor`)

```bash
node bin/self-mem.mjs doctor --json
```

### Programmatic Usage

```js
import { SelfMem, createSelfMemToolkit } from 'cortico-self-mem';

const mem = new SelfMem({
  dataDir: './.self-mem-data',
  canvasFilename: 'SELF.md', // optional custom canvas filename
  ledgerMode: 'wal',
});

await mem.ensureReady('main-agent');

await mem.ingestSource({
  sourceId: 'turn-1',
  agentId: 'main-agent',
  sessionId: 'sess-1',
  role: 'user',
  content: 'Use getWorkspaceSpecs when validating cross-platform build targets.',
  createdAt: new Date().toISOString(),
});

const hits = await mem.search({ query: 'get workspace specs', limit: 5 });
const patch = await mem.patchSelf({
  action: 'promote',
  heading: 'Initiatives',
  newText: 'Validate build targets with getWorkspaceSpecs',
  sourceRef: 'src:turn-1',
});

const toolkit = createSelfMemToolkit(mem, { agentId: 'main-agent' });
console.log({ hitCount: hits.hits.length, headCommit: patch.headCommit, tools: toolkit.declarations.map((t) => t.name) });

await mem.close();
```

### CLI Commands

```bash
# Run core microbenchmarks (10k recallUnpromoted + 200 WAL section CAS writes)
self-mem bench --json

# Search indexed memory
self-mem search --dir ./.self-mem-data --query "workspace specs" --scope all

# Sweep unpromoted conversational turns
self-mem recall --dir ./.self-mem-data --limit 20

# Inspect unified timeline
self-mem timeline --dir ./.self-mem-data --notebook daily --limit 20

# Start loopback HTTP server (default 127.0.0.1:4310)
self-mem serve --dir ./.self-mem-data --port 4310
```

## Environment Variables

Runtime CLI/server configuration uses `SELF_MEM_*` (or `CORTICO_SELF_MEM_*`):

- `SELF_MEM_DIR`: Default local storage directory (`~/.cortico-self-mem`).
- `SELF_MEM_AUTHORITY_DIR` / `SELF_MEM_DEVICE_DIR`: Separate authority Git repo and replica index directories.
- `SELF_MEM_CANVAS_FILE`: Custom permanent canvas filename (default `SELF.md`).
- `SELF_MEM_LEDGER_MODE`: `git` (default) or `wal`.
- `SELF_MEM_SHARED_SOURCES`: Set `true` to share `sources.sqlite` directly with authority directory.
- `SELF_MEM_HOST` / `SELF_MEM_PORT` / `SELF_MEM_TOKEN`: HTTP server bind settings (default `127.0.0.1:4310`).

## Package Exports

- `cortico-self-mem` (`src/index.mjs`): Primary exports (`SelfMem`, toolkits, HTTP/MCP servers, collector)
- `cortico-self-mem/store` (`src/core.mjs`)
- `cortico-self-mem/recall` (`src/recall.mjs`)
- `cortico-self-mem/ledger` (`src/ledger-wal.mjs`)
- `cortico-self-mem/canvas` (`src/canvas.mjs`)
- `cortico-self-mem/notes` (`src/notes.mjs`)
- `cortico-self-mem/timeline` (`src/timeline.mjs`)
- `cortico-self-mem/http` (`src/http-server.mjs`)
- `cortico-self-mem/mcp` (`src/mcp-server.mjs`)
- `cortico-self-mem/tools` (`src/tools.mjs`)
- `cortico-self-mem/schema` (`src/api-schema.mjs`)
- `cortico-self-mem/budget` (`src/budget.mjs`)
- `cortico-self-mem/text` (`src/text.mjs`)

## Microbenchmark Design & CI

`self-mem bench --json` reproduces the core hot-path harness:
1. Seeds 10,000 `said` rows + 50 `sys` noise rows, cites the newest 9,950 turns via `mem_note`, `mem_bookmark`, and `SELF.md`, and measures `recallUnpromoted` head-hit p50/p95 across 20 runs plus full-scan cost.
2. Executes 200 sequential `setLedgerSection` compare-and-swap writes across 5 sections in SQLite WAL mode and reports p50/p95 write latency.

Continuous integration (`.github/workflows/ci.yml`) validates the full `node --test` suite, `doctor`, `bench`, and `npm pack --dry-run` on `ubuntu-latest`, `macos-latest`, and `windows-latest` with Node.js 24.

## Security & Hygiene

- Built without personal configuration, private endpoints, or internal deployment identifiers.
- Non-loopback HTTP binds reject unauthenticated startup unless an explicit Bearer token or `--allow-insecure-remote` is configured.
- Tarball packaging uses an explicit `files` allowlist (`bin`, `src`, `presets`, `LICENSE`, `README.md`), excluding test fixtures, CI files, and transient SQLite artifacts.

## License

See the license notice above.
