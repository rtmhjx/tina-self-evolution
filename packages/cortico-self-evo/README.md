# cortico-self-evo

**cortico-self-evo 3.5.3-tina.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.2 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。 下文若使用已发布的旧版本号，安装的是对应历史版。

**Cortico Step 3/4/5 程序性肌肉核、离线消融裁判、进化账本与社区一键诊断器（Procedural Muscle Core, Ablation Auditor, Evolution Ledger & One-Shot Audit）** — 零第三方运行时依赖、跨平台（Linux / macOS / Windows，Node.js ≥ 24 + 内置 `node:sqlite`）的微反射卡存储、亚 2ms 精准门控三通道路由器（支持冷却窗口与会话硬预算）、Shell Gravity 识别器、契约门禁校验器、反事实影子回放、Step 4 离线提案器、Step 5 进化账本自动裁决/快照回滚、卡片边际效用消融裁判、跨模型换脑矩阵与默认脱敏全景诊断报告器（`self-evo audit`）。

**Zero-dependency procedural memory, precision reflex runtime, offline Step 4 proposer, Step 5 evolution ledger, and one-shot privacy-redacted audit reporter for Cortico.** Built on Node.js ≥ 24 ESM and built-in `node:sqlite` (WAL mode), supporting Linux, macOS, and Windows (verified across `ubuntu-latest`, `macos-latest`, and `windows-latest` on Node 24).

---

## Step 1–5 演进架构 / Architecture Positioning

| 层级 / Layer | 职责 / Role | 代表组件 / Components |
|---|---|---|
| **Step 1 执行底座** | 工作区读写执行与副事件流回环 | `cortico-world-self-evolution@3.5.5` + `cortico-world-peer-stream@3.5.3` |
| **Step 2 热加载桥** | 单入口（`world_hot_change`）按需挂载经验卡与工具 | `cortico-world-hot-change@0.1.6` |
| **Step 3 陈述性记忆** | 长期事实、偏好与对话备忘检索 | Declarative memory worlds (e.g., external memory plugins) |
| **Step 3/4 程序性反射与提案** | 精准信号门控、冷却预算、Shell Gravity 轻推、反事实回放与离线提案 | `ReflexStore` / `ReflexRouter` / `proposeImprovements` |
| **Step 5 自进化闭环** | **预注册进化账本与自动裁决/真实回滚、卡片边际消融削薄、跨模型换脑矩阵** | **`EvoLedger` (`./ledger`) / `runAblationAudit` (`./ablation`) / `runModelSwapMatrix` (`./matrix`)** |

核心设计约束 / Design Principles:
- **KV-Cache 前缀不变性（Prefix Invariance）**: `system[0]` 与历史消息永不修改；反射提示仅作为瞬态 `requestTail` 附着在请求尾部克隆副本上。
- **高精度门控与冷却硬预算（Precision Gate, Cooldown & Hard Budget）**:
  - `signalGate` 精准门控与 `cooldownRounds` 冷却抑制重复轰炸；报错 L1 自愈通道可绕过冷却实现即时救援。
  - `maxTokensPerSession` 与 `maxCardsPerRound` 执行会话/轮次硬预算控制。
- **Shell Gravity 与工具面重叠识别**: 跨平台检测通过 `workspace_run` 连续执行 POSIX 或 PowerShell 纯读搜命令的行为，当 `workspace_read`/`workspace_search` 可用且连续 ≥2 次时由 `workspace-shell-gravity-nudge` 温和轻推。
- **强模型清晰态零注入与跨模型换脑存活（Strong-Clear 0-Injection & Brain-Swap Survival）**: 强模型清晰态严格 0 注入；仅在报错或高上下文脑雾时激活 L1 自愈；弱/中模型按需获取精准护航。
- **进化账本与不可自改红线（Pre-Registered Ledger, Rollback & Redline Guard）**: 所有候选改版必须预注册假设、快照哈希与回滚阈值，经反事实 `compare` 实测达标方可 `accepted`；任一指标回归或触发阈值立即自动恢复基线快照并标记 `rolled_back`；带 `pinned` / `noAblate` 标记的安全红线永久拒绝自动消融或篡改。

---

## 安装与要求 / Installation & Requirements

- **Node.js**: `>= 24.0.0` (uses built-in `node:sqlite` and native ESM)
- **OS**: Linux / macOS / Windows
- **Dependencies**: `{}` (zero third-party runtime dependencies)

```bash
npm install cortico-self-evo
```

---

## CLI 用法 / CLI Usage

全局或本地运行 `self-evo`（或 `node bin/self-evo.mjs`）：

### 1. 一键隐私脱敏全景诊断 / One-Shot Redacted Audit (`audit`)

一条命令聚合运行 `replay` + `propose` + `ablate` + `matrix`，自动汇总 `toolSurfaceOverlap`、`shellGravity`、`topFailingTools` 与 `tokenOverhead`，并自动剥离输入文件目录与敏感参数/运行 ID，输出可直接分享给维护者或社区讨论的 Markdown/JSON 全景报告：

```bash
self-evo audit --input ./cortico-diagnostics-example.json --out ./audit-report.md
self-evo audit --input ./cortico-diagnostics-example.json --hours 24 --catalog ./catalog/default-reflexes.json --json
self-evo audit --input ./toolcalls.jsonl --out ./audit-report.md --json
```

### 2. 契约静态门禁 / Contract Schema Lint (`lint`)

```bash
self-evo lint
self-evo lint --catalog ./my-reflexes.json --diagnostics ./cortico-diagnostics.json --json
self-evo lint --extra-catalog ./custom-world-reflexes.json
```

### 3. 影子回放 / Shadow Replay (`replay`)

```bash
self-evo replay --input ./cortico-diagnostics-example.json
self-evo replay --input ./runs/ --hours 24 --json
self-evo replay --input ./toolcalls.jsonl --extra-catalog ./custom-reflexes.json --db ./self-evo.sqlite
```

### 4. Step 4 离线自发起提案与反事实对比 (`propose` / `compare`)

```bash
self-evo propose --input ./cortico-diagnostics-example.json --json --out ./proposals.json
self-evo compare \
  --input ./cortico-diagnostics-example.json \
  --baseline-catalog ./baseline-reflexes.json \
  --candidate-catalog ./catalog/default-reflexes.json
```

### 5. Step 5 卡片边际效用消融裁判 (`ablate`)

离线运行卡片级 Leave-One-Out 与厚度降档（`L3 -> L2 -> L1 -> off`）消融分析，计算 `salvagePer1kTok` 与净字符/Token 削薄报告：

```bash
self-evo ablate --input ./cortico-diagnostics-example.json
self-evo ablate --input ./cortico-diagnostics-example.json --catalog ./catalog/default-reflexes.json --json
```

### 6. Step 5 跨模型换脑存活矩阵 (`matrix`)

在同一轨迹上独立重放 `weak/deepseek-flash`、`mid/gpt-4.1-mini`、`strong/claude-sonnet-4` 等多档模型画像并给出 `swapSurvivalPass` 裁决：

```bash
self-evo matrix --input ./cortico-diagnostics-example.json
self-evo matrix --input ./cortico-diagnostics-example.json --profiles weak/deepseek-flash,mid/gpt-4.1-mini,strong/claude-sonnet-4 --json
```

### 7. Step 5 进化账本自动裁决与回滚 (`trial` / `ledger`)

从 `propose` 自动选取可执行提案（或指定 `--proposal-id` / `--candidate-catalog`），完成「预注册 -> 候选生成 -> `compare` 裁决 -> `accepted` 或自动回滚 `rolled_back`」全闭环并写入 SQLite 账本：

```bash
self-evo trial --input ./cortico-diagnostics-example.json --auto-first --db ./self-evo.sqlite --json
self-evo trial --input ./cortico-diagnostics-example.json --proposal-id prop-noise-workspace-shell-gravity-nudge --candidate-catalog ./candidate.json --db ./self-evo.sqlite --json
self-evo ledger --db ./self-evo.sqlite
self-evo ledger --db ./self-evo.sqlite --status rolled_back --json
```

### 8. 可观测性与性能基准 (`observe` / `bench`)

```bash
self-evo observe --demo
self-evo observe --input ./cortico-diagnostics-example.json
self-evo bench --rounds 2000 --warmup 400 --json
```

---

## 编程接口 / Programmatic API

```js
import {
  EvoLedger,
  ReflexStore,
  ReflexRouter,
  buildCandidateFromProposal,
  proposeImprovements,
  compareCatalogs,
  runAblationAudit,
  runModelSwapMatrix,
  runAuditReport,
  formatAuditMarkdown,
} from 'cortico-self-evo';
import { EvoLedger as Ledger, registerTrial, evaluateTrial } from 'cortico-self-evo/ledger';
import { runAblationAudit as ablate } from 'cortico-self-evo/ablation';
import { runModelSwapMatrix as swapMatrix } from 'cortico-self-evo/matrix';
import { runAuditReport as auditReport, formatAuditMarkdown as formatAudit } from 'cortico-self-evo/audit';
import { createSelfEvoHook } from 'cortico-self-evo/hook';
```

### Step 5 账本闭环示例 / Evolution Ledger Example

```js
const ledger = new EvoLedger('./self-evo.sqlite');
const trial = ledger.registerTrial({
  proposal,
  baselineCatalogPath: './catalog/default-reflexes.json',
  candidateCatalog,
  prediction: proposal.prediction,
  rollbackThresholds: proposal.prediction.rollbackThreshold,
});
const result = ledger.evaluateTrial({ trialId: trial.trialId, inputPath: './diagnostics.json' });
// result.status === 'accepted' | 'rolled_back'
const snapshot = ledger.exportLedgerJson();
ledger.close();
```

### 影子模式与 Fail-Open 接入 / Shadow Mode & Fail-Open Integration

```js
const hook = createSelfEvoHook({
  mode: 'shadow', // 'off' | 'shadow' | 'active'
  dbPath: './data/self-evo.sqlite',
  telemetryPath: './data/self-evo-shadow.jsonl',
  maxCardsPerRound: 2,
  maxTokensPerSession: 2400,
});
```

---

## 性能与隐私声明 / Performance & Privacy

- **Performance**: Deterministic synchronous routing (`ReflexRouter.route`) achieves `p95 < 2.0ms` with zero network I/O on the hot path.
- **Privacy & Security**: `cortico-self-evo` makes **zero outbound network requests**, contains **no built-in telemetry upload**, and ships **no private host paths, user identifiers, or credentials**. `self-evo audit` strips all directory paths, run slugs, raw tool arguments, and file receipts by default so reports can be safely shared in community discussions. All SQLite WAL stores, evolution ledgers, ablation reports, and replay logs stay strictly local on the host.
- **Cross-Platform CI**: Verified via `.github/workflows/ci.yml` across `ubuntu-latest`, `macos-latest`, and `windows-latest` on Node.js 24 (`npm test`, `npm run lint`, `npm run bench`, `npm pack --dry-run`).

## 3.5.2 变更摘要

- 工具失败识别支持结构化字段与行首标准方括号回执，并严格守住行首边界。
- 新增跨工作区误写空转结构化信号与纠偏提示。
- 审计统计分层展示工具层失败与业务断言失败；详见 [CHANGELOG.md](./CHANGELOG.md)。
