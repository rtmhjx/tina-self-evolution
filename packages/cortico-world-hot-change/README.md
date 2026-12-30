<!-- Owner: src/world.mjs -->
# World扩展自由热加载（cortico-world-hot-change v4.0.0）

## Step 4 · 4.0.0

`npm install --save-exact cortico-world-hot-change@4.0.0`

Use a local registry of trusted Worlds. This package provides world_hot_change for manual and on-demand loading. Keep your current rules file when upgrading.

**cortico-world-hot-change 4.0.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.6 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

**Hot World Change**：面向 Cortico World API 6 的 World 扩展自由热加载与空闲自动卸载桥。

核心特性：
- **可视化定三条规矩**：哪些 World 留在 System、哪些移入动态按需池、空闲多久自动卸载。
- **独立 per-World TTL**：支持全局默认空闲超时（默认 120 秒）与每个动态 World 独立的空闲超时（`ttlMs`）。
- **零重启热重读**：WebUI 保存或磁盘修改 `hot-change-rules.json` 后自动差量同步，无需重启 Cortico。
- **自动扫描已装 World**：自动发现宿主 `extensions/` 下已安装的 API 6 World 扩展、工具清单与提示词文件。
- **零改内核、零依赖、跨平台原生支持**：纯 API 6 扩展实现，零运行时第三方依赖，原生支持 Linux / macOS / Windows（Node.js ≥ 24）。

Cortico 顶层只需常驻一个 `world_hot_change` 工具；低频或重型外部 World 平时不占顶层工具表，模型需要时按需拉起独立子进程，用完主动卸载或按空闲时长自动回收，保护大模型 KV Cache 前缀命中。

## 安装

在 Cortico 实例的 `extensions/` 目录执行：

```bash
npm install --save-exact cortico-world-hot-change@4.0.0
```

## WebUI 可视化立规矩

启用本扩展后，在 Cortico WebUI 打开「World扩展自由热加载」（`Hot World Change`）页面即可配置三条核心规矩，保存后立即热生效：

1. **哪些 World 留在 System（受保护白名单）**：核心工作区、记忆与消息通道留在 `protectedIds` 中，热加载桥不会接管或卸载它们（`hot-change` 自身与同类热加载桥由宿主保护）。
2. **哪些 World 移入动态按需池**：自动扫描宿主 `extensions/` 下已安装的 World 扩展，展示工具数量与来源，一键切换为「留在 System / 动态按需池 / 未纳管」三态；也支持手动添加本地 `.mjs` / `.js` 模块入口。
3. **空闲多久自动卸载**：支持全局默认空闲时长（`defaultTtlMs`，默认 120 秒）以及**每个动态 World 独立的空闲时长（`ttlMs`）**。倒计时归零且无在途工具调用时，自动调用 `stop()` 并清理子进程树。

### 与 Cortico 主扩展列表的配合

为遵守纯 World 零侵入边界，本包不会私自改动宿主的 `deployment.json`。将某个已安装 World 移入「动态按需池」后，请到 Cortico 主扩展列表**关闭该 World 原本的常驻开关**，即可释放顶层 System 工具位，交由 `world_hot_change` 按需热挂载。

「实时挂载」页签可随时查看当前活跃子进程、剩余空闲秒数、引用计数与累计调用数，并支持一键测试挂载、卸载或立即清理过期实例。

## 规则持久化与零重启热重读

图形面板保存的规则默认原子写入实例 `dataDir/hot-change-rules.json`（未提供 `dataDir` 时回退至 `registryPath` 同目录或纯内存运行）。每次执行 `world_hot_change`（`catalog` / `mount` / `exec` / `status`）或操作面板时，都会检测规则文件与外部 `registryPath` 的磁盘时间戳，自动差量同步新增、更新或停用的条目。

## 配置文件与代码接入

除图形界面外，也可在实例配置 `worlds.hot-change` 中直接声明内联 `registry` 或 `registryPath`，并为单个条目设置独立 `ttlMs`：

```json
{
  "worlds": {
    "hot-change": {
      "enabled": true,
      "transport": "ipc",
      "defaultTtlMs": 120000,
      "registry": [
        {
          "id": "browser-and-network",
          "modulePath": "./worlds/browser-and-network/src/world.mjs",
          "toolNames": ["session_status"],
          "ttlMs": 300000
        }
      ]
    }
  }
}
```

`world_hot_change` 支持以下七种动作。

| 动作 | 示例参数 | 说明 |
|---|---|---|
| `catalog` | `{"action":"catalog"}` | 查看本地注册项。传入 `id` 可查单张经验卡，单独的卡片不占注册项。 |
| `market` | `{"action":"market","query":"reader"}` | 只读查询市场。结果可带风险标签。 |
| `mount` | `{"action":"mount","id":"browser-and-network","hold":true,"holdMaxMs":600000}` | 启动子进程并返回环境提示、子工具签名与经验卡（可选 `hold` 免空闲回收租约） |
| `call` | `{"action":"call","id":"browser-and-network","tool":"session_status","args":{}}` | 调用已挂载子工具并按规则续期空闲计时 |
| `exec` | `{"action":"exec","id":"browser-and-network","tool":"session_status"}` | 单次完成挂载、调用并在引用归零后自动卸载 |
| `unmount` | `{"action":"unmount","id":"browser-and-network"}` | 释放挂载引用，归零后停止并回收子进程 |
| `status` | `{"action":"status"}` | 查看活跃挂载列表、剩余时间与运行计数 |

## 回合制 / 长会话免空闲回收（Hold 与 busy 租约）

下棋、长轮询这类「等对方落子」的回合制场景，空等期间会被普通 TTL 当成空闲回收。可以显式给挂载加免回收租约：

- **显式 hold**：`mount` 传 `hold: true`（可选 `holdMaxMs`，默认 30 分钟，也可用 `worlds.hot-change.holdMaxMs` 配置全局上限）。hold 期间空闲 TTL 暂停；`holdMaxMs` 到点自动解除 hold 并回到普通 TTL 倒计时；`unmount(force: true)` 随时强拆。传 `hold: false` 可手动提前解除。
- **子 World 活跃租约（busy）**：进程内 World 在 `start(host)` 里调 `host.setBusy(true/false)`，或实现可选 `isBusy()` hook；IPC 子进程 Worker 侧同样调 `host.setBusy(...)`（内部经 `worker/busy` 通知回传）。busy 期间空闲 TTL 同样暂停，终局 `setBusy(false)` 后自动恢复普通 TTL 倒计时。
- **可观测**：`status` 的 `mounted[]` 带 `held`、`holdMaxMs`、`holdExpiresAt`、`holdRemainingMs`、`busy` 字段。

防泄漏：hold 有 `holdMaxMs` 硬上限（默认 30 分钟），到点必降级回普通 TTL；busy 由子 World 自己负责释放，`unmount(force: true)` 是最终兑底。没有这些接口的 World 行为完全不变。

## 本地最小试用

```js
import { createWorld } from 'cortico-world-hot-change'

const world = createWorld(null, {
  enabled: true,
  defaultTtlMs: 120_000,
  registry: [{
    id: 'workspace-edit',
    label: 'Edit demo',
    ttlMs: 60_000,
    create: () => ({
      id: 'workspace-edit',
      async start() {},
      async stop() {},
      tools: () => [{
        name: 'demo_read',
        description: 'Read example line',
        parameters: { type: 'object', properties: {} },
        handler: async () => 'Hello'
      }]
    })
  }]
})
await world.start()
try {
  const [hot] = world.tools()
  console.log(JSON.parse(await hot.handler({ action: 'catalog' })))
  console.log(JSON.parse(await hot.handler({ action: 'exec', id: 'workspace-edit', tool: 'demo_read' })))
} finally {
  await world.stop()
}
```

## 经验卡与前缀缓存

包内自带 [6 张经验卡](./experience-cards/index.json)，单卡预算 ≤ 350 tok，挂载回执总预算默认 2,400 字符；顶层常驻环境提示 `ENV_PROMPT.md`（变量 `{{hotChange.catalog}}`）严格控制在 ≤ 260 tok。动态挂载与卸载期间顶层 `tools[]` 与 `system[0]` 保持不变。

## 源码验证

在本包根目录运行：

```bash
npm run describe:check
npm test
npm pack --dry-run
```

[许可范围](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)

## 市场、挂载和动作回执

`world_hot_change({ action: "market", query: "..." })` 读取市场目录并在本机过滤。`kind` 默认为 world，all 包含其他类别。`limit` 范围是 1 至 100。默认展示 `stickyFlags`，`excludeUnsafe: true` 隐藏带风险标记的条目。市场搜索本身不安装、注册或执行包。

宿主可在 `worlds.hot-change.marketCatalogFile` 指定离线目录文件，相对路径以部署目录为基准。未设置时，只有 market 查询会获取远程目录，搜索词留在本机。`cfg.modelLanguage` 支持 zh（默认）和 en。

`mount` 增加一个引用，`call` 只调用已挂载项。`exec` 临时持有并释放一个引用，其他挂载仍有效时返回 `autoUnmounted: false`。`mount` 和 `call` 接受毫秒单位的 `ttlMs`。`hold: false` 明确解除空闲回收暂停。

`phase` 记录处理阶段，`outcome` 记录可确认的结果。`planned`、`queued`、`claimed`、`accepted` 和 `running` 的结果仍为 pending。设备状态只取自该工具本次回执。派发、观察、动作效果和内容验收各自独立。设备缺失终态时返回 unknown。子工具的失败会传至 API 6 的 `failed` 字段。旧接口的 `errorCode` 与 `nextAction` 保留。

桌宠的 `pet_cua_*` 可返回首行 JSON 加本地化正文。桥只读取符合桌宠协议的首行，正文中的日志和嵌套回执不会改变状态。图像等附件通过 API 6 的 `blobs` 独立转交，文本回执不含附件字节。预演遇到最小化窗口时可同时返回 `planned/pending` 和 `failed: true`，表示预演本身遇阻。

## 只读宿主存储代理（0.1.6）

进程内 World 通过 `read_only_proxy` 读取宿主实际提供的 `latestCursor`、`get`、`range`、`around` 和 `grep`，无写入接口。IPC 与 stdio 子进程的 `cursor_only` 只同步最新游标。子进程的历史查询方法返回兼容空值，无法据此判断宿主是否有历史记录。挂载回执的 `transport` 和 `storeAccess` 显示这两项信息。
