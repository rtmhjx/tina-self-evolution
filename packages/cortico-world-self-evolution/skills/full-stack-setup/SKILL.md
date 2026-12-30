---
name: full-stack-setup
description: Cortico API 6 可选组件、运行位置与回执核对。
---

# 组件与运行位置

| 组件 | 位置 | 可核对的行为 |
| --- | --- | --- |
| `cortico-world-self-evolution` | 使用文件或命令的流 | 按 read、write、execute 权限暴露工作区工具。`workspace_job` 查询后台作业。 |
| `cortico-world-hot-change` | 需要可选工具的流 | `world_hot_change` 的 catalog 查询本地注册项，market 查询扩展市场。 |
| `cortico-world-peer-stream` | 接派单的副流 | `peer_report` 通过回环地址回调。主流或 callback-receiver 接收它。 |
| `cortico-swarm-cli` | 调度端 | 派单和回查。任务号与 assignmentRev、epoch、hop、reportSeq 区分同名任务的不同回报。 |
| `cortico-self-mem` | 有独立记忆底座的实例 | 用户事实与经验引用跟随实例。 |
| `cortico-self-evo` | 需要评审、试验和复用的实例 | 从经验提出可以验证和回退的变更。 |

World、CLI 和本地服务可以分开使用。`allowSelfPatch: false` 是副流模板对自身配置的权限设置。部署目录、回环端口和令牌由各实例管理，日志与说明无需附密钥。

# 回执核对

- `world_hot_change` 的本地条目来自注册表。市场的 `catalog.json` 只是发现来源，返回的条目可能尚未安装或注册。已知工具的单次调用可用 exec。连续使用可用 mount、call 和 unmount。
- `workspace_run` 的 wait 只改变前台等待时间。`outcome=pending` 表示有后台作业，结束时的退出状态才说明命令结果。`WORKSPACE_INPUT_REWRITTEN` 表示传输完整性检查发现输入变化。
- `peer_report` 返回 accepted 表示回调已接收。done 是副流的自报状态。artifactCheck 记录本地非空文件检查的覆盖范围，业务验收由任务证据决定。
