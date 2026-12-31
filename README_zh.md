<!-- Owner: app/main.cjs, core/companion.ts, package.json -->
# Tina 自我进化

当前版本为 **Step 4 · 4.1.0**，基于 Cortico 0.3.0-beta.0。请先阅读[版本说明](docs/releases/v4.1.0.md)和[升级与回退](tina/RUNBOOK.md#step-4)。

从 4.1.0 起，Coo 直接用 `tina_review` 的 `advise` 操作处理传入的统计、事件和试验计数。它和独立的 [Step 4 顾问](https://github.com/rtmhjx/cortico-world-step4-advisory) 共用 `cortico-self-evo/review` 的实现。实时观察仍走原有日志和笔记修订，离线输入不能触发采纳、写入或发布。

[Step 5 4.1.0](packages/cortico-world-step5-advisory) 提供离线消融和配对回放，默认关闭。Tina 已内置 `step5`，请避免重复挂载。独立 Cortico 可按需安装，也可直接导入 `cortico-world-step5-advisory/review`。参见[启用与回退](tina/RUNBOOK.md#step-5)。

[中文首页](README.md) 提供安装命令、五件套版本、移动客户端和多进程操作说明。

使用 Windows 便携版时，在解压目录运行 `Tina Self Evolution.exe`。在同一目录打开 PowerShell，运行 `.\tina-swarm.cmd selftest` 可离线检查派单、共享记忆和退出。源码版的对应命令为 `pnpm run swarm selftest`。

“开始”页显示本地笔记和工具复盘的实际状态。展开可查看本次启动后观察到的工具回执数和复盘异常次数。

首次启动启用控制台、桌宠和 Free Search。Coo Bot 自带笔记和复盘。`shadow` 记录同类失败，`active` 可在已有请求中提示检查原因或读取固定版本的做法。复盘分别列出两组的首次匹配重试结果，以及从失败后到本次重试调用工具的次数。模型轮次默认不限。工作进程支持同单补充、取消和验收后修订。

CooLink 可单独收发聊天，配对权等同宿主管理权限。需要设备操作时再启用 CooDock。两种回执各自归档。共享画面、请求受理和设备效果有不同状态。开启触碰合并后，触碰与回执一起保存。归档后的单条回执写入失败不会阻塞其他手机。Android 和 iOS 跳过重复空页写入。直连空闲时，若主机随聊天页返回的事件编号与本地相同，还能省去一次空查询。本版 Core 会保留新消息的隐藏状态，重启后也不补投。旧档缺少标记的部分沿用原补投规则。同一回复的并发重试共用原目标和本地语音合成。自动选择目标时排除已撤下的消息，即使手机回执还在重试。停用时取消尚未保存的合成。Android v88 为独立应用，无法覆盖旧通用模板。详见[手机连接与打包](tina/RUNBOOK.md#搜索星邮登录与手机)。

- [本机记录、对照和撤回](docs/TINA-REVIEW.md)
- [自愿提供按日用量统计](docs/TELEMETRY.md) · [自托管签名更新](tina/OTA.md)
- [运行手册与数据目录](tina/RUNBOOK.md)
- [Swarm 操作说明](scripts/swarm/README.md)
- [版本来源与授权](tina/UPSTREAM.md)
- [桌面 AGPL 与组件双授权范围](LICENSING.md) · [rtmhjx CLA](CLA.md)
- [FFAHub 星邮目录验签](tina/verified/README.md)

在星邮面板打开网页版，登录后从「游戏和小程序」安装或更新 CooDock、剧本杀、狼人杀。面板会离线校验内置目录签名。[CooLink 回环验证](mobile/coolink-ffa/README.md)使用临时 Coo 宿主，覆盖 Link v1 配对、聊天回执和撤销。CooDock 可单独使用。

工作区搜索按目录和规则顺序处理 `.gitignore`，支持 `!keep.log` 等重新包含规则。副事件流的 `peer-cli status` 和 `peers` 支持 `--stale-warn-sec`、`--stale-crit-sec`，默认分别在 1 小时和 24 小时提示心跳超时。
