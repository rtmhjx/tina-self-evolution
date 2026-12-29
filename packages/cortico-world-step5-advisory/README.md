# cortico-world-step5-advisory

**cortico-world-step5-advisory 0.1.0-beta.2.tina.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.0-beta.2 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

Read-only Step 5 offline prompt ablation and multi-adapter replay evaluation World for Cortico `0.3.0` (`cortico.kind = "world"`, `cortico.api = 6`).
Maintained by **Coopanion Self Evolution**.

## Requirements

- Node.js `>= 22`
- Zero third-party dependencies (pure ESM `.mjs`, no build step)

## Installation & Enabling (Cortico 0.3.0 Test Instance)

1. Install from the local tarball in your Cortico test instance's `extensions` directory (or via WebUI Extensions -> World):

```bash
cd <Cortico>/extensions
corepack pnpm add <absolute-path>/cortico-world-step5-advisory-0.1.0-beta.2.tgz
```

2. The World defaults to disabled (`defaults().enabled === false`). Restart Cortico after installing to verify it stays dormant until explicitly enabled.

3. Enable in your test deployment `config.json` (or via WebUI World Overview), then restart Cortico:

```json
{
  "worlds": {
    "step5": {
      "enabled": true,
      "maxToolCases": 500
    }
  }
}
```

## Configuration

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `false` | Opt-in switch; leave `false` to keep the World dormant. |
| `maxToolCases` | `500` | Positive integer maximum cases allowed per LLM-invoked `step5_replay` call (validated at World `create()` / `preflight()`). |

## Prerequisite for `ablate()`

Target `ENV_PROMPT.md` files must be formatted as **one rule per line (bulleted LF lines)** rather than a single unsegmented paragraph. Single-paragraph prompts ablate to `0` remaining characters when removing index `0`.

## Tools (All Read-Only)

### `step5_ablate`

Parameters:
- `lines`: `string[]` (required) — caller-provided rule-per-line prompt lines.
- `index`: `integer >= 0` (required) — zero-based line index to remove.
- `limit`: `number | null` (optional, default `null`) — max UTF-16 character budget for `prefix`.
- `normalizeEol`: `boolean` (optional, default `true`) — normalize `\r\n`/`\r` to `\n` before ablation and SHA-256 hashing.

Return object:
```json
{
  "removedIndex": 1,
  "prefix": "...",
  "sha256": "<64-hex>",
  "removedLineChars": 42,
  "netCharsSaved": 43,
  "beforeChars": 210,
  "afterChars": 167,
  "afterUtf8Bytes": 167
}
```

### `step5_replay`

Parameters:
- `cases`: `string[]` (required, unique non-empty IDs, `cases.length <= maxToolCases`).
- `observations`: `Record<adapterName, Record<caseId, tuple | object>>` (required):
  - Tuple form: `[passed, tokens, ms, rounds]` (`passed: boolean`, `tokens: number | null` when `allowNullTokens: true`, `ms >= 0`, `rounds >= 0`).
  - Object form: `{ passed, tokens?, inputTokens?, outputTokens?, ms, rounds }`.
- `baseline`: `string` (optional) — adapter key in `observations` used to compute paired deltas.
- `allowNullTokens`: `boolean` (optional, default `false`) — when `true`, counts `null` token observations in `missingTokenCases` instead of throwing.
- `promptCharsSaved`: `number | null` (optional) — prompt characters saved per round (from `ablate()`) to emit `estimatedPromptCharsSaved`.

Return object (per adapter key):
```json
{
  "passed": 28,
  "tokens": 12450,
  "ms": 34200,
  "rounds": 42,
  "totalCases": 30,
  "tokenCoveredCases": 30,
  "missingTokenCases": 0,
  "inputTokens": 9200,
  "outputTokens": 3250,
  "inputTokenCoveredCases": 30,
  "outputTokenCoveredCases": 30,
  "estimatedPromptCharsSaved": 1806,
  "paired": {
    "regressions": 0,
    "recoveries": 2,
    "bothPassed": 26,
    "bothFailed": 2,
    "netPassedDelta": 2
  }
}
```

Note: `paired` is omitted on the `baseline` adapter itself and only attached when `baseline` is specified. `inputTokens`/`outputTokens` fields are attached when any observation provides them.

## Bulk Benchmarks (10,000+ Cases)

For large replay suites exceeding `maxToolCases`, import the pure ESM function directly in Node.js (no case limit):

```js
import { replay } from 'cortico-world-step5-advisory';

const result = replay(cases, adapters, {
  baseline: 'baseline_observed',
  allowNullTokens: true,
});
```

## Uninstall & Rollback

1. Set `"enabled": false` (or remove the `worlds.step5` block) in your test deployment `config.json`.
2. Restart Cortico.
3. Remove the package from `<Cortico>/extensions`:

```bash
cd <Cortico>/extensions
corepack pnpm remove cortico-world-step5-advisory
```

Note: The host event log retains prior `step5.started` audit entries after uninstall; this is expected host behavior.

## Local Verification

```bash
node --test tests/step5.test.mjs
```

## Hard Safety Boundaries

- Zero filesystem reads or writes, zero shell execution, zero network requests, and zero live prompt or config mutations.
- `scoreReplayCase()` recognizes standard workspace terminal headers (`RUN exit=0`, `RUN steps N/N ok`, `READ`, `WRITE`, `EDIT`, `SEARCH`, `JOB ... done exit=0`, `ok`/`success`) and conservatively returns `false` on unrecognized receipts unless explicit status flags are present.
- Does not include Step 4 modules or runtime hot-patching logic.

## License

See the license notice above.
