<!-- Owner: src/index.mjs -->
# Step 4/5 · 改进建议

**cortico-world-step45-advisory 4.1.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.0-tina.2 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

这是一个默认关闭的 Cortico World API 6 扩展，适合复核旧记录或比较候选版本。它只读取调用参数，既不扫描本机日志，也不改写工具、试验账本或部署配置。Coopanion 的实时 `tina_review` 可以独立运行。已有部署可通过 `worlds.step45.enabled` 选择是否加载。启动事件 `step45.started` 只记入宿主，不唤醒模型。

## 从统计到可比性

| 工具 | 输入与结果 |
| --- | --- |
| `step45_brief` | 输入 `stats.summary.{totalCalls,realFailedCalls}`、`stats.repairLoop.callsInLoops` 和 `stats.waste.{duplicateCalls,emptyTail0bCount}`。`candidates` 按出现次数排序，`topic` 保留旧接口的首项。各项可能重叠，不能相加估算节省。旧快照里大于总调用数的计数仍保留，发生率标为 `null`。没有正数线索时返回 `null`。 |
| `step45_route` | 输入同一任务按时间排列的 `events`。返回最近一次状态、分类、连续失败次数和可选的 `action` 提示。多次同类错误只累计次数。取消只描述当次事件。`blocking` 恒为 `false`。输出不含原始回执或错误文本。 |
| `step45_measure` | 计算两组传入计数的目标发生率和失败率，分开显示自定义观察条件与同流参考口径。`digest` 可以使用 `step5_ablate` 返回的 `sha256`。 |

下面的合成记录用于说明时间边界。真实记录中的 `model` 适合使用能区分模型、端点和推理配置的本地标识，避免同名模型混为一组。

```json
{
  "taskId": "edit-12", "topic": "repair", "digest": "git:trial",
  "baseCalls": 100, "baseHits": 10, "baseFailures": 2,
  "calls": 90, "hits": 3, "failures": 1, "hours": 23.96,
  "source": "synthetic", "overlap": false,
  "scope": {"stream": "peer-A", "model": "model-A", "unit": "effective_call", "baseBuild": "old", "build": "trial"},
  "baseScope": {"stream": "peer-A", "model": "model-A", "unit": "effective_call", "build": "old"},
  "sampleScope": {"stream": "peer-A", "model": "model-A", "unit": "effective_call", "build": "trial"}
}
```

`phase` 为 `compared`，实算的目标发生率从 10% 降至约 3.33%。原始时长 23.96 小时，调用也未达 1000 次，故 `referenceWindow.comparable` 为 `false`，`limitations` 含 `window_open`。即使满 24 小时或累积 1000 次有效调用，这组数据也只是 `thresholdsMet: true`，合成来源仍然不可比。真实记录中 `source: "trace"` 也只代表调用方的来源声明，离线工具保持 `onlineVerified: false`。

- `referenceWindow.thresholdsMet` 只比较原始时长和调用次数。判定 `comparable` 还要求双方有样本、计数为安全整数、两组记录与目标流和模型完全一致、计数单位为 `effective_call`、构建各自匹配、来源声明为 `trace` 且 `overlap: false`。另一条流的调用无法补齐本流样本。这是针对给定字段的口径检查。
- `source` 可取 `supplied`、`trace`、`estimate`、`synthetic`、`model` 或 `unknown`。省略时按 `supplied` 处理。`window` 单独显示可选的 `minCalls`、`minHours`、`minFloor` 与 `policy`。默认不设本地阈值。旧配置继续生效，工具参数可以覆盖这些展示条件。`either` 或 `both` 作用于明确提供的时长和调用数。`minFloor` 同时比较两边样本量。
- 旧的纯计数调用仍能计算比率，`scopeStatus` 为 `unspecified`。已指定范围但缺项或不匹配，或任一组为空时，`phase` 为 `observe`，`improved` 和 `safe` 为 `null`。其余情况 `improved` 只表示目标发生率下降，兼容字段 `safe` 只表示报告的失败率未上升。`requiresHumanReview` 固定为 `false`。原先根据 `request-review` 或 `withdraw` 执行动作的调用方需自行决定如何使用这些比较结果。

## 回执与验证

`scoreEvidence(record)` 返回 `state`、`passed`、`basis`、`source` 和 `onlineVerified`。排队、预演、认领、派单回报、权限阻塞与未知结果都没有已验证的成功终态。`RUN exit=0` 仅表示该命令退出码为零。桌面观察回执只确认观察，输入派发不证明设备动作达成。`coodock_use` 的终态需要明确的完成与成功字段。

Node.js 22 及以上可直接运行本包。包目录执行 `npm test`。仓库根目录执行 `node --test scripts/step45-bridge.test.mjs` 可复核 IPC 与标准输入输出两种热装卸路径。模型语言来自 `ctx.modelLanguage()` 或 `cfg.modelLanguage`，支持 `zh` 和 `en`。WebUI 的显示语言独立选择。
