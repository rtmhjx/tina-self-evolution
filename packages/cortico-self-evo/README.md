<!-- Owner: src/index.mjs, bin/self-evo.mjs -->
# cortico-self-evo

## Step 4 · 4.0.0

`npm install --save-exact cortico-self-evo@4.0.0`

Compare changes against recorded tool outcomes within a task. Start in shadow mode. A retry or a hint alone cannot confirm success.

**cortico-self-evo 4.0.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.2 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

本包供 Coopanion 的 Bot 组装。它给出短期错误提示，保存本地观测，离线比较规则开销。用户权限、工具执行、任务交付、记忆内容和长期过程试验归各自的宿主组件管理。Node.js 24 及以上，ESM，内置 `node:sqlite`。本包没有网络上传或模型调用。

## 从真实调用到下一轮

| 环节 | 依据 | 能得出的结论 |
|---|---|---|
| 可用能力 | 宿主提供的当前工具表 | 当前请求有哪些工具 |
| 错误提示 | 同一作用域上一条失败工具及错误码 | 可在请求尾部附加一条事实 |
| 挂载 | 临时副本实际变更 | 统计附加次数和估算的输入开销 |
| 反馈 | 同工具、同参数、同任务的明确成功或相同错误复现 | 统计同目标重试结果 |
| 试验 | 同一输入、预登记的流、任务样本、两个目录快照 | 比较提示开销和错误覆盖，可撤销本地试验 |

**挂载、工具重试和任务受益各有独立含义。** 请求副本上出现提示，不能证明提供方接收、模型采用、任务交付或用户受益。业务效果需要在 Bot 中关联真实试验、任务和原始证据。匿名重试可用于诊断，不增加已识别的独立任务数。

### Hook 接线

```js
import { createSelfEvoHook } from 'cortico-self-evo/hook';

const hook = createSelfEvoHook({ mode: 'active', dbPath: ':memory:' });
const request = {
  sessionId: 'local-session-and-model-scope',
  modelFamily: 'provider-and-spec-digest',
  taskId: 'stable-case-key',
  activeTools: ['world_hot_change'],
  role: 'main',
};
const first = hook.beforeRequest({
  ...request, turnId: 'request-1',
  outbound: [{ role: 'user', content: 'Continue' }],
});
// The adapter forwards first.outbound only for this request.
const receipt = '{"ok":false,"errorCode":"ERR_WORLD_NOT_MOUNTED"}';
hook.afterTool({
  sessionId: request.sessionId, taskId: request.taskId, turnId: 'request-1',
  callId: 'call-1', tool: 'world_hot_change', failed: true,
  args: { action: 'call', id: 'example', tool: 'inspect' }, receipt,
});
const next = hook.beforeRequest({
  ...request, turnId: 'request-2',
  outbound: [{ version: 2, item: { type: 'function_call_output', call_id: 'call-1', output: receipt } }],
});
console.log(next.mutated, hook.getStats().activeInjected);
hook.close();
```

- `off` 不初始化存储，`shadow` 为默认模式，仅记录模拟命中，`active` 允许向当前请求的克隆附加提示。`setMode` 切换会清空待判断状态。全局模式、规则的 `status`、模型的 `activeLevel` 和 Bot 的过程试验阶段分别表示不同状态。
- `beforeRequest` 接收 `spec`、`userText`、`role`、`activeTools`、`outbound` 等。模型名视为不透明标识。模型档位、上下文长度和协议须有明确依据。建议使用提供方与模型配置的本地摘要作为 `modelFamily`，并把它纳入 `sessionId`。显式空工具表会让工具相关提示静默。
- 支持最后一条普通 user/tool 字符串，或 Cortico v2 用户消息和函数结果的文本或分段数组。系统消息、助手结尾、空数组及不支持的结构保持原样。宿主只将临时副本用于本次请求。`includeGauge` 默认关闭。`budgetTokens`、`maxCardsPerRound` 和 `maxTokensPerSession` 只影响提示开销。
- `afterTool` 接收 `tool`、`args`、`receipt`、`failed`。`turnId` 需匹配发起该调用的请求，`callId` 用于去重，可选 `requestId` 区分请求重发。`taskId` 在同一任务重派时保持不变。请求周期内可以有多个工具。其他工具、目标变化、空结果、预演、业务断言失败、报告文字、`mem_note` 和 `end_turn` 均不能证明恢复。下一次请求会让未决反馈到期。
- **`taskId: null` 表示宿主明确没有可信任务号。** 此时即使工具参数、上下文或导出记录里还带有其他任务号，也只登记挂载成本及回执观察。`unassignedObservations` 单列这类观察，`effectiveSamples`、`exposures`、`rescues` 和 `independentSamples` 均不增加。旧调用未传 `taskId` 时，保留参数兼容和原有的反馈计数。接入方应显式传入可信任务摘要或 null。
- `getStats()` 中 `activeInjected` 表示变更的请求数，`observedRetries` 和 `repeatedErrors` 是同目标回执观察，`independentSamples` 是有稳定键的首次判定。按模型、规则、任务键在 SQLite 去重。旧字段 `rescues` 只表示已记录的同目标重试成功。默认不根据预设损失推算 `tokensSavedEst`。历史旧口径统计不会重算。
- 仅设备工具的首行 JSON 可提供设备状态。`planned`、`pending`、`observed`、`unknown` 分开，拒绝、缺权限、不可用和执行失败分别计数。桌面输入被派发不证明目标效果。手机的原生完成事件和后续观察由 Bot 关联。

### 统一回执解释入口

```js
import { interpretReceipt, receiptState } from 'cortico-self-evo/telemetry-signals.mjs';

const observation = interpretReceipt('workspace_run', 'RUN steps 1/2 ok, 1 failed (45ms)', false, {});
const pending = receiptState({ phase: 'accepted', outcome: 'pending' });
```

`interpretReceipt(name, text, failed, args)` 返回 `{ surface, result, operation? }`。`operation` 在手机原生请求和后台作业有完整标识时使用与事件一致的本地摘要。`receiptState(row, failed)` 读取宿主确认过来源的状态字段，不自行认定事件来源。`world_hot_change` 和 `world_operator` 的调用只有在顶层 World 与子工具均匹配时才映射为设备，嵌套内容不能替代顶层状态。共享帧和状态读取属于观察，未知效果保留 unknown。`isToolCallFailed` 按可判定结果统计失败，原始传输失败标记仍由宿主单独保留。

### 目录和迁移

新目录只含八组 `errorOnly` 规则。必须有匹配的工具、明确错误码和可用工具表。没有默认路径限制、报告模板、Shell 选路建议、强制动作或步数要求。重复失败也只显示相同的 L1 事实。`world-operator-mount-discipline` 保留原 ID，可用于 `world_hot_change`。当前不存在的工具不会由旧模板重新引入。

`ReflexStore` 支持定制 L2/L3、L0 算子、信号、冷却、角色范围和 `pinned` / `noAblate` 用户锁。直接修改同一个存储对象后，路由会刷新目录。Hook 也会检查其他 SQLite 连接的提交。内置升级仅匹配上一版原装 hook 的完整规范化记录指纹，修改过的文本、锁和退役状态保留。旧内置的副流汇报、运维限制和 Shell 倾向模板退役，原有历史事件继续可查。自建目录不执行内置升级。

## 离线回放与试验

```sh
node bin/self-evo.mjs lint
node bin/self-evo.mjs bench --rounds 5000 --warmup 400 --json
node bin/self-evo.mjs replay --input sample.json --stream worker --json
node bin/self-evo.mjs propose --input sample.json --stream worker --json
node bin/self-evo.mjs compare --input sample.json --stream worker --baseline-catalog base.json --candidate-catalog candidate.json
node bin/self-evo.mjs ablate --input sample.json --stream worker
node bin/self-evo.mjs matrix --input sample.json --stream worker
node bin/self-evo.mjs audit --input sample.json --stream worker --out audit.md
node bin/self-evo.mjs observe --demo
node --test --test-concurrency=1 test/*.test.mjs
```

支持 Cortico 诊断 JSON、工具调用 JSONL 和运行目录。指定 `--stream` 时筛选记录或导出中声明的流。缺少目标流不会从其他流补样。`taskId` / `task_id` 表示稳定任务，`assignmentRev`、轮次和尝试次数不会增加独立任务数。诊断中的 `toolSchemas` 或调用的 `activeTools` / `allowedTools` 表示可用工具，缺失时不推断挂载。当前和未来调用只能用于事后核对，路由只接收先前状态及请求时已知的字段。

`evidenceKind=shadow_replay` 表示离线回放，`measuredBenefit=null` 表示真实受益未测。`matchedErrorFacts` 是已覆盖错误事实数，`observedSameTargetRetries` 是后续实际回执观察。兼容字段 `realSalvage`、`errorChannelRecoveries` 在回放中保持零。无覆盖分母时 `salvagePreservedPct` 为 null。矩阵的 weak、mid、strong 是显式模拟档位，不能作为调用或评价真实模型的结果。缺任务、缺目标样本、缺相关错误或未知档位都不会产生完整的矩阵通过结论。

```js
import { EvoLedger } from 'cortico-self-evo/ledger';

const ledger = new EvoLedger('local-trials.sqlite');
try {
  const trial = ledger.registerTrial({
    stream: 'worker',
    baselineCatalogPath: 'base.json',
    candidateCatalogPath: 'candidate.json',
    prediction: {
      metric: 'total_est_tokens',
      acceptanceGate: { minTokenReductionPct: 10, minIndependentTasks: 3 },
    },
  });
  const result = ledger.evaluateTrial({ trialId: trial.trialId, inputPath: 'holdout.json' });
  console.log(result.status, result.deploymentAccepted, result.decisionReasons);
} finally {
  ledger.close();
}
```

- `registered` 保存预登记条件和快照。`accepted` 只表示通过已登记的离线成本与覆盖检查，`deploymentAccepted` 保持 false。仅支持 `total_est_tokens` 与有明确目标规则的 `reflex_est_tokens`。不支持的指标、缺样本或丢失原有错误事实会拒绝候选。`--auto-first` 只挑选可离线试验的候选。
- 默认 `syncStore=false`，没有显式目标时仅登记试验。若在隔离试验环境明确提供 `targetCatalogPath` 或 `syncStore=true`，登记会暂存候选，失败将恢复基线。`ledger.rollbackTrial({ trialId })` 可撤销已登记或已通过的试验。回滚前核对目标版本，遇到外部变更会保留现场。`rollbackEvidence.applied` 和 `verifiedHashMatch` 区分有无实际恢复及校验。数据库与文件分属两种存储，掉电恢复需要分别核对。
- 程序接口、目录子路径和历史事件 ID 保留。详见 [变更记录](./CHANGELOG.md)。运行时建议仅传本地摘要 ID 和已脱敏的入参，报告仍可包含工具名、模型标签和自建规则名。日志、试验目录和数据库由宿主保管。路由基准只覆盖本地同步路由，模型请求、SQLite 写入和真实设备延迟需单独衡量。
