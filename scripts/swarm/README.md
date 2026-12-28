# Tina 多进程协作

源码版从仓库根目录运行 `pnpm run swarm`。需要 Node.js 24、Git 和已完成的 `pnpm install --frozen-lockfile`。命令行直接加载 Cortico 0.3.0-beta.0 和 Coo Provider，无需启动桌面端。默认目录是当前目录下的 `.cortico-swarm/`。换目录时，每条命令都传相同的 `--dir`。

Windows 便携版在解压目录中打开 PowerShell。以下命令的 `pnpm run swarm` 均可换为 `.\tina-swarm.cmd`。入口调用自带的 Electron 运行时和 MinGit。初次使用运行 `.\tina-swarm.cmd selftest`，四项测试均应通过。

## 先离线验证

```sh
pnpm run swarm selftest
```

测试在临时目录启动独立的旗舰 Core、两个工作 Core 和一个共享 SelfMem 进程。测试模型只监听本机回环地址，使用 Responses 流式接口发出工具调用。一个工作进程写入随机笔记，另一个通过检索找到内容并汇报。测试还检查认证、无法完成任务时的回执、自动退出和端口释放。无需付费账户或现有部署。

## 使用自己的模型

先在专用目录初始化一次。端口冲突时，可改用新目录并在初始化命令中指定 `--base-port 21000`。

```sh
pnpm run swarm init
```

如果本机已有能处理工具调用的 Responses 服务，请按实际情况替换端口和模型名。下面的命令会向 `http://127.0.0.1:8000/v1/responses` 发送请求。此模式不附加认证密钥。

```sh
pnpm run swarm up --mode byok --model-url http://127.0.0.1:8000/v1 --model local-model --ttl-sec 900
pnpm run swarm status --json
pnpm run swarm dispatch --worker a --task list-001 --goal "列出一次演示前要检查的三件事，保存为标题为 demo-checklist 的共享笔记并汇报。" --wait --json
pnpm run swarm dispatch --worker b --task check-002 --goal "在共享笔记中查找 demo-checklist，指出还缺的一项检查并汇报。" --wait --json
pnpm run swarm board --once --json
pnpm run swarm down
```

使用预设云服务时，先通过系统的密钥管理方式，在当前终端配置以下环境变量。将上面的启动命令换成 `pnpm run swarm up --mode byok`。默认模型名来自 `swarm.json`，请确认账户可用。模型调用按所选服务的规则计费。启动空闲进程不会请求推理。

| 角色 | 预设服务 | 环境变量 |
| --- | --- | --- |
| 旗舰 | OpenAI Responses | `OPENAI_API_KEY` |
| worker-a | DeepSeek Chat | `DEEPSEEK_API_KEY` |
| worker-b | Gemini | `GEMINI_API_KEY` |

`--model-url` 只接受指向 `127.0.0.1` 的 HTTP 地址，覆盖所有节点的服务地址，并跳过云端密钥读取。云端模式仅向内置预设地址提供相应密钥。请勿在命令行、任务正文或配置文件中放入密钥。

## 派单和停止

- 一次成功的 `up` 会返回四个服务。默认端口为 SelfMem 4310、旗舰回执 4321、工作进程 4331 和 4332，均只绑定到 `127.0.0.1`。旗舰接收和检查工作进程的回报，CLI 返回工作进程的汇报内容。
- 任务 ID 使用 3 至 80 个英文字母、数字、点、短横线或下划线。给每项任务分配新 ID。可从两个终端分别向 `a` 和 `b` 派单。需要共享前一个任务的结果时，等待第一项成功后再发第二项。
- `--wait` 默认最多等 90 秒，可用 `--timeout-sec 120` 调整。结果在 `completion.summary` 中，`completion.status` 为 `done` 表示成功。工作进程报告受阻或失败时命令以非零状态退出。等待超时后任务仍可能在运行，使用 `status --json` 查看，或用 `down` 停止整组进程。
- 收到 `need_decision` 时会显示工作进程的问题并以非零状态返回，原任务仍占用该进程。此入口只支持新派单。可把决定写进新的任务，交给另一个空闲进程，或停机重启后重新派单。
- `down` 请求监管进程停止各 Core、写回账本并关闭监听端口。默认 900 秒后自动停止，`--ttl-sec` 范围为 5 至 86400 秒。启动命令返回后进程在后台运行，提前结束请主动执行 `down`。
- 省略 `--mode` 时仍为原有的 `mock` 模式，适合验证命令和工作流。只有 `byok` 会在本项目中启动模型驱动的 Core。单独发行的上游 CLI 有独立的启动流程，使用本目录上一级的 `scripts/swarm.mjs` 进入 Tina 适配。

## 权限和数据

工作进程仅能调用共享笔记、自己的任务账本、`peer_report` 和 `end_turn`。旗舰能读取共享笔记并结束当前轮次。没有系统命令、文件工具、桌面控制、网络搜索、主动改写 SELF.md 或 `--worktree` 权限。需要这些权限的任务请在单独配置的桌面工作区执行。

只在明确调用记忆工具时保存笔记。共享库不会自动收录聊天记录或推理内容。每个工作进程的任务、工具回执、检索结果都会发给该进程配置的模型。汇报会进入旗舰的模型上下文。不同云服务之间只应共享允许它们处理的信息。

| 相对目录 | 用途 |
| --- | --- |
| `.secrets/` | 初始化时生成的本机服务令牌 |
| `.runtime/` | 本次运行的进程和停止信息 |
| `byok/self-mem/` | 本组独立共享笔记、Git 历史和 SQLite 索引 |
| `byok/deployments/<id>/data/sessions/<runId>/` | 当次 Core 会话、事件和工具记录 |
| `byok/deployments/<id>/data/self-evo/` | 该节点的工具使用统计 |
| `episodes.jsonl` | 派单和完成记录，Tina BYOK 省略任务正文 |

重新启动会使用新的会话目录。显式保存的共享笔记和统计仍保留在本组目录中。切换数据用途时请初始化不同的目录。停止进程不会删除数据。请将整个运行目录保留在本机，勿上传或提交。
