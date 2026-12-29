# Step 4/5 · 改进建议

**cortico-world-step45-advisory 0.1.0-tina.3** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.0-tina.2 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

这个 World 提供三个只读工具。它只处理明确传入的数据，不读取宿主的历史记录，也不会派单、改写提示词、更新模型或部署候选版本。默认关闭，宿主可用 `worlds.step45.enabled` 选择启用。

| 工具 | 输入和结果 |
|---|---|
| `step45_brief` | 输入 `summary`、`repairLoop` 和 `waste` 汇总值，找出最常见的问题。空窗返回 `null`。 |
| `step45_route` | 传入同一任务按时间排序的事件。工具只返回类别和行动建议。成功事件建议显式提供 `failed: false` 或 `ok: true`。 |
| `step45_measure` | 传入候选摘要、基线与观测窗口。基线和当前样本中任一方少于 30 次调用时只观察。默认观察满 1000 次调用或 24 小时后，目标发生率下降且真实失败率没有上升才请求人工审核。 |

例如，在改写文件的行锚点过期时，可以按下面的输入调用 `step45_route`。

```json
{"events":[{"tool":"workspace_edit","error":"WORKSPACE_EDIT_ANCHOR_MISMATCH"}]}
```

返回 `reread-anchors`，提示重新读取文件、确认当前锚点。若连续三次发生同类错误，工具会建议 `stop-and-diagnose`。

在包目录中执行 `node --test tests/step45.test.mjs` 运行离线测试。宿主采用 Cortico World API 6。Tina 集成版在 2026-12-24 同步了工作区错误分类，增加对成功回执、隐私、空基线和大数值的处理。
