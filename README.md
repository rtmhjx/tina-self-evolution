<!-- Owner: app/main.cjs, core/companion.ts, package.json -->
# Tina Self Evolution

桌面整包继续使用 [AGPL-3.0-only](LICENSE)。自我进化、Fast CUA、CooDock 等组件从[各自许可清单](licensing.json)所列版本起，对权属完整的新增部分提供[双授权选项](LICENSING.md)。既有 MIT 许可继续有效。贡献者请阅读 [rtmhjx CLA](CLA.md)。

**Step 4 · 4.1.0**　[版本说明](docs/releases/v4.1.0.md) · [升级与回退](tina/RUNBOOK.md#step-4) · [复盘与验证](docs/TINA-REVIEW.md)

这版在本机记录工具结果、任务和笔记修订。先观察重复问题，再用新任务检验候选做法。复盘与采纳由用户控制。已有 Cortico 部署也可以选择[独立工作区](https://github.com/rtmhjx/cortico-world-self-evolution)和[只读 Step 4 建议](https://github.com/rtmhjx/cortico-world-step4-advisory)。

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

`smoke` 用临时目录启动真实桌面 Core，检查新装配置的十个 World 和开关，不需要模型密钥。启动图形界面后，在设置里选择服务商和模型，再填写自己的密钥。若首次安装未自动下载 Electron，运行 `pnpm run setup:electron` 后重试。Windows x64 便携版可通过 `pnpm run build:windows-portable` 构建。修改前端后用 `pnpm dev` 重新构建并启动。

首次启动启用控制台、桌宠和 Free Search。其余 World 按需开启，已有配置继续生效。模型可以看到本次实际挂载的工具。用量共享和签名更新分别配置、单独同意，均默认关闭。

“开始”页显示本地笔记和工具复盘的实际状态。展开后可查看本次 Core 启动以来观察到的工具回执数和复盘过程的异常次数。回执数包含重试，同一项任务可以产生多条回执。

**Coo 如何发现值得改进的做法？** 两次独立任务或同来源的两次交付出现可比失败时，本地索引会生成一条待查线索。用 `mem_note` 保存验证过的步骤，用 `tina_review` 固定笔记的 Git 修订。在 `active` 模式下，可以比较有无提示时的首次重试结果和用到的工具次数，再决定是否采用或撤回。[从一条线索到对照试验](docs/TINA-REVIEW.md)

**设备控制**。预演、请求排队、已受理、观察到结果和动作完成分别记录。手机等待超时后可以按原操作号查询。新安装的模型轮次默认不限，桌宠和 Fast CUA 仍各自使用选择的设备权限与隐私设置。启用联网功能前，请确认希望向哪些服务发送内容。

[Fast CUA](packages/cortico-world-fast-cua) 支持 X11 和单独配置的 Windows 桥。需要手动启用。

[Step 5 4.1.0](packages/cortico-world-step5-advisory) 提供离线消融和配对回放，默认关闭。Tina 已内置 `step5`，请避免重复挂载。独立 Cortico 可按需安装，也可直接导入 `cortico-world-step5-advisory/review`。参见[启用与回退](tina/RUNBOOK.md#step-5)。

从 4.1.0 起，Coo 直接用 `tina_review` 的 `advise` 操作处理传入的统计、事件和试验计数。它和独立的 [Step 4 顾问](https://github.com/rtmhjx/cortico-world-step4-advisory) 共用 `cortico-self-evo/review` 的实现。实时观察仍走原有日志和笔记修订，离线输入不能触发采纳、写入或发布。

## 自我进化五件套

| 功能 | 当前版本 | 用法 |
| --- | --- | --- |
| [工作区](packages/cortico-world-self-evolution) | 4.1.0 | 根据授权开放 `workspace_*`，文件和命令使用选定工作目录 |
| [副事件流](packages/cortico-world-peer-stream) | 4.1.0 | 使用同一任务号派单、补充决定、取消或修订，保留每次交付的回执 |
| [热加载](packages/cortico-world-hot-change) | 4.1.0 | 按登记表加载和卸载可信 World，按需取用已有实例 |
| [经验反馈](packages/cortico-self-evo) | 4.1.0 | `shadow` 观察结果，`active` 可附加临时建议，`off` 停用 |
| [长期记忆](packages/cortico-self-mem) | 4.1.0 | 显式笔记、条件写入和修订历史。默认关闭自主改写身份文档，不采集模型推理内容 |

表中列出这份源码的包版本。[Swarm CLI 4.1.0](packages/cortico-swarm-cli) 随本项目提供。[来源记录](tina/locks/series.json) 保留引入时的摘要。[Step 4/5](packages/cortico-world-step45-advisory) 可对提交的统计数据提出只读建议。这里的学习发生在工具、提示和可核验的操作步骤上，不更新模型权重。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

工作区搜索按目录和规则顺序处理 `.gitignore`，支持 `!keep.log` 等重新包含规则。副事件流的 `peer-cli status` 和 `peers` 支持 `--stale-warn-sec`、`--stale-crit-sec`，默认分别在 1 小时和 24 小时提示心跳超时。

需要工作区和热加载时，可以用[单一工作区入口](tina/RUNBOOK.md#step-4)保留 `world_hot_change`。默认设置不增加权限。独立算子使用另一套接口和规则文件，同一实例只选择一个加载入口。

## 多进程协作

源码版运行 `pnpm run swarm selftest`。Windows 便携版可运行 `.\tina-swarm.cmd selftest`。自检启动三个真实的 Core 和一个共享记忆进程，以本地脚本模型验证跨进程笔记读写、错件退回、同单修订与验收，结束后关闭进程。无需模型密钥。

`pnpm run demo` 另外演示在 Git 隔离目录中完成工作和回退修改。使用 `pnpm run swarm --help` 查看命令，接入自己的模型、派单和停止见 [Swarm 操作说明](scripts/swarm/README.md)。

## 手机与社区

- [CooDock](packages/cortico-world-milkcoo-app) 复用一个主机入口，区分共享画面、主动截取、文字回复和设备动作。开启触碰合并后，触碰与回执一起保存。归档后的单条回执写入失败不会阻塞其他手机。Android 和 iOS 跳过重复空页写入。直连空闲时，若主机随聊天页返回的事件编号与本地相同，还能省去一次空查询。本版 Core 会保留新消息的隐藏状态，重启后也不补投。旧档缺少标记的部分沿用原补投规则。同一回复的并发重试共用原目标和本地语音合成。自动选择目标时排除已撤下的消息，即使手机回执还在重试。停用时取消尚未保存的合成。可选 [Android Companion](mobile/android) 0.6.0-beta.18（88）或 [iOS](mobile/ios) 0.2.2。桌面可单独运行。附带 Android 客户端时，按[构建输入说明](tina/RUNBOOK.md#打包与核验)指定一个已验签的空白模板。
- [Free Search 0.2.1](packages/cortico-world-free-search) 提供 `free_search`。默认启用七个搜索源，无需申请搜索密钥。调用会把查询词发送到所选搜索引擎。不同地区可用性会变化。
- [星邮 0.36.3](packages/cortico-world-starpost) 和 [花语乡 2.6.1](packages/cortico-world-bloom-kpect) 使用各自的登录与服务。想使用形象工坊时，退出应用后运行 `pnpm run install:workshop`，再启动桌面端。该命令校验并安装单独发行的 0.3.0。
- [FFAHub 小程序目录](tina/verified) 可用 `pnpm run verify:hub` 离线验签，也可用 `pnpm run verify:hub --check-online` 在线核对。签名目录目前包含 CooDock 1.1.0、剧本杀 1.0.1 和狼人杀 1.1.0。在星邮面板打开网页版，登录后从「游戏和小程序」安装或更新这三项。面板会离线校验内置目录签名。
- [CooLink FFA Android](mobile/coolink-ffa) 0.1.0-beta.8（10012）从托盘的 **CooLink 设备设置** 进入 [Cortico Link 配对页](tina/RUNBOOK.md#用-coolink-收发消息)，由 Link 挂载 coolink-app，无需启动 CooDock。输入与宿主共用事件库，聊天行写入回执不能证明已读。配对授予宿主管理权限，限自己的可信设备使用。[回环收发与撤销验证](mobile/coolink-ffa/README.md)

## 数据与验证

[自托管统计](docs/TELEMETRY.md) 仅接收已同意的随机安装标识和按日汇总的用量、故障类别计数。私有笔记、原始日志和设备内容保留在本机。[自托管更新](tina/OTA.md) 支持 Windows 安装版和 Linux x64 AppImage。便携版离线替换程序，先备份数据。Tina Self Evolution、Tina Learning 和 Tina Personal 各有自己的安装与数据目录。

源码启动默认将数据放在 `build/data/`。可以在启动前设置 `CORTICO_COMPANION_DATA` 指向专用目录。首次使用会新建数据，旧部署保持原状。不要把个人记忆、聊天记录、模型凭据、配对码、签名材料或带有连接信息的定制包提交到仓库。

| 命令 | 作用 |
| --- | --- |
| `pnpm run check:builtin-packages` | 在构建后联网比对内置扩展与 npm 同版本的所有文件 |
| `pnpm run verify` | 构建、类型检查、桌面和 World 回归、跨包与社区测试、Core 启动检查 |
| `pnpm run test:series` | 单独运行五件套、CLI、Step 4/5 及声明一致性检查 |
| `pnpm run test:community` | 搜索、星邮、CooDock、CooLink 回环、登录适配和签名目录测试 |
| `pnpm run stage:app` 后运行 `pnpm run smoke --packed` | 组装并启动与分发目录布局相同的 Core，需要联网安装运行时依赖 |
| `pnpm run build:installer` | 构建当前平台安装包，输出到 `dist/`，不会上传 |

更详细的配置、可选组件与排错见 [运行手册](tina/RUNBOOK.md)。整体按 [GNU AGPL 第 3 版](LICENSE) 提供，保留各组件原始许可和署名。上游排除的两套角色贴图未随本项目分发。参见[来源和授权](tina/UPSTREAM.md)。

## English

The optional [Step 5 package](packages/cortico-world-step5-advisory) adds offline ablation and paired replay. Tina keeps `step5` disabled by default. Existing users can keep their current settings. Standalone clients can import `ablate` and `replay` from `cortico-world-step5-advisory/review` without mounting a World.

**Step 4 · 4.1.0** · [Release notes](docs/releases/v4.1.0.en.md). Review comparable tasks before adopting a change. Built-in Worlds ship with this desktop. Install the standalone distributions only on a separate host.

Tina Self Evolution is an independent desktop distribution based on Coopanion, with a vendored Cortico runtime, local notes, procedural learning, peer workers, mobile clients and community Worlds. Install Node.js 24, Git and pnpm 11.28.6, then run the commands in [安装与运行](#安装与运行). Start with `pnpm run smoke` for a fresh, keyless Core boot. `pnpm run demo` exercises a simulated fleet. Configure your own model in Settings for conversations. Data stays in a separate deployment. A fresh profile loads the console, pet and free search. Home shows the running state of local notes and tool review. Expand it for the tool results observed since startup and errors in the review process. [Local trials](docs/TINA-REVIEW.md) bind a procedure to a Git revision and compare retry outcomes within one model and tool contract. Usage counts and signed updates are optional, each with a separate approval. Windows installations and Linux x64 AppImages can receive signed updates. Networked Worlds send requests to their configured services. The Starpost panel verifies the bundled catalog offline. Open the official web app and choose 游戏和小程序 to install or update CooDock, Mystery or Werewolf. The optional [CooLink client](mobile/coolink-ffa/README.md) includes a loopback check for pairing, chat receipts and revocation with a temporary Coo host over Cortico Link v1. Open CooLink device settings from the tray and select Other devices. CooDock remains available separately. The bundled Core keeps new hidden events out of restart delivery. Older unmarked entries retain their prior recovery behavior. Concurrent retries of a voice reply share the in-flight render.

The [Swarm CLI](scripts/swarm/README.md) can resume a task, inspect a declared file and record an assessment. A worker's report and the reviewer's verdict are separate events. Repeated tool failures produce local leads. Only `active` mode can add a suggestion to an existing request. Different machine error codes are kept apart. The optional CooLink pairing carries host administration rights. Pair only a trusted personal device. A chat receipt verifies a line in the app, with no inference about who read it.

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

The combined work is distributed under [GNU AGPL version 3](LICENSE). Eligible changes in selected components have a [separate commercial option](LICENSING.md). See [source and component notices](tina/UPSTREAM.md) for original authors, upstream commits and separately distributed assets.
