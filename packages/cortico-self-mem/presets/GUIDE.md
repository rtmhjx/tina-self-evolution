# Declarative Memory Hierarchy Guide

This shared memory store keeps long-horizon declarative state across windows and devices. Regardless of which session wakes up or writes, every client reads and updates the same underlying knowledge graph.

## 1. Three Core Artifacts

1. **Verbatim Sources (L0 & Reasoning Traces)**: Immutable raw conversation turns, events, and optional native reasoning traces (`reasoning`). Source rows are stored once per node, never edited in place, and remain the ground-truth anchor for all derived abstractions.
2. **Promoted Notes (L1 -> L2 -> ... -> Ln)**: Multi-resolution syntheses over L0 sources and lower-level notes. Each note links to its supporting evidence via `refs` (`src:...`, `note:...`, `bot:...`).
3. **Per-Window Ledgers (`bots/<agentId>/LEDGER.md`)**: Working indexes tailored to a specific session or role, tracking active goals, checkpoints, and pointers into shared notes.

## 2. When to Promote

- **From Sources to L1**: Once scattered turns establish the who, why, timeline, and outcome of an issue, capture a concise L1 note linked to the underlying `src:...` IDs.
- **From L1 to L2+**: When multiple L1 notes accumulate around the same theme with redundant or superseded details, consolidate them into a higher-level note.
- **Direct Cross-Layer Anchors**: Pin decisive facts, agreements, or conclusions by attaching their `src:...` reference directly on relevant notes or on `SELF.md`.

## 3. Writing & Evolution Discipline

- Record *what happened*, *how understanding evolved*, *what remains open*, and *supporting refs*.
- Preserve decision rationale and key assumptions when making architectural tradeoffs; query with `includeReasoning: true` when revisiting prior conclusions.
- Evolve canvas statements directly via `self_memory_patch` (`promote` / `rewrite` / `evict`): `rewrite` archives superseded wording into Git-backed notes automatically while keeping `SELF.md` within its character budget.

## 4. Retrieval & Context Budget Co-Design

- Keep the always-on system prompt lightweight (`SELF.md` + active window `LEDGER.md` + recent timeline pulse).
- Drill down on demand via `mem_search` and `mem_read` using short refs (`src:...`, `note:...`), and sweep unpromoted turns with `mem_recall_unpromoted`.
