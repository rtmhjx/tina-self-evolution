<!-- Owner: src/world.mjs, bin/wse.mjs -->
# 自我进化 · 工具（cortico-world-self-evolution） (v4.1.0)
桌面专用组合可用 `worlds.workspace.hotChange.enabled` 合并热加载，沿用 `world_hot_change`。先停用顶层热加载，再重启应用。独立 npm 版改用 `worlds.workspace.operator.enabled` 与 `world_operator`。两种配置互不替换。


> 本目录是 Tina 4.1.0 的桌面内置构建。独立扩展由其各自的仓库发布。使用内置实例时请勿重复注册同名 World。

**cortico-world-self-evolution 4.1.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.5 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

> 以顺手为第一原则的 Cortico 宿主机工作区 World（`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` 前像回滚 CLI）。
>
> Ergonomics-first host workspace World for Cortico (`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` preimage rollback CLI).

## 运行环境

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24 和 Cortico World API 6。文件和命令使用宿主账户权限。原 v2.x 沙箱版已迁至 [cortico-world-super-agent](https://github.com/rtmhjx/cortico-world-super-agent)。

- Linux / macOS 用 bash，缺少时回退到 sh。Windows 优先用 pwsh，其次为 powershell.exe，无需 Git Bash 或 WSL。`session: "shell"` 使用当前平台的解释器，Windows 下 `bash`、`sh` 也映射到 `powershell`。
- 普通命令可用 `command` 和 `args` 直接传参。Windows 路径可用 `C:/src/app.mjs:10-20` 或 JSON 字符串 `"C:\\src\\app.mjs#myFn"`。没有 `diff` 时，`wse diff` 使用内置 JS 实现。
- Linux 启用用户级 systemd 且 `useScope: true` 时，普通后台命令可跨宿主重载保活。其他平台正常关闭宿主时会取消本地后台作业。搜索和持久会话始终随宿主运行。
- Python 会话需要 Python 3，依次探测 `python3`、`python`、`py -3`。普通文件跳过语法检查时会说明原因。默认启用 `strictCritical`，关键文件只有通过校验才能写入。`exec` 设置的可执行位仅适用于 POSIX。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

## 组件关系 / Optional components

工作区可以独立安装。`permissions` 和 `allowRead`、`allowWrite`、`allowExecute` 决定可用工具。`rootDir` 设置默认目录，文件与命令沿用宿主账户的权限。`cfg.modelLanguage` 可选 zh（默认）或 en。

需要副流派单时，`cortico-world-peer-stream` 安装在副流。`cortico-world-hot-change` 的 `world_hot_change` 提供本地注册表和市场查询，两者都可按需使用。六个可选组件及回执说明见 [skills/full-stack-setup/SKILL.md](./skills/full-stack-setup/SKILL.md)。

The workspace runs independently. Read, write and execute grants determine which tools appear. Host permissions still apply. The peer bridge runs on assigned workers. Local registration and market discovery are separate operations.

## 写入文件 / Writing files

`workspace_write` 的 `mode: "append"` 保留原文件的每个字节，在末尾写入提供的文本。换行也由调用者提供。工具参数使用 `text`。旧程序直接调用时也可单独使用 `content`。同时传入两个字段会在写入前报错。`mode: "replace"` 替换全文。旧的 `append` 布尔值仍有效，两个字段都省略时仍然替换。指令冲突时文件不变。配置了状态目录时，写入回执提供恢复编号。`wse undo <id>` 会先检查文件是否有新的变化。

Use `mode: "append"` to add the supplied text, including any desired line break, at the end of a file. `mode: "replace"` writes the full file. The old `append` boolean still works. Omitting both replaces the file. Conflicting values fail before writing. Use `text` for the body. Legacy callers of the function can pass `content` alone. Supplying both fields fails before writing.

## Highlights

- **6 core workspace tools** (Node.js ≥ 24 ESM, Cortico World API 6).
- **`N:hh|` line-hash anchors & `#symbol` slicing** for safe, low-token atomic edits (`workspace_read` + `workspace_edit`).
- **10s soft-timeout auto-backgrounding** for both `workspace_run` and `workspace_search`, with completion auto-wake. Linux user systemd services can survive host reloads.
- **Persistent stateful REPL sessions** (`shell`, `powershell`, `python`, `node`, or named sessions) via `workspace_run.session` + `workspace_job(action:"input")`.
- **Syntax checks** across 13 code/config extensions. `wse changed` lists pending operations. `wse undo` checks the current contents before reverting. Use `--force` to discard later edits to a committed file.
- **Single-point `.env` secret redaction** on tool receipts and background notifications.

## Standalone install & configuration

```bash
npm install --save-exact cortico-world-self-evolution@4.1.0
```

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "root": "./workspace",
      "stateDir": "./wse-state",
      "defaultWaitSec": 10,
      "useScope": true
    }
  }
}
```

Full Step 1 + Step 2 bundle (including `cortico-world-peer-stream`, Cortico Core `runtime-patches/`, `evo`/`kit`/`dispatch` toolkit, and field experience notes): <https://github.com/rtmhjx/cortico-world-self-evolution>

## 3.5.5 更新要点

- **传输层伪造/损坏 URL 占位符拦截守卫**：新增 `src/io/wire-rewrite-guard.mjs` 并整合 `src/io/transport-guard.mjs` 去重检测，`workspace_run` 脚本与代码/配置类写入命中占位哨兵时 fail-fast（`WORKSPACE_INPUT_REWRITTEN`，`invalidUrlGuard` 默认 `true`）。
- **`workspace_job` `tail` 空输出提示**：作业仍在运行且日志为 `0B` 时追加提示，建议改用 `workspace_job(action="wait", id=...)` 等待完成。

## 排障

### World ID 冲突

`cortico-world-self-evolution` 和 `cortico-world-super-agent` 都声明了 `workspace`。同一实例可以通过扩展配置选择其中一个，避免 World ID 冲突。

### `workspace_run` 的等待与超时

`wait` 只决定前台等待多久。未配置 `defaultTimeoutSec` 时没有默认硬超时。调用的 `timeout` 按秒覆盖默认值，0 表示关闭。`outcome=pending` 表示作业仍在后台运行，退出状态可由 `workspace_job` 回查。

### Windows 副实例（peer-stream）

桌面客户端窗口版不适合双开；副实例请用 headless 方式启动（`deploy/windows-worker.ps1` + `schtasks`），回调端可用 `deploy/callback-receiver.mjs`。默认 `callbackUrl` 是 `http://127.0.0.1:<主实例端口>/v1/messages`，主实例 core web 只有 `/api/*`，没有这条路由——没起 receiver 就会一直 `CALLBACK_REQUEST_FAILED`。
