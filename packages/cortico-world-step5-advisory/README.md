<!-- Owner: src/index.mjs -->
# cortico-world-step5-advisory

**cortico-world-step5-advisory 4.1.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.0-beta.2 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

Coopanion Self Evolution 维护的可选离线扩展。兼容 Cortico World API 6，默认关闭。已安装的部署可用 `worlds.step5.enabled` 选择是否挂载。工具只计算传入副本的差异和回放统计，不执行传入工具，不调用模型或设备，也不改写线上提示、配置或记忆。主 Bot 的实时 `tina_review` 可以独立运行。

## 4.1.0 · 只读回放

独立安装可运行 `npm install --save-exact cortico-world-step5-advisory@4.1.0`。在隔离的 Cortico 配置中设置 `worlds.step5.enabled` 为 `true` 后重启。调用下方的纯函数无需启用 World。

预演、计划、执行中和已取消的样本不进入已判定配对，即使它们还带有 `passed: true` 或旧的成功退出头。已有规范状态的外层事件仍按外层判定。

独立 Cortico 可以直接使用 World。已有加载器时，按需登记本地 `src/index.mjs` 作为 `step5` 即可。Tina 已开启内置旧 `step5` 的部署请保持单一入口，先备份并在副本验证。需要在本地代码中分析时，子路径无需注册 World。

```js
import { ablate, replay } from 'cortico-world-step5-advisory/review';
```

回放以已提供的同一批样本为输入。缺失、待确认的结果不算成功。删减试验仅作用于副本，需要真实任务的新证据方可决定是否保留。

## 删一行提示或一个工具，检查实际差异

`step5_ablate` 在 `lines` 和 `tools` 中二选一，`index` 从零开始。提示默认按 LF 连接并统一换行，`normalizeEol: false` 可保留每项内部原有换行。删除工具时只取有序的 `name`、`description` 和 `parameters`，名称不能重复。本地处理器和额外状态不进入结果。

```json
{"lines":["当前环境支持读取文件。","当前环境支持读取文件。","目录来自本流。"],"index":1}
```

```json
{
  "tools": [
    {"name":"lookup","description":"Read a record.","parameters":{"type":"object"}},
    {"name":"find","description":"Find a record.","parameters":{"type":"object"}}
  ],
  "index":1,
  "includeCandidate":true
}
```

- `beforeSha256` 和 `sha256` 分别标识原始副本和候选副本。提示按连接后的字符串计算，工具按上述字段的紧凑 JSON 计算。原始副本也采用相同的换行或工具字段处理。`netCharsSaved` 用 UTF-16 代码单元计，`netUtf8BytesSaved` 用 UTF-8 字节计。它们没有预测模型的 token 数。
- 提示默认返回 `prefix`，工具默认省略 `tools`。`includeCandidate` 可以显式打开或关闭候选正文。可选的 `limit` 对候选内容的 UTF-16 长度设定手动预算。旧版 ESM `ablate(lines, index, limit)` 仍可用。
- 将候选的 `sha256` 交给 `step45_measure.digest` 可以关联另一次计数比较。这一步不会安装、启动或推广候选。

## 按相同案例比较成本

`step5_replay` 接受调用方已经收集的观察表。每个适配器覆盖相同的非空、唯一案例 ID。表项可使用四元组 `[passed,tokens,ms,rounds]` 或同名字段的对象。也可以提供 `inputTokens` 和 `outputTokens` 代替总数，或通过 `tool` 与 `receipt` 确定结果。`passed: null` 表示未决。保留缺失 token 记录时使用 `allowNullTokens: true` 和 `tokens: null`。某类 token 从未记录时，该类总计也为 `null`，实际记录的零仍为零。

```json
{
  "cases": ["a","b"],
  "baseline": "base",
  "source": "synthetic",
  "observations": {
    "base": {"a":[true,100,50,2],"b":[true,200,80,3]},
    "trial": {
      "a":[true,90,40,2],
      "b":{"tool":"coodock_use","receipt":{"phase":"queued","outcome":"pending"},"tokens":20,"ms":5,"rounds":1}
    }
  }
}
```

上例的 `trial.unknownCases` 为 1。只有案例 `a` 在两边都有明确结果，故 `trial.pairedCosts.tokenDelta` 为 −10。案例 `b` 的 20 个 token 纳入总消耗，但不会计为成功、失败或同例节省。

| 结果 | 口径 |
| --- | --- |
| `paired` | 对双方结果明确的案例统计回退、恢复、均通过、均失败和通过数净变化。只有指定 `baseline` 后，其他适配器才有这些比较字段。 |
| `pairedCosts` | 候选减基线。列出可判定和未决对数。毫秒与轮次只比较结果明确的案例，token 差再限于双方都有数值的对子，分母为零时差值为 `null`。 |
| `bothPassedCosts` | 只比较双方都成功的案例，避免把快速失败误当节省。 |
| `sources`、`bases` 和 `pairedCoverage` | 分别统计来源、判定依据、混合来源对数与双方均有回执依据的对数。来源可用 `supplied`、`trace`、`estimate`、`synthetic`、`model`、`unknown`。支持全表默认和单个对象覆盖。仅有回执格式不能证明记录来自实际运行。 |
| `estimatedPromptCharsSaved` | 当提供 `promptCharsSaved` 时，以此值乘以记录总轮数。与传入的 token 数分列，所有报告都带 `onlineVerified: false`。 |

默认无额外案例数上限。用户可在 `worlds.step5.maxToolCases` 配置正整数。已有 500 条预算继续生效。留空或 `null` 移除此限制。限制随该实例的工具声明和处理器同时生效。宿主自身的上下文、传输和输出预算仍然生效。

## 本地 ESM 接口

```js
import { ablate, ablateTools, replay, scoreEvidence } from 'cortico-world-step5-advisory';

const candidate = ablate(['read', 'read'], 1);
const reduced = ablateTools([
  { name: 'find', description: 'Read a record.', parameters: { type: 'object' } },
], 0);
const stages = replay(['x'], {
  base: () => [true, 100, 45, 2],
  trial: () => [true, 90, 40, 2],
}, { baseline: 'base', source: 'synthetic', promptCharsSaved: candidate.netCharsSaved });
const queued = scoreEvidence({ tool: 'workspace_run', receipt: 'RUN bg id=j7' });
```

`replay` 接收同步适配器函数，逐个传入案例 ID。`scoreEvidence` 保留未决、阻塞和取消状态。旧版 `scoreReplayCase` 仍提供布尔视图，仅在明确通过时返回 `true`。`probeExitAsPass` 仅作用于标过 `isProbeExit` 的非零数字退出码，依据会标为 `probe_policy`。传输层的 `ok`、单独的 `failed: false`、后台派发和模型的结束语都不证明任务完成。

Node.js 22 及以上可直接使用。包目录执行 `npm test`，跨包验证见 [检查表](./TEST_CHECKLIST.md)。支持 `ctx.modelLanguage()` 或 `cfg.modelLanguage` 提供 `zh`、`en` 两种模型提示。WebUI 可独立选择语言。
