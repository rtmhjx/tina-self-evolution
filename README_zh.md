# Tina 自我进化

当前分支为 0.3.0-beta.2，基于 Cortico 0.3.0-beta.0。请先阅读[试用说明](tina/RUNBOOK.md#030-候选版)。

[中文首页](README.md) 提供安装命令、五件套版本、移动客户端和多进程操作说明。

使用 Windows 便携版时，在解压目录运行 `Tina Self Evolution.exe`。在同一目录打开 PowerShell，运行 `.\tina-swarm.cmd selftest` 可离线检查派单、共享记忆和退出。源码版的对应命令为 `pnpm run swarm selftest`。

- [运行手册与数据目录](tina/RUNBOOK.md)
- [Swarm 操作说明](scripts/swarm/README.md)
- [版本来源与授权](tina/UPSTREAM.md)
- [桌面 AGPL 与组件双授权范围](LICENSING.md) · [rtmhjx CLA](CLA.md)
- [FFAHub 星邮目录验签](tina/verified/README.md)

在星邮面板打开网页版，登录后从「游戏和小程序」安装或更新 CooDock、剧本杀、狼人杀。面板会离线校验内置目录签名。当前桌面版请使用 CooDock 连接手机，CooLink 需要另配支持 Cortico Link v1 的宿主。

工作区搜索按目录和规则顺序处理 `.gitignore`，支持 `!keep.log` 等重新包含规则。副事件流的 `peer-cli status` 和 `peers` 支持 `--stale-warn-sec`、`--stale-crit-sec`，默认分别在 1 小时和 24 小时提示心跳超时。
