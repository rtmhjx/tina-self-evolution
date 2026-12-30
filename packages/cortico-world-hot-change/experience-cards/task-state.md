---
worldId: task-state
title: Optimistic-Lock State & Tasks
---
## When to Use
Task edits with optimistic concurrency.

## Anti-Patterns
- Two writers sharing a revision can conflict.
- Guessing a revision can discard a newer task.

## Pre-Flight Checks
- Current task ID, state and revision.

## Golden Recipe
An update based on the observed `expectedRevision` lets the store detect concurrent edits. A fresh read on conflict shows whether the requested change is still needed.

## Exit Rule
Committed state and revision identify the version that actually changed.

## Error Hints
- `TASK_STATE_REVISION_CONFLICT`: Another write changed the base revision.
