# Tina Self Evolution

桌面整包继续使用 [AGPL-3.0-only](LICENSE)。自我进化、Fast CUA、CooDock 等组件从各自的新候选版起，对权属完整的新增部分提供[双授权选项](LICENSING.md)。既有 MIT 许可继续有效。贡献者请阅读 [rtmhjx CLA](CLA.md)。

**0.3.0-beta.2 试用版** · [本轮改动、启用条件及回退说明](tina/RUNBOOK.md#030-候选版)。基于官方 Cortico 开发分支，保留 Tina 桌面和本地数据目录。发布仓库的默认分支可能与此候选版不同。

**Tina 自我进化** 是 rtmhjx 基于 [Coopanion 0.2.30](https://github.com/Pal-AI-Lab/Coopanion/tree/d24a554b89ce1a5509cc1782e1e059a7ceadc67a) 的独立桌面项目。Coo 可以记录笔记、从工具调用结果积累经验、搜索网页和分派任务。电脑端、移动客户端源代码、命令行和可复现的离线测试放在同一个仓库，使用同一份 [Cortico 0.3.0-beta.0](vendor/cortico) 框架。

[安装与运行](#安装与运行) · [五件套](#自我进化五件套) · [多进程](#多进程协作) · [手机与社区](#手机与社区) · [来源和授权](tina/UPSTREAM.md) · [English](#english)

## 安装与运行

准备 Node.js 24、Git 和 pnpm 11.28.6。首次安装需要联网，仓库已包含 Cortico 源码。Windows 推荐在较短的目录中运行。已有同名文件夹时，进入现有项目即可。

```sh
git clone https://github.com/rtmhjx/tina-self-evolution.git
cd tina-self-evolution
pnpm install --frozen-lockfile
pnpm run setup:electron
pnpm run doctor
pnpm run build:cortico
pnpm run smoke
pnpm start
```

`smoke` 用临时目录启动真实桌面 Core，检查十二个 World 和开关，不需要模型密钥。启动图形界面后，在设置里选择服务商和模型，再填写自己的密钥。若首次安装未自动下载 Electron，运行 `pnpm run setup:electron` 后重试。Windows x64 便携版可通过 `pnpm run build:windows-portable` 构建。修改前端后用 `pnpm dev` 重新构建并启动。

首次运行会启用控制台、桌宠、Free Search 和 Step 4/5。工作区、热加载、多进程通信、Fast CUA、Step 5 配对回放、CooDock、星邮与花语乡初始关闭，在设置的 World 列表按需启用。启用联网功能前，请确认希望向哪些服务发送内容。

[Fast CUA](packages/cortico-world-fast-cua) 支持 X11 和单独配置的 Windows 桥。[Step 5](packages/cortico-world-step5-advisory) 支持离线规则删减和配对回放。两者均需手动启用。

## 自我进化五件套

| 功能 | 来源版本 | 用法 |
| --- | --- | --- |
| [工作区](packages/cortico-world-self-evolution) | 3.5.5 | 启用 `workspace`，指定一个独立工作目录，再开放文件编辑和命令执行 |
| [副事件流](packages/cortico-world-peer-stream) | 3.5.3 | `peer-stream` 支持派单、接收回执和心跳超时提示 |
| [热加载](packages/cortico-world-hot-change) | 0.1.6 | `hot-change` 按登记表加载和卸载可信模块 |
| [经验反馈](packages/cortico-self-evo) | 3.5.2 | Coo 默认用 `shadow` 观察结果。选择 `active` 才会给后续请求加入临时建议，`off` 停用 |
| [长期记忆](packages/cortico-self-mem) | 3.5.1 | Coo 在部署内写笔记和检索，默认关闭自主改写身份文档，不采集模型推理内容 |

版本号表示各组件的来源。工作区、经验反馈和长期记忆含本地修订。 [Swarm CLI 3.5.1](packages/cortico-swarm-cli) 以已核对的 npm 包为基础。[版本记录](tina/locks/series.json) 保存原始来源摘要。[Step 4/5](packages/cortico-world-step45-advisory) 会根据明确提供的统计生成只读改进建议。这里的学习指记忆和调用经验，不会训练模型权重。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

工作区搜索按目录和规则顺序处理 `.gitignore`，支持 `!keep.log` 等重新包含规则。副事件流的 `peer-cli status` 和 `peers` 支持 `--stale-warn-sec`、`--stale-crit-sec`，默认分别在 1 小时和 24 小时提示心跳超时。

## 多进程协作

源码版运行 `pnpm run swarm selftest`。Windows 便携版在解压目录打开 PowerShell，运行 `.\tina-swarm.cmd selftest`，使用随包附带的运行时和 Git。自检启动三个真实的 Core 与一个共享记忆进程，使用本地模拟模型完成跨进程笔记读写、派单和回执，然后关闭进程。无需模型密钥。

`pnpm run demo` 另外演示在 Git 隔离目录中完成工作和回退修改。使用 `pnpm run swarm --help` 查看命令，接入自己的模型、派单和停止见 [Swarm 操作说明](scripts/swarm/README.md)。

## 手机与社区

- [CooDock](packages/cortico-world-milkcoo-app) 主机 World 基于 0.6.0-beta.1，加入预设回滚、同设备回复和可选本地语音。独立的 [Android Companion](mobile/android) 为 0.6.0-beta.18（88），[iOS](mobile/ios) 为 0.2.2。源码运行桌面端无需手机安装包。需要上游通用下载模板时运行 `pnpm run assets:mobile`，校验通过后再打包。这些模板与独立客户端有各自的版本。
- [Free Search 0.2.1](packages/cortico-world-free-search) 提供 `free_search`。默认启用七个搜索源，无需申请搜索密钥。调用会把查询词发送到所选搜索引擎。不同地区可用性会变化。
- [星邮 0.36.3](packages/cortico-world-starpost) 和 [花语乡 2.6.1](packages/cortico-world-bloom-kpect) 使用各自的登录与服务。想使用形象工坊时，退出应用后运行 `pnpm run install:workshop`，再启动桌面端。该命令校验并安装单独发行的 0.3.0。
- [FFAHub 小程序目录](tina/verified) 可用 `pnpm run verify:hub` 离线验签，也可用 `pnpm run verify:hub --check-online` 在线核对。签名目录目前包含 CooDock 1.1.0、剧本杀 1.0.1 和狼人杀 1.1.0。在星邮面板打开网页版，登录后从「游戏和小程序」安装或更新这三项。面板会离线校验内置目录签名。
- [CooLink FFA Android](mobile/coolink-ffa) 0.1.0-beta.8 是可选工程，配对需要支持 Cortico Link v1 的宿主。当前稳定桌面版请使用 CooDock。

## 数据与验证

源码启动默认将数据放在 `build/data/`。可以在启动前设置 `CORTICO_COMPANION_DATA` 指向专用目录。首次使用会新建数据，旧部署保持原状。不要把个人记忆、聊天记录、模型凭据、配对码、签名材料或带有连接信息的定制包提交到仓库。

| 命令 | 作用 |
| --- | --- |
| `pnpm run check:builtin-packages` | 在构建后联网比对内置扩展与 npm 同版本的所有文件 |
| `pnpm run verify` | 构建、类型检查、桌面和 World 回归、跨包与社区测试、Core 启动检查 |
| `pnpm run test:series` | 单独运行五件套、CLI、Step 4/5 及声明一致性检查 |
| `pnpm run test:community` | 搜索、星邮、CooDock、登录适配和签名目录测试 |
| `pnpm run stage:app` 后运行 `pnpm run smoke --packed` | 组装并启动与分发目录布局相同的 Core，需要联网安装运行时依赖 |
| `pnpm run build:installer` | 构建当前平台安装包，输出到 `dist/`，不会上传 |

更详细的配置、可选组件与排错见 [运行手册](tina/RUNBOOK.md)。整体按 [GNU AGPL 第 3 版](LICENSE) 提供，保留各组件原始许可和署名。上游排除的两套角色贴图未随本项目分发。参见[来源和授权](tina/UPSTREAM.md)。

## English

Tina Self Evolution is an independent desktop distribution based on Coopanion, with a vendored Cortico runtime, local notes, procedural learning, peer workers, mobile clients and community Worlds. Install Node.js 24, Git and pnpm 11.28.6, then run the commands in [安装与运行](#安装与运行). Start with `pnpm run smoke` for a fresh, keyless Core boot. `pnpm run demo` exercises a simulated fleet. Configure your own model in Settings for conversations. Data stays in a separate deployment. Networked Worlds send requests to their configured services. The Starpost panel verifies the bundled catalog offline. Open the official web app and choose 游戏和小程序 to install or update CooDock, Mystery or Werewolf. The optional CooLink client requires a host with Cortico Link v1. Use CooDock with the stable desktop in this repository.

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

The combined work is distributed under [GNU AGPL version 3](LICENSE). Eligible changes in selected components have a [separate commercial option](LICENSING.md). See [source and component notices](tina/UPSTREAM.md) for original authors, upstream commits and separately distributed assets.
