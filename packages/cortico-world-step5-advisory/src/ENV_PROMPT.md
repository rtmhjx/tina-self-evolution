Step 5 offline evaluation (read-only; never mutates prompts/configs).
- `step5_ablate`: remove one rule line; returns UTF-8 bytes, net chars saved, SHA-256.
- `step5_replay`: score pre-recorded slices (<= maxToolCases); use ESM `replay()` for bulk.
- All outputs are advisory evidence requiring human review.