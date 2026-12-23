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

备份前先退出桌面应用和运行中的 Swarm，完整复制对应目录。部署文件、SQLite 旁的 WAL 文件、Git 历史和扩展目录可能互相关联。不要将数据复制到本库会提交的路径中。源码版应用数据位于 `build/data`，清理构建缓存时请保留此目录。

## 笔记与经验

1. 打开高级设置的 **Tina** 分组。确认记忆已启用，保留身份文档改写开关为关闭状态。修改这些项目后重启。
2. 让 Coo 记下无敏感信息的测试笔记，另开会话请它搜索该笔记。没有 Git 时，笔记工具停用，其他功能可继续运行。
3. 经验反馈默认使用 `shadow`。观察工具执行结果和本地统计后，可以用 `active` 进行临时提示，或用 `off` 关闭。临时提示不追加到用户或助手的会话历史中。
4. 下面两条命令只读计数，不显示笔记内容。若使用自定义目录，把示例中的路径改为所选部署的 `data` 子目录。首次写入前，可能返回 `initialized: false`。

```sh
pnpm run state memory --data-dir build/data/home/companion/data
pnpm run state evolution --data-dir build/data/home/companion/data
```

记忆保存在部署数据下的 `self-mem`，经验库为 `self-evo/reflex.sqlite`。Tina 默认不会自动导入旧助手的聊天和私人记忆。普通笔记由记忆工具显式写入。工作区有自己的文件和历史。不要把含密钥的目录用作模型工作区。

## 工作区与多进程

要编辑文件，先新建一个用于试验的目录并准备好可回退的版本，再在 World 设置启用 `workspace`。执行的命令拥有当前宿主账户的权限。使用 `hot-change` 前需要登记可信模块路径、通信形式和允许的工具。Step 4/5 的只读建议可以独立运行，无需开放 shell。

| 目标 | 命令 |
| --- | --- |
| 查看离线演练和报告 | `pnpm run demo` |
| 离线验证旗舰、两个工作进程和共享记忆 | `pnpm run swarm selftest` |
| 查看 CLI 参数 | `pnpm run swarm --help` |
| 检查自己启动的进程 | `pnpm run swarm status --json` |
| 结束运行并释放端口 | `pnpm run swarm down` |

Windows 便携版在解压目录中打开 PowerShell，把上表的 `pnpm run swarm` 换成 `.\tina-swarm.cmd`。例如 `.\tina-swarm.cmd selftest` 不需要另装 Node.js 或 Git。自检会创建临时目录，运行完毕后自动清理。实际使用时，默认将状态和笔记保存在当前目录的 `.cortico-swarm` 下，请单独备份。

[协作命令](../scripts/swarm/README.md) 说明自己的模型、派单和停止操作。真实模型模式的单次默认时限为 15 分钟。共享笔记位于本组的独立目录。工作进程只开放笔记、任务账本和回报工具。手动启动桌面 World 与命令行 Swarm 时请使用不同端口。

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

首次创建的 Tina 桌面部署把 `milkcoo-app` 设为关闭状态和回环监听。要使用手机，在可信局域网中选择电脑实际的局域网地址，设置访问凭据，确认只允许自己的设备访问，再开启该 World。桌面版已有独立通道，默认端口 7801。详见 [Android](../mobile/android/README.md) 和 [iOS](../mobile/ios/README.md)。不要公开个性化安装包或连接码。跨网中继按其自己的规则使用，测试不访问付费中继。

## 打包与核验

从 Git 源码构建时，`pnpm run assets:mobile` 可恢复上游通用模板。已经有原始 npm 压缩包时，可加 `--archive /path/to/package.tgz`。完整模板会增加约 117 MB 磁盘用量。运行 `pnpm run doctor --require-mobile` 核验，之后可以重新打包常规应用。Windows 便携包固定排除下载的 APK、IPA 与 ZIP，另行提供独立 Android 测试包。

```sh
pnpm run setup:electron
pnpm run verify
pnpm run build:windows-portable
```

常规安装包使用 `pnpm run build:installer`。打包需要访问 npm、Electron 以及 Windows 的 MinGit 发布源。项目固定校验 MinGit 和本地缓存的 Electron 归档。便携版支持在 Linux 上交叉构建 Windows x64，不会自动签名或发布。源项目的自动发版、CLA 机器人和安装器发布任务已去除。可选的只读 GitHub Actions 验证模板保留在 [ci/github-actions.yml](ci/github-actions.yml)。

## 遇到问题

- 只有 Electron 缺失时，源码类型检查和大部分回归仍可用。运行 `pnpm run setup:electron`，需要离线安装时加 `--archive` 和与当前平台、架构及版本匹配的 Electron 官方 ZIP 路径。然后执行 `pnpm run doctor --require-electron`。
- 桌面与手机连接失败时，先检查 World 的监听地址、端口、凭据和本机防火墙。CooLink 的 Link v1 需要额外的宿主能力。
- 第三方发行包校验失败时先保留本地文件，查阅对应锁文件和上游变更。不要跳过校验。
- 没有图形会话、系统语音组件、真机、专用中继或额外客户端模板的环境，会有相应的跳过项。离线验证使用临时目录、合成数据和进程内回环服务，不以用户的模型密钥或生产账号执行。
