# cortico-self-mem · [src/cortico-adapter.mjs](src/cortico-adapter.mjs) · [src/persona.mjs](src/persona.mjs)

## Step 4 · 4.1.0

`npm install --save-exact cortico-self-mem@4.1.0`

Preserve the Git repository and matching store when moving an existing memory. Review note revisions before using them as evidence for a change.

[中文](README_zh.md) · Node.js 24+, Git, built-in SQLite WAL and FTS5. No external runtime dependencies.

Self-Mem stores sources, versioned notes, window ledgers and selected context. A record describes what someone reported or observed. Procedure testing, adoption, deployment and device access remain with their respective hosts. Reading a record or reaching a round limit never requires a new note.

## Save and revisit a version

```js
import { createCorticoSelfMemFacet } from 'cortico-self-mem/cortico';

const memory = createCorticoSelfMemFacet({
  dataDir: './local-notes',
  agentId: 'study',
  toolSurface: 'v2',
  allowSelfPatch: false,
  captureReasoning: false,
});
try {
  const saved = await memory.toolkit.call('mem_note', {
    id: 'recall-example',
    content: 'I confused velocity with acceleration.',
  });
  await memory.toolkit.call('mem_note', {
    id: saved.ref,
    append: 'Velocity is the rate of change of position.',
  });
  const first = await memory.toolkit.call('mem_read', { ref: saved.ref, rev: saved.rev });
  console.log(first.content);
} finally {
  await memory.close();
}
```

`mem_note` returns `ref` and a 12-character Git `rev`. A read without a revision, or with `HEAD`, returns the current note and its latest file revision. Writing a different note leaves that identity unchanged. A pinned read returns the selected snapshot and its history through that commit. Keep the same revision and use `nextOffset` when paging.

An empty or invalidly formatted revision produces `INVALID_REV`. An unknown note or unresolved note revision produces `NOT_FOUND`. `src:ID` records are immutable and do not accept historical Git revisions. A note may include `unverifiedRefs` in its write receipt. A resolved citation establishes only that the referenced record exists.

## Conditional edits

Every v2 `mem_ledger` write needs a string `text`. Missing, null and whitespace-only values fail without editing the ledger. v1 uses `newText` and `oldText`.

| Action | Scope | Meaning of `text: ""` |
| --- | --- | --- |
| `set` | Heading in `section`, created when absent | Remove that section |
| `append` | End of the ledger | Rejected |
| `replace` | One matching `old` passage | Remove that passage |
| `replace` with `old` omitted, `""` or `"*"` | **Entire ledger** | Clear the ledger |

To protect a read followed by an edit, pass the `revision` from `mem_ledger({action:"read"})` as `expectedRevision`. It covers the whole ledger even on a sliced read. A stale write fails with `LEDGER_REVISION_CONFLICT` and `currentRevision`. Read the current contents to reconcile changes. Omitting the field leaves the write unconditional. Older v1 clients also send an empty default. A note's Git `rev` identifies a different object.

For `mem_note`, supply `id`, `section` and `content` to edit one heading. Only an explicit `content: ""` removes it. Use `append` with a nonempty string to add to the note. A todo status change can omit its body. Hosts should preserve omitted fields through serialization. A receiver cannot distinguish an intentional empty string from one added by a legacy client.

## What each host exposes

| Entry point | Installed behavior |
| --- | --- |
| `SelfMem` | Local owner API. The default system block contains the canvas, recent excerpts when available, and a footer. Seed, generic reference guide and ledger are optional. |
| `createCorticoSelfMemFacet` | Builds memory tools and instructions for the selected mount. A host may register the tools alone. Turn ingestion is an explicit call. |
| `createSelfMemBot` / `SelfMemPersona` | The factory describes its configured defaults. A running session uses its effective tools, guidance and optional deployment seed. This integration observes session records and delivered events. |
| `self-mem mcp` | Stdio initialization, prompts, resources and session start use the same declarations as `tools/list`. A requested ledger changes the view only. `includeGuide: false` omits the tool guide on session start. |
| `self-mem serve` | Operator HTTP API on loopback by default. A Persona can separately enable a loopback compatibility importer, bound to its actual grants. Neither runs semantic review jobs. |

The library defaults to v1 for existing integrations. v2 exposes `mem_search`, `mem_read`, `mem_note`, `mem_ledger` and, when enabled, `self_memory_patch`. Browsing by time, uncited turns and todos use v2 search and note parameters. Legacy aliases remain available to direct toolkit callers.

`allowSelfPatch: false` removes the canvas tool and makes the Persona panel and importer read-only for the canvas. v2 permits changes to the current ledger and reads of other ledgers. The owner can enable `allowCrossLedgerWrite: true`. v1 retains shared writes unless the host disables them. These grants govern the selected tool interface. Separate stores and operating-system access controls are needed for independent users.

The Persona selects `memoryGuidance.mode` (`minimal` or `guided`) per logical session. A mode change applies to the next session. A change in role or available actions invalidates the generated prefix immediately when rendered. User-authored seeds, explicit overrides and historical documents are retained. Presets initialize new stores.

## Tool rounds

The standalone Bot reads `selfMem.rounds` once per wake. The default `{ "soft": 0, "hard": 0 }` has no reminder and no tool round limit. A positive `soft` requests one reminder and a positive `hard` ends the turn at that round. If both are positive, `soft` may equal the limit but cannot exceed it. A reminder at the limit moves to the preceding round when one exists. Runtime changes apply to the next wake. Context handoff, storage and reply size limits, and the mounted role's permissions still apply.

## Local operation

```sh
self-mem doctor --json
printf '%s' 'one local observation' | self-mem note --dir ./local-notes --id trial --stdin
self-mem read --dir ./local-notes --ref note:trial
self-mem search --dir ./local-notes --scope notes --query observation
self-mem mcp --dir ./local-notes --tool-surface v2 --agent study --no-self-patch
self-mem serve --dir ./local-notes --host 127.0.0.1 --port 4310 --disable-rollback
```

Use `node bin/self-mem.mjs` in a source checkout. `note --stdin` avoids exposing note text in process arguments. `read --rev` pins a commit. Ledger writes normally commit to Git. In `--ledger-mode wal` mode they first update local SQLite and flush to Git on checkpoint or close. `recall`, `timeline`, `status` and `bench` are listed by `--help`.

The CLI uses `SELF_MEM_DIR` or `~/.cortico-self-mem`. A split store uses both `SELF_MEM_AUTHORITY_DIR` and `SELF_MEM_DEVICE_DIR`. Explicit `--dir` selects local storage even if another authority or `SELF_MEM_URL` was inherited. The `CORTICO_SELF_MEM_*` aliases are accepted.

MCP remote mode sends requests to the selected `--remote-url` or `SELF_MEM_URL`. A Persona can configure `remoteUrl` and `tokenEnv`. The client rejects redirects. Choose a trusted endpoint before attaching personal data. The HTTP owner controls `--no-self-patch` and `--disable-rollback`. The former also disables rollback. The default health response is unchanged. `/v1/health?capabilities=1` reports these two grants.

The library retains its historical capture default. For new captures, `captureReasoning: false` omits recognized provider trace fields and blocks from the Persona, its importer, facet turn ingestion and the optional session collector. The collector also accepts `--no-reasoning`. This leaves existing archives, input logs, free text and explicit note contents untouched. Passing a mobile channel identifies the source. It does not enable device access or network synchronization.

## License

**cortico-self-mem 4.1.0** · Commercial use is permitted under the terms of the [AGPL-3.0-only](./LICENSE). A [separate commercial license](./LICENSES/LicenseRef-rtmhjx-Commercial.txt) is available for additions where all rights are held. Material released under the [MIT License](./LICENSES/MIT.txt) through version 3.5.1 retains its original license.
