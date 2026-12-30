<!-- Owner: scripts/swarm/runtime.mjs, flagship.mjs, review.mjs -->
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

## 同一任务的派发、核验和修订

`up` 默认提供四个本机服务，SelfMem 使用 4310，旗舰回执使用 4321，工作进程使用 4331 和 4332。地址均为 `127.0.0.1`。用 `status --json` 查看启动配置。省略 `--mode` 时运行模拟模式。以下命令需要本项目的 BYOK 入口。

`dispatch --wait` 等工作进程回报或提出问题。`result` 只读查询，`result --wait` 还可等旗舰对 `done` 的判定。等待超时不取消任务，也不会重发派单。单次等候默认 90 秒。任务 ID 长 3 至 80 个字符，可用英文字母、数字、点、短横线和下划线。

```sh
pnpm run swarm dispatch --worker a --task demo-001 --goal "在本次工作目录创建 answer.txt，正文为 21，交付这个文件。" --wait --json
pnpm run swarm result --worker a --task demo-001 --wait --json
```

收到问题或需要修订时，按当前状态选一条命令。`steer` 补充要求并保留初始目标。`revise` 仅在该工作进程空闲且原任务已完成时重新打开同一任务。`cancel` 用于取消运行中的任务。

```sh
pnpm run swarm dispatch --kind steer --worker a --task demo-001 --goal "只写数字，无需标题。" --wait --json
pnpm run swarm dispatch --kind revise --worker a --task demo-001 --goal "请核对数字并重新交付原文件。" --wait --json
pnpm run swarm dispatch --kind cancel --worker a --task demo-001 --goal "停止这项工作。" --json
```

| 回执 | 含义 |
| --- | --- |
| `need_decision` / `awaitingAsync` | 正在等决定或外部事件，保留任务号 |
| `received: true` | 旗舰收件箱有同一工作进程、任务、版本和序号的结构化回执 |
| `artifactCheck` | 工作进程已检查的本地路径数。存在且非空不能证明内容符合目标 |
| `acceptance.outcome: pending` | 尚无旗舰结论。查询超时可见 `timedOut` |
| `accepted` / `needs_work` / `unknown` | 旗舰说明了接受、需要修订或证据不足的理由。可独立检查文件和测试结果 |
| `blocked` / `failed` | 查看原因。超出已配置的跳数时，`result` 显示 `HOP_LIMIT_EXCEEDED`，不会沿用上次回执 |

旗舰用 `review_delivery` 的 `inspect` 读回回执或本次工作进程声明的相对路径文件。大文件按 `nextOffset` 继续读取。二进制按 base64 返回，页面摘要对应原始字节。外部链接只作为引用，目录或越出工作区的路径无法读取。验收记录只归档一次。重交产生新回执，旧结论仍保留。CLI 的 `result` 面向当前运行中的工作组，停止后请检查本次运行的事件库。

CLI 在派发时读取一次状态，填入版本和序号。并发协调时可以提供 `--expected-epoch`、`--expected-assignment-rev`、`--expected-report-seq`。版本变化时先查询。新任务跳数默认不限，`--max-hops` 可限定该任务，补充或修订沿用原预算。工作进程默认由宿主根据实际模型输入和调用绑定版本。需要模型显式提交四个字段时，将 `swarm.json` 对应 `workers[i].strictFence` 设为 `true`，重启后用 `status --json` 核对。

## 运行配置和数据

- `rounds.soft` 和 `rounds.hard` 默认均为 0，分别控制提醒和停止。上下文容量与服务商限额仍然生效。`thinking` 与 `reasoningEffort` 使用各节点的实际配置。自我进化的 `maxCardsPerRound`、`maxTokensPerSession` 只控制临时提示。零表示停用相应提示额度，后者设为 `null` 可不设会话总额。
- `down` 停止各 Core 和共享记忆进程。默认运行 900 秒，可在启动时用 `--ttl-sec` 设置 5 至 86400 秒。`--wait` 只影响命令行等待，不会修改上述时限。
- 每个节点使用 Coo Bot 的工作区文件工具、自己的账本和共享笔记。工作进程另有 `peer_report`，旗舰另有 `review_delivery`。BYOK 组不挂载桌面控制、手机或 shell，也不接管外部 `--worktree`。需要复用外部成果时，可由上层应用负责导入、测试和交付。
- 显式写入的笔记可在同组复用。工具回执、读到的文件、记忆和相关事件会进入对应节点的模型上下文。任务和回报会到达旗舰的模型。使用不同服务商时，请确认这些内容可以跨服务共享。

| 相对目录 | 用途 |
| --- | --- |
| `.secrets/` | 初始化时生成的本机服务令牌 |
| `.runtime/` | 进程状态与停机信息 |
| `byok/self-mem/` | 独立共享笔记、Git 历史和 SQLite 索引 |
| `byok/deployments/<id>/data/sessions/<runId>/` | 本次 Core 会话、事件、验收与 `workspace/` 文件 |
| `byok/deployments/<id>/data/self-evo/` | 节点工具使用统计与试验记录 |
| `episodes.jsonl` | 派单状态和序号，BYOK 模式省略任务正文和回报内容 |

重启会使用新的会话目录。显式保存的笔记和节点统计仍在原目录。停止进程不会删除数据。请将整个工作组目录作为私人数据保管。
