<!-- Owner: src/world.mjs, src/peer-cli.mjs -->
# 自我进化 · 反向汇报（cortico-world-peer-stream v4.0.0）

> 本目录是 Tina 4.0.0 的桌面内置构建。独立扩展由其各自的仓库发布。使用内置实例时请勿重复注册同名 World。

**cortico-world-peer-stream 4.0.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.3 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

> 零外部依赖的 Cortico World API 6 独立副事件流回环桥：让主脑通过 `127.0.0.1` 向独立 Worker 事件流派单（`dispatch`）、插话纠偏（`steer`）与取消（`cancel`），并经 `peer_report` 结构化回报进度。
>
> Zero-dependency Cortico World API 6 loopback bridge for delegating work from a main brain to independent worker event streams.

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24，无第三方运行时依赖。配套工作区 `cortico-world-self-evolution@4.0.0` 在 Linux 启用用户级 systemd 时可让普通后台命令跨重载保活。Windows / macOS 后台作业随宿主进程运行。

## 派单和验收 / Delivery and acceptance

`peer_report` 只关联当前派单。`strictFence` 开启后，调用需要携带 assignmentRev、epoch、hop、reportSeq。`done` 是副流自报完工。`phase=accepted`、`outcome=pending` 表示回调已接收，业务验收仍待确认。`artifactCheck` 报告本地文件的非空检查覆盖范围。`cfg.modelLanguage` 可选 zh（默认）或 en。

The callback acknowledges a report for an assigned task. A worker's done status and a check of local file references do not establish acceptance of its work.

## 组件关系 / Works With

单实例无需启用本包。需要独立副事件流时，在副实例安装并启用。未配置入站令牌时，首次启动会生成 `<dataDir>/peer-stream.token`（Linux / macOS 使用 0600，Windows 继承目录 ACL），后续启动复用该文件。主脑可用 `peer-cli status --token-file <dataDir>/peer-stream.token` 查询状态。

- **搭配工作区 World（按需组合）**：副脑通常同时挂载 [`cortico-world-self-evolution`](https://www.npmjs.com/package/cortico-world-self-evolution)（全权限顺手版）或 [`cortico-world-super-agent`](https://www.npmjs.com/package/cortico-world-super-agent)（沙箱版）来实际读写与执行任务；主脑无需安装本包，直接通过内置 `peer-cli` 或仓库中的 `toolkit/bin/dispatch` 向副脑派单。
- **配套 Core 补丁（可选）**：[`deploy/allow-self-patch.patch`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/packages/cortico-world-peer-stream/deploy) 用于在副脑剥离 `self_memory_patch` 权限；主脑侧可选应用仓库 [`runtime-patches/`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/runtime-patches)。
- Step 2 可选安装 `cortico-world-hot-change@4.0.0`，通过 `world_hot_change` 按需加载 World。包内含 6 张经验卡，仓库另附 `toolkit/experience-distiller/`。

## 续派、等待和退回修订

新任务省略 `maxHops` 或设为 0 时不限制总跳数。正整数是该任务的显式预算，首派也占一跳。续派和修订继承预算，可收紧。原来已持久化的有限预算继续生效。CooDock 正文保留数值格式，`hop=3/0` 表示第 3 跳、无上限。模型单批轮次由宿主另行管理。

用现有回环地址和 Bearer 授权读取 `GET /v1/status`。设返回值为 `s`，任务为 `t = s.tasks[taskId]`。同一次读取提供以下三个条件，遇到冲突先核对新状态。

```js
const expected = {
  expectedEpoch: s.epoch,
  expectedAssignmentRev: s.globalAssignmentRev,
  expectedReportSeq: t.lastReportSeq,
};
```

| 操作 | 接口与请求体 |
|---|---|
| 回答决策、恢复异步任务或纠偏 | `POST /v1/tasks` 传 `{kind: "steer", taskId, text, ...expected}` |
| 取消 | `POST /v1/cancel` 传 `{taskId, text, ...expected}` |
| 验收发现错误，退回已完成任务 | `POST /v1/tasks` 传 `{kind: "revise", taskId, text, ...expected}` |

`revise` 要求任务已 `done`、节点空闲、三个条件齐全且匹配。`text` 写明验收发现的问题。原 `taskId` 和报告序号延续，`epoch`、`assignmentRev`、`hop`、`attempt` 递增。旧回执和退回原因保存在 `previousAttempts`。事件沿用 `peer.steer`，`meta.kind` 为 `revise`。按任务统计时以 `taskId` 去重。重用编号后，续派和取消需要明确版本及代次。

`need_decision` 和 `progress + awaitingAsync` 保持运行，暂停空闲提醒。`idleStallNotifyMs=0` 同时关闭即时补叫。`peer-cli wait` 遇到决策会返回 `reason=need_decision`。等待时可传派单响应中的 `--expected-epoch`、`--expected-rev` 锁定版本。控制命令另有 `--expected-report-seq`，对应最后已确认的报告序号。

## 宿主可选项

- 普通 `peer_report` 遇到续派、纠偏或修订后，携带当前派单帧的 `assignmentRev` 即可。`strictFence: true` 或 HTTP 报告始终需要四项，使用派单帧的 `assignmentRev`、`epoch`、`hop` 与 `nextReportSeq`（传为 `reportSeq`）。
- 能确认模型本次实际输入的宿主可在创建 World 时提供同步函数 `reportFenceForCall({role, round, callId})`，返回绑定该次调用的 `{taskId, assignmentRev, epoch, hop, reportSeq}`。普通模式由宿主补齐，缺失、冲突或过期均拒绝。严格模式仍手动提交。仅凭活动任务或可重置的轮次号不能推断调用归属。
- 创建 World 时传 `artifactRoot` 可指定已存在的本轮工作目录。仅宿主可设。`done` 默认检查相对文件和目录非空，拒绝父级跳转、根外绝对路径和越界符号链接。回调中工作区产物名使用相对路径。网址仅作引用。省略该选项时，只有本地绝对路径可提供文件证据。检查只反映当时的文件状态，文件工具的读写范围由宿主另行限定。
- 默认回调只有 `id`、`device_id`、`text` 和 `created_at`。双方均支持结构化报告时，宿主可传 `structuredReports: true` 并设置 `cfg.workerTag`。新增的 `report` 包含任务版本、节点、初始目标、本次产物列表、最近的纠偏（如有）、自报摘要及检查范围。

## Highlights

- **Loopback-only HTTP control plane** (`127.0.0.1` / `::1` / `localhost` strictly enforced) for `dispatch`, `steer`, `revise`, `cancel` and `status`.
- **4-tuple commit fence** (`assignmentRev`, `epoch`, `hop`, `reportSeq`) blocking stale or out-of-order `peer_report` callbacks across hops and redispatches.
- **Static `ENV_PROMPT.md` for KV Prefix Cache preservation**: dynamic task/hop/epoch gauges are injected only in transient tail frames (`<!-- gauge: ... -->`).
- **`allowSelfPatch: false` worker gate** and `{ soft: 24, hard: 30 }` round cap templates under `deploy/`.
- **Bundled `peer-cli`** for dispatching, steering, cancelling, waiting, and compact status inspection.

## Heartbeat warnings

`peer-cli status` and `peers` use the latest worker timestamp. The warning and critical ages default to 3,600 and 86,400 seconds. Use `--stale-warn-sec` and `--stale-crit-sec` to change the thresholds.

## Standalone install

```bash
npm install --save-exact cortico-world-peer-stream@4.0.0
```

Full documentation and deployment templates: <https://github.com/rtmhjx/cortico-world-self-evolution>
