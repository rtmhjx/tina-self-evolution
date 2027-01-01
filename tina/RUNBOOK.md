# 使用 Tina Self Evolution

## 第一次打开

源码版需要 Node.js 24、pnpm 11.28.6 和 Git。使用 [首页](../README.md) 的命令启动。桌面应用要求可用的图形会话。无显示器的机器可以使用命令行和 `pnpm run smoke`。选择模型后，服务商将收到为回答问题而组装的上下文，可能包含模型请求读取的本地笔记。请只启用你打算使用的服务。

Windows 便携版需先完整解压到可写的短路径，再运行 `Tina Self Evolution.exe`。下载压缩包的目录里不要放旧版本的数据。首次运行会在程序旁创建 `data`，卸载前请先备份它。此交付的测试构建未用发行证书签名。核对随附的 SHA-256 后再使用。

启动时的默认目录如下。若设置了 `CORTICO_COMPANION_DATA`，则以这个路径为准。

| 运行方式 | 路径 |
| --- | --- |
| 源码启动 | 仓库内的 `build/data` |
| Windows 便携包 | 解压目录下的 `data` |
| macOS 安装版 | `~/Library/Application Support/Tina Self Evolution` |
| Linux 安装版 | 系统应用配置目录下的 `Tina Self Evolution`，通常为 `~/.config/Tina Self Evolution` |

同一台机器可以分别运行三种桌面产品。安装目录与数据目录中的产品标识会阻止跨产品覆盖。原版兼容带有原部署记录的旧数据，其他产品初次使用请指定空目录。不要复制数据目录来实现跨产品同步。

| 产品 | 控制台 | 桌宠 | 手机 | 副流 |
| --- | ---: | ---: | ---: | ---: |
| Tina Self Evolution | 17788 | 7797 | 7801 | 7811 |
| Tina Learning | 17888 | 7897 | 7901 | 7911 |
| Tina Personal | 18088 | 8097 | 8101 | 8111 |

表内是新建时的首选端口。实际连接用当前进程公布的服务地址。已有部署的端口沿用原配置。配置分产品的[统计](../docs/TELEMETRY.md)和[更新](OTA.md)后，需要在该产品内分别开启。

备份前先退出桌面应用和运行中的 Swarm，完整复制对应目录。部署文件、SQLite 旁的 WAL 文件、Git 历史和扩展目录可能互相关联。不要将数据复制到本库会提交的路径中。源码版应用数据位于 `build/data`，清理构建缓存时请保留此目录。

## 笔记与经验

1. 打开高级设置的 **Tina** 分组。确认记忆已启用，保留身份文档改写开关为关闭状态。修改这些项目后重启。
2. 让 Coo 记下无敏感信息的测试笔记，另开会话请它搜索该笔记。没有 Git 时，笔记工具停用，其他功能可继续运行。
3. 经验反馈默认使用 `shadow`。观察工具执行结果和本地统计后，可以用 `active` 进行临时提示，或用 `off` 关闭。临时提示不追加到用户或助手的会话历史中。
4. 下面三条命令只读计数，不显示笔记内容。若使用自定义目录，把示例中的路径改为所选部署的 `data` 子目录。首次写入前，可能返回 `initialized: false`。

```sh
pnpm run state memory --data-dir build/data/home/companion/data
pnpm run state evolution --data-dir build/data/home/companion/data
pnpm run state review --data-dir build/data/home/companion/data
```

[本机复盘](../docs/TINA-REVIEW.md) 使用 `self-evo/review.sqlite` 关联工具、任务和笔记版本。记忆保存在部署数据下的 `self-mem`，经验库为 `self-evo/reflex.sqlite`。Tina 默认不会自动导入旧助手的聊天和私人记忆。普通笔记由记忆工具显式写入。工作区有自己的文件和历史。不要把含密钥的目录用作模型工作区。

## 工作区与多进程

桌面部署位于数据根的 `home/companion/`。同名文件可能属于不同目录。

| 使用入口 | 存放位置 | 核验方式 |
| --- | --- | --- |
| Coo 自带的文件工具 | `workspace/` | 以 `read_file` 读回，Git 可用时保留版本 |
| `mem_note`、`mem_read`、`mem_ledger` | `data/self-mem/` | 笔记指定 Git 修订，账本读取后可用 `expectedRevision` 做条件写入 |
| 选装的 `workspace_*` | 默认 `data/workspace/`，或你配置的工作目录 | 使用该 World 的文件工具或命令在同一根目录复核 |
| Swarm 节点的文件工具 | 组目录下的 `byok/deployments/<id>/data/sessions/<runId>/workspace/` | 工作进程报相对路径，旗舰用 `review_delivery` 读取 |

开启 `workspace` 前选定目录及权限。命令拥有当前宿主账户的权限。使用 `hot-change` 时登记可信模块和可调用工具。Step 4/5 的离线评估无需开放 shell。

`mem_ledger` v2 的 `revision` 是整本可见正文的 16 位摘要，与笔记的 `rev` 不同。修改冲突时读取当前内容再决定怎样合并。显式空字符串会删除选中的范围，整本替换时可清空全本。省略正文、`null`、纯空白或互相冲突的别名会被拒绝。旧客户端若把缺失正文转换成空串，应同时升级。删除笔记章节请显式给出 `section` 与 `content: ""`。

| 目标 | 命令 |
| --- | --- |
| 查看离线演练和报告 | `pnpm run demo` |
| 离线验证旗舰、两个工作进程和共享记忆 | `pnpm run swarm selftest` |
| 查看 CLI 参数 | `pnpm run swarm --help` |
| 检查自己启动的进程 | `pnpm run swarm status --json` |
| 结束运行并释放端口 | `pnpm run swarm down` |

Windows 便携版在解压目录中打开 PowerShell，把上表的 `pnpm run swarm` 换成 `.\tina-swarm.cmd`。例如 `.\tina-swarm.cmd selftest` 不需要另装 Node.js 或 Git。自检会创建临时目录，运行完毕后自动清理。实际使用时，默认将状态和笔记保存在当前目录的 `.cortico-swarm` 下，请单独备份。

[协作命令](../scripts/swarm/README.md) 说明使用自己的模型、按原任务号修订和停止运行的方法。默认 15 分钟后停止。从桌面单独启用副流时，请与命令行进程使用不同端口。

## 搜索、星邮、登录与手机

搜索先用默认的 `free_search`。若某个搜索源不可达，在该 World 的设置里只启用本地可用的来源。查询词可能出现在服务提供方的请求记录里。

登录星邮、花语乡与 CooDock 时，分别按各自页面的提示操作。FFA 账号授权、星邮 bot 配对、手机到电脑的设备连接相互独立。桌面程序不会把浏览器会话转交给其他 World。星邮的「游戏和小程序」由[官网](https://www.starpost.com.cn/app/social)承载。选择入口后，按官方页面提示完成登录、安装或更新。若要核对新版本，先在项目根运行以下命令。

```sh
pnpm run verify:hub
pnpm run verify:hub --check-online
```

需要更新内置目录时，运行 `node tina/verified/verify.mjs --refresh`，审查变更，再运行 `pnpm run build:cortico` 重建星邮面板和设置界面。

形象工坊单独发行。首次从源码安装时先完成一次桌面构建，并在应用完全退出后操作。

```sh
pnpm run install:workshop
pnpm run install:workshop --data "/path/to/a/dedicated/data-directory"
```

上面两种命令分别用于默认数据目录和指定的数据目录，按需选择一条即可。若使用官方离线包，在命令末尾加 `--archive` 和该 npm 包的文件路径。脚本只接收锁定版本，并拒绝覆盖已有的不同来源安装。重启后检查扩展列表。激活前请检查其外部服务和账户要求。

Windows 便携版在项目源码根目录用 Node.js 24 运行下列命令。这个入口直接使用便携版的依赖与本地扩展仓库，不要求先安装整套开发工具。把路径改为含有 `Tina Self Evolution.exe` 的目录。安装后工坊默认关闭。安装脚本优先采用 `--data`，其次读取 `CORTICO_COMPANION_DATA`，未指定时使用便携程序旁的 `data`。

```powershell
node scripts/fetch-release.mjs workshop --portable ".\dist\windows-x64"
```

首次创建的 Tina 桌面部署把 `milkcoo-app` 设为关闭状态和回环监听。要使用手机，在可信局域网中选择电脑实际的局域网地址，设置访问凭据，确认只允许自己的设备访问，再开启该 World。开启后先核对本产品的手机端口。设备受理和效果确认分开显示。等候超时请用原操作号查询，避免重复执行。详见 [Android](../mobile/android/README.md) 和 [iOS](../mobile/ios/README.md)。不要公开个性化安装包或连接码。跨网中继按其自己的规则使用，测试不访问付费中继。

### 用 CooLink 收发消息

1. 桌面程序运行时，从托盘菜单选择 **CooLink 设备设置**，浏览器打开当前 Core 的设置。在 **其他设备** 中启用 **允许其他设备连接**，再生成配对码。只有这一步会开启入口。若系统不显示托盘，在本机打开本次 `logs/core.log` 中的 WebUI 地址，点齿轮进入设置。
2. 在手机 CooLink 选择 **连接电脑 → 填写地址或配对链接**，使用电脑配对卡给出的局域网地址和端口，再输入当次六位码。无需 FFA Hub 账号。配对凭据具有宿主管理权限，直接连接为明文，仅用于可信网络和自己的设备。
3. 在电脑核对 **已配对的设备** 中的在线状态。需要自动回复时配置模型并恢复运行。一次 `phone_say` 的 `chat_dom` 只说明客户端写入聊天行。`world_only` 表示接收，尚未证实显示。
4. 配对和开关跨重启保留。要撤销授权，在 **其他设备** 移除对应设备并确认，随后可关闭连接开关。单独关开关会关闭监听和作废配对码，保留已授权设备。

## 打包与核验

默认构建不捎带本地下载的 APK、IPA 或 ZIP。要内置一个 Android Companion v88，请先独立核对来源并用 Android SDK 的 `apksigner verify --verbose --print-certs` 验签。将 `TINA_ANDROID_TEMPLATE` 指向空白 APK 的绝对路径，`TINA_ANDROID_SHA256` 设为已核准的 64 位小写摘要，再运行打包命令。构建时还会核对清单、资源和签名结构。摘要只能确认选中的是同一份文件。测试签名仅用于本机验证。

`pnpm run assets:mobile` 能恢复旧上游通用模板，已有原始 npm 压缩包时可加 `--archive /path/to/package.tgz`。此操作额外占用约 117 MB，仅用于开发兼容测试，`pnpm run doctor --require-mobile` 可检查旧资源。旧版 v71 与本项目 v88 的应用标识不同，无法直接覆盖升级。

```sh
pnpm run setup:electron
pnpm run verify
pnpm run build:windows-portable
```

常规安装包使用 `pnpm run build:installer`。打包需要访问 npm、Electron 以及 Windows 的 MinGit 发布源。项目固定校验 MinGit 和本地缓存的 Electron 归档。便携版支持在 Linux 上交叉构建 Windows x64，不会自动签名或发布。源项目的自动发版、CLA 机器人和安装器发布任务已去除。可选的只读 GitHub Actions 验证模板保留在 [ci/github-actions.yml](ci/github-actions.yml)。

## 遇到问题

- 只有 Electron 缺失时，源码类型检查和大部分回归仍可用。运行 `pnpm run setup:electron`，需要离线安装时加 `--archive` 和与当前平台、架构及版本匹配的 Electron 官方 ZIP 路径。然后执行 `pnpm run doctor --require-electron`。
- 桌面与手机连接失败时，先核对所用协议。CooDock 使用该 World 配置的地址和凭据。CooLink 走 Cortico 原生 Link，不需要打开 CooDock。仅与自己管理的可信设备配对。断开不会撤销管理权限，移除设备后再检查配对是否失效。
- 第三方发行包校验失败时先保留本地文件，查阅对应锁文件和上游变更。不要跳过校验。
- 没有图形会话、系统语音组件、真机、专用中继或额外客户端模板的环境，会有相应的跳过项。离线验证使用临时目录、合成数据和进程内回环服务，不以用户的模型密钥或生产账号执行。

## Step 5

`step5-v4.1.0` 单独发布 [Step 5 顾问](../packages/cortico-world-step5-advisory)。原桌面标签 `v4.1.0` 仍携带 4.0.0 版顾问。只需要 Step 4 的部署可以继续使用原标签。

- Tina 从新标签构建后仍默认关闭 Step 5。先备份程序、配置、锁文件和数据，用副本试运行。保留已有 `worlds.step5.maxToolCases`，在需要回放的实例显式设置 `worlds.step5.enabled` 为 `true`，重启后检查 `step5_ablate` 与 `step5_replay`。保留原有 `step45` 开关。
- 独立 Cortico 只安装一份 `cortico-world-step5-advisory@4.1.0`。已启用内置入口时无需另装。只做离线分析可直接导入 `./review` 子路径，无需常驻 World。
- 先用副本删减提示或工具，再比较同一批案例的基线和候选观察值。查看未决案例和双方均成功时的成本覆盖。回放不会执行设备动作、改写记忆或自动采纳候选。
- 要停用时关闭同一开关并重启。要回退时停止试用实例，恢复原程序、配置、锁文件和对应的数据副本。

## Step 4

Tina 4.1.0 的桌面源码和内置组件使用同一版号。`tina/locks` 记录引入时的历史源版本，`licensing.json` 的 `currentVersion` 记录当前构建。框架 API、独立客户端和社区组件按自己的版本维护。

升级前关闭要迁移的实例并保留原程序与数据目录副本。在源码目录运行 `pnpm run doctor` 和 `pnpm run verify` 做独立自检。随后将 `CORTICO_COMPANION_DATA` 指向数据副本，用新版启动并核验迁移。先用默认观察模式检查工具绑定和笔记版本。涉及设备时分别确认预演、请求被接受和设备完成。对照任务不可比时保留原做法。回退时关闭新版，使用原程序及同一时间的备份，保留新数据供核对。

独立工作区、副流和 CooDock 与桌面内置副本各有自己的装配路径。同一实例只能登记一次同名 World。可选的 Step 5 回放保持关闭，按需启用。

### 4.1.0 的工作区组合

新装桌面登记十个 World，首次只开启控制台、桌宠和搜索。`selfMem` 和 `selfEvo` 由 Coo 提供。`selfEvo.mode` 设为 `off` 时关闭复盘。独立 `step4` 无需同时安装。旧的 `step45` 和 `step5` 只在各自原有部署开关明确为 `true` 时登记。旧配置可继续使用，原有 Step 5 组件保持 4.0.0。若要关闭兼容入口，先核对脚本对旧工具名的依赖，再关闭该项并重启。

若原先同时使用工作区和热加载，可将 `worlds.hot-change` 的完整配置复制到 `worlds.workspace.hotChange`，保留原工作区的根目录和权限，关闭顶层热加载。若只要桥，务必显式给 `permissions` 空数组。下面是只启用加载桥的片段。

```json
{
  "worlds": {
    "workspace": { "enabled": true, "permissions": [], "hotChange": { "enabled": true } },
    "hot-change": { "enabled": false }
  }
}
```

先在副本里检查注册表、保护名单、规则路径、`market`、`hold`、`status` 及自定义提示。`hotChange.enabled` 决定启动时采用哪一种组合，切换时重启。组合模式保留 `world_hot_change` 和桥的规则存储，工作区提示仍可由部署覆盖。独立 `hot-change` 的提示覆盖不会自动拼接。不能同时开启两个入口，配置冲突会使启动失败。要回退时还原原配置并重启。独立 Cortico 的 `world_operator` 使用 `worlds.workspace.operator`，请勿混用两种配置或规则文件。

## 0.3.0 候选版

本版以 Cortico 0.3.0-beta.0 运行，保留 Tina 现有桌面装配。首次试用请指定独立的数据目录，保留旧版本和原数据。现有流的事件、记忆、设备配对和模型配置不会随代码包分发。

- 默认 `selfEvo.mode=shadow`，只观察。切到 active 后，主流可以根据上一轮真实工具结果临时获得建议。仅有工具列表不会触发建议。回放时另行保留已发生的工具调用。部署可各自配置模型，回放数据按模型与任务分开比较。
- 首次启动只有控制台、桌宠和 Free Search 三个 World。模型轮次不设默认上限。可选的 step45 和 step5 都默认关闭。step45 仍提供三项离线工具，按流、模型与构建分别比较。它不会根据自报数据决定上线。step5 可在隔离部署中启用，对同一组案例执行规则删减和配对回放。测试夹具不能证明线上任务成功率提升。每次改动分别记录模型、任务、独立验收、耗时、轮数和成本。出现退化时保留原版本。
- [Fast CUA](../packages/cortico-world-fast-cua) 默认关闭。该 World 有单独的桌面操作权限。先选定隔离桌面和视觉服务，确认屏幕可以发送到该服务。使用本地部署时请显式配置 baseUrl、model 和独立的 FAST_CUA_API_KEY。Windows 桥需单独启动，默认只监听回环。
- CooDock 仅加载维护者提供的 presets.json。预设路径通过 worlds.milkcoo-app.presetsFile 指定，留空使用该 World 数据目录。通过已鉴权手机接口先预览，再执行 dryRun，确认后应用。切换失败时尝试回滚。保留预设快照目录和历史版本。
- 手机语音回复默认关闭。设置 worlds.milkcoo-app.autoTts.enabled 后，仅在手机近期上报允许语音、未静音且不在通话中时使用。服务默认在 127.0.0.1 的 8011 端口，要求 /v1/tts 返回内联 audio_base64。服务不可用时保留文字。未启用流式音频。新 Android 调试包的签名可能与旧调试包不同，覆盖安装前保留旧数据。

运行 pnpm run verify 复查全套桌面与扩展。运行 pnpm run stage:app 后执行 pnpm run smoke --packed 核验分发目录。Android 的独立测试见 mobile/android/README.md。
