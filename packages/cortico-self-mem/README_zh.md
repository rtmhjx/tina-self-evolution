# cortico-self-mem · [src/cortico-adapter.mjs](src/cortico-adapter.mjs) · [src/persona.mjs](src/persona.mjs)

[English](README.md) · 运行环境为 Node.js 24 及以上版本和 Git，使用内置 SQLite WAL 与 FTS5，无第三方运行时依赖。

Self-Mem 保存原始记录、可追溯版本的备忘、窗口账本和选入画布的上下文。备忘反映记录时的观察或判断。过程验证、采纳、部署和设备授权由相应宿主处理。只读检索和轮次提醒都不会要求补写备忘。

## 记录并回看旧版本

```js
import { createCorticoSelfMemFacet } from 'cortico-self-mem/cortico';

const memory = createCorticoSelfMemFacet({
  dataDir: './local-notes',
  agentId: 'study',
  toolSurface: 'v2',
  allowSelfPatch: false,
  captureReasoning: false,
});
try {
  const saved = await memory.toolkit.call('mem_note', {
    id: 'recall-example',
    content: 'I confused velocity with acceleration.',
  });
  await memory.toolkit.call('mem_note', {
    id: saved.ref,
    append: 'Velocity is the rate of change of position.',
  });
  const first = await memory.toolkit.call('mem_read', { ref: saved.ref, rev: saved.rev });
  console.log(first.content);
} finally {
  await memory.close();
}
```

`mem_note` 返回 `ref` 和 12 位 Git 提交号 `rev`。省略版本或显式使用 `HEAD` 时，返回当前备忘及该文件最近修改的版本。写入其他备忘不会改变它的标识。传入具体提交号时，回读该快照的正文和截至该提交的修订记录。分页时保留同一个 `rev`，将回执中的 `nextOffset` 传给 `offset`。

显式空版本或格式不合法时返回 `INVALID_REV`。找不到备忘或无法解析指定的备忘版本时返回 `NOT_FOUND`。不可变的 `src:ID` 原始记录不支持历史 Git 版本。备忘回执中的 `unverifiedRefs` 列出无法核对的引用。即便引用能解析，也只能确认对应记录存在。

## 有条件的编辑

v2 的 `mem_ledger` 写入需要字符串 `text`。省略正文、传入 `null`、错误类型或纯空白都会报错并保留账本。v1 的对应字段为 `newText` 和 `oldText`。

| 动作 | 范围 | 显式传入 `text: ""` 的含义 |
| --- | --- | --- |
| `set` | `section` 指定的章节。写入正文时可新建 | 删除该节 |
| `append` | 账本末尾 | 拒绝空追加 |
| `replace` | `old` 唯一匹配的片段 | 删除该片段 |
| `replace` 且省略 `old` 或传入 `""`、`"*"` | **整本账本** | 清空账本 |

先读后写时，可将 `mem_ledger({action:"read"})` 的 `revision` 传给 `expectedRevision`。即使分段读取，该版本也覆盖整本账本。版本已变化时写入失败，返回 `LEDGER_REVISION_CONFLICT` 和 `currentRevision`。重新读取正文后再合并修改。省略此字段时不校验版本，旧版 v1 客户端发送的默认空串也表示不校验。备忘的 Git 版本使用独立的 `rev`。

使用 `mem_note` 修改一节时，传入 `id`、`section` 和 `content`。仅显式 `content: ""` 删除该节。追加用非空的 `append` 字符串，只修改待办状态时可省略正文。宿主序列化时需保留字段缺失的状态。若旧客户端自行补空串，接收端无法判断删除是否出于本意。

## 实际挂载位置

| 入口 | 挂载内容 |
| --- | --- |
| `SelfMem` | 本地所有者接口。默认系统块含画布、可用的近期摘录和页脚。部署引导、引用指南和账本可选。 |
| `createCorticoSelfMemFacet` | 按当前挂载生成工具及说明。宿主可以只注册工具。仅在显式调用时采集回合。 |
| `createSelfMemBot` / `SelfMemPersona` | 工厂描述默认配置。实际会话使用生效的工具、记忆引导和可选的部署种子。此集成会监听会话记录和送达事件。 |
| `self-mem mcp` | 初始化、提示词、资源和会话启动沿用 `tools/list` 的工具声明。切换查看的账本不改变写入身份。启动会话时传入 `includeGuide: false` 可省略工具指南。 |
| `self-mem serve` | 默认仅回环监听的所有者 HTTP 接口。Persona 还可显式开启遵循挂载权限的回环兼容导入服务。两者均不会运行语义审阅作业。 |

既有集成默认使用 v1。v2 提供 `mem_search`、`mem_read`、`mem_note`、`mem_ledger` 和获得授权时的 `self_memory_patch`。时间浏览、未引用记录和待办通过检索与备忘参数提供。旧工具别名只供直接调用工具包的兼容代码使用。

`allowSelfPatch: false` 会移除画布工具，Persona 面板和导入接口也不能改写画布。v2 默认可写本窗账本，其他窗口只读。所有者可用 `allowCrossLedgerWrite: true` 授予跨窗写入权限。v1 保留既有共享写入行为，允许显式关闭。工具授权只约束该接口。不同用户间的数据隔离依靠独立存储和系统访问控制。

Persona 每个逻辑会话选取一次 `memoryGuidance.mode`，可选 `minimal` 或 `guided`。模式修改在下一会话生效。角色或能力变化后，重新生成系统前缀时会丢弃不匹配的旧缓存。自定义部署种子、显式覆盖文本和历史文档均保留。预设用于初始化新库。

## 工具轮次

独立 Bot 每次唤醒时读取一次 `selfMem.rounds`。默认 `{ "soft": 0, "hard": 0 }`，不提醒，也不额外限制工具轮次。正数 `soft` 指定一次提醒，正数 `hard` 指定本批结束轮次。两者均为正数时，`soft` 不能超过 `hard`。若两者相同，提醒提前一轮，只有一轮时不提醒。运行中改动轮次设置，在下次唤醒时生效。上下文交接、存储和回执容量、已挂载角色的权限仍然生效。

## 本地使用

```sh
self-mem doctor --json
printf '%s' 'one local observation' | self-mem note --dir ./local-notes --id trial --stdin
self-mem read --dir ./local-notes --ref note:trial
self-mem search --dir ./local-notes --scope notes --query observation
self-mem mcp --dir ./local-notes --tool-surface v2 --agent study --no-self-patch
self-mem serve --dir ./local-notes --host 127.0.0.1 --port 4310 --disable-rollback
```

在源码目录可用 `node bin/self-mem.mjs` 替代 `self-mem`。私密正文可通过 `note --stdin` 输入，避免写入命令行参数。`read --rev` 指定 Git 版本。账本默认逐次提交 Git。使用 `--ledger-mode wal` 时先写本地 SQLite，检查点或正常关闭时再写入 Git。`--help` 还列出 `recall`、`timeline`、`status` 和 `bench` 等命令。

默认数据目录为 `SELF_MEM_DIR` 或 `~/.cortico-self-mem`。分离存储时同时配置 `SELF_MEM_AUTHORITY_DIR` 和 `SELF_MEM_DEVICE_DIR`。显式指定 `--dir` 后使用所选本地库，不继承其他存储目录或 `SELF_MEM_URL`。同样支持 `CORTICO_SELF_MEM_*` 别名。

MCP 远程模式将请求发送至 `--remote-url` 或 `SELF_MEM_URL` 指定的服务。Persona 可配置 `remoteUrl` 和 `tokenEnv`。客户端拒绝跟随重定向。接入个人数据前请核对目标服务。HTTP 所有者可通过 `--no-self-patch` 关闭画布编辑及回滚，也可通过 `--disable-rollback` 单独关闭回滚。默认健康检查保持原样，`/v1/health?capabilities=1` 可查询两项权限。

底库沿用原有的采集默认值。对新记录启用 `captureReasoning: false` 时，Persona、兼容导入、显式回合采集和可选的会话采集器都会过滤已识别的结构化推理字段和内容块。采集器另支持 `--no-reasoning`。旧档案、输入日志、自由文本和显式写入的备忘不受影响。手机通道标签仅标明记录来源，不会自行开启设备控制或网络同步。

## 许可

**cortico-self-mem 4.0.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.1 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。
