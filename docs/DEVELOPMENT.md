# 桌面开发（`scripts/stage.ts`、`scripts/core-modules.ts`、`scripts/pack.ts`、`core/companion.ts`、`app/main.cjs`、`app/updater.cjs`、`installer/setup.nsi`）

Tina 沿用 Coopanion 桌面架构，Cortico Core 管理事件、模型连接和 World。Coo Bot 管理当前部署的个人文件、SelfMem 笔记、试验记录和提示。桌宠、设备控制及其他业务接入各自的 World。数据路径和不同产品的入口见[运行手册](../tina/RUNBOOK.md)。

## 从源码构建

在本产品分支或对应的完整源码目录运行。使用 Git、Node.js 24 和 pnpm 11.28.6。`vendor/cortico` 已包含在源码里，来源由 [base.json](../tina/locks/base.json) 固定。

```bash
pnpm install --frozen-lockfile
pnpm run setup:electron
pnpm run doctor
pnpm run dev
```

日常测试在空数据目录运行。`pnpm run verify` 会检查依赖和版本、构建、类型、单元测试、组件契约和本机启动。更改工具声明后先生成对应组件的 `describe.json`，再运行 `node scripts/sync-tool-contracts.mjs`。`pnpm run test:series` 检查离线复盘的参数定义是否一致。

| 命令 | 作用 |
|---|---|
| `pnpm run dev` | 生成 `build/cortico` 与 `build/console` 并启动应用 |
| `pnpm run start` | 直接启动应用(不重新生成) |
| `pnpm run build:cortico` | 只生成 `build/cortico` 与设置窗口 `build/console`(改了 `console/` 后重跑，再重新打开设置窗口) |
| `pnpm run test` | 主仓库单元测试 |
| `pnpm run test:worlds` | 桌宠 World(含电脑操作)的单元测试（使用本仓库锁定的 Cortico） |
| `pnpm run typecheck:worlds` | 桌宠 World(含电脑操作)的类型检查 |
| `pnpm run typecheck` | 检查 Core 与 Electron 部分的类型 |
| `pnpm run typecheck:web` | 检查设置窗口(`console/`)的类型 |
| `pnpm run build:installer` | 按当前平台生成安装包，文件名前缀来自 `package.json` 的产品名 |
| `pnpm run build:appimage` | 在 Linux 上生成 x64 AppImage |
| `pnpm run build:windows-installer` | 使用 NSIS 构建 Windows 安装版。跨平台构建还要有 Wine 和对应工具链 |
| `pnpm run build:windows-portable` | 生成自带数据目录的 Windows x64 ZIP |
| `node scripts/smoke.mjs --app-dir <应用目录>` | 在同架构主机上核验实际组装目录，如 AppImage 解包后的 `squashfs-root/resources/app` |
| `pnpm run build:icons` | 用桌宠的造型重画应用图标和默认头像 |

想用一份干净的数据测试(比如看首次启动、引导、没填 Key 时的提醒),把 `CORTICO_COMPANION_DATA` 指向一个空目录再启动:

```powershell
$env:CORTICO_COMPANION_DATA = "$env:TEMP\coo-test"; pnpm run start
```

引导跑过(走完或点了 ×)之后,部署目录里会写一个 `guide.json`(`<数据目录>/home/companion/guide.json`),删掉它、并且没有 Key 时,下次启动引导会重新出现。已经有 Key 的旧安装升级上来直接算看过。引导本身在 `core/guide.ts`,一步一步经桌宠 World 的 `dialog` 画在 Coo 的气泡里。

## 目录结构

| 目录 | 内容 |
|---|---|
| `vendor/cortico` | 随仓库锁定的 Cortico 源码。更新基线时一并核对来源和 API 兼容性 |
| `packages/cortico-world-desktop-pet` | 桌宠 World,电脑操作在其中的 `src/cua/`;源码由本仓库直接管理 |
| `packages/cortico-provider-coo` | Coo Pet Provider:DeepSeek、千问、Kimi 等几家模型服务的 provider,DeepSeek 排第一 |
| `packages/cortico-bot-coo` | Coo 的 bot 包:Persona(Cormini 的子类)、默认配置、随包带的六份自述和头像,说明见它的 README |
| `core/` | Core 子进程的入口:装配 bot 包、World、provider;首次运行的种子文件;没填 Key 时让桌宠提醒;借给桌宠 World 的 `app`(版本、更新说明目录、状态文件和闹钟文件的位置),桌宠 World 靠它在更新后把更新说明和开发者的信、在引导结束后把引导里的对话、在对方改设置后把改了什么告诉 Coo,并提供 Coo 给自己设唤醒器的工具(包里的 `src/notice.ts`、`src/alarms.ts`;高级模式桌宠页的「闹钟」页签列出闹钟、可删除，删除时告诉 Coo);按地址授权的每日用量统计(`telemetry.ts`,字段见 [TELEMETRY.md](TELEMETRY.md)) |
| `console/` | 设置窗口：桌面产品的前端，只经 Core 的 WebUI HTTP API 读写状态。`base/` 是请求、语言、流、路由、主题、UI 原语与面板宿主;`rail/` 是左栏;「开始」「习惯」(电脑操作是其中一节)「装扮」「语音输入」「用量与成本」「对话」各页在 `features/`,「系统提示词」(完整的系统提示词与「清空对话并重开」)两种模式共用 `advanced/` 里的那一页;普通/高级两种模式见 `features/mode.ts`;高级模式的页面(模型供应商、扩展、控制台、Core、World 总览)与按 manifest 挂 World、Persona、Memory 页的页面宿主是从 Cortico WebUI 复制来的，在 `advanced/`,归 Coopanion 维护;标题栏的版本与更新提示在 `features/release.ts`(版本号与渠道由 `scripts/stage.ts` 构建时写入) |
| `app/` | Electron 主进程:托盘(Mac 上是菜单栏图标)、设置窗口(启动时不打开，用自己的 session;在 Core WebUI 的源下以 `/coopanion/` 应答 `build/console` 的文件;只把来自 Core 自己的源的请求转给 Core,桌宠服务器只接来自 Core 或它自己的源的请求和无 referrer 的帧文件读取(`/figure-frame`、`/web/`、`/packs/`,以 Origin `null` 转发),其余一律 403;发往本机以外的请求只放行扩展市场的图片(官方索引里的包图标与截图、GitHub 头像),子 frame 只能留在本机;离开 Core WebUI 的链接交给系统浏览器;信任模型见 `main.cjs` 的注释)、Core 子进程托管、桌宠窗口模式、按发布者授权的[签名更新](../tina/OTA.md)、Steam 版读创意工坊(`steam.cjs`);`app/shims/` 是扩展安装用的 corepack 与 node 替身 |
| `scripts/stage.ts` | 从 `vendor/cortico` 生成应用使用的 `build/cortico`(去掉内建的平台 World 与 llamacpp,`src/web/client` 原样),构建 Cortico WebUI、桌宠面板与设置窗口 `build/console`,打出内置扩展包的包文件 `build/builtin-packages` |
| `scripts/pack.ts` | 组装扁平目录。同平台同架构先在临时部署试启组装好的 Core，再交给 electron-builder 并核验原生依赖。交叉构建仍需要目标平台的实机验收 |
| `scripts/core-modules.ts` | 为 `core/modules.mjs` 汇集 JavaScript 和编译后的 TypeScript。JSON 数据保留文件形式，由 Node 按导入类型读取 |
| `scripts/make-icons.cjs` | 用 Electron 把 Coo 的造型(`web/coo/coo.js`)画成 `app/icons` 与 `packages/cortico-bot-coo/seed/avatar.png` |
| `installer/setup.nsi` | Windows 完整安装与静默更新共用 `installer/update.nsh`。程序文件暂存在安装盘，按打包时生成的 SHA-256 清单校验。再次运行安装包时恢复未提交的文件替换，或补完已提交的安装登记。卸载按程序文件清单清理并保留 `data`。 |
| `installer/install.ps1` | 按产品、版本、平台及来自独立可信渠道的 SHA-512 校验本地安装包。使用 `-VerifyOnly` 只检查文件 |
| `telemetry-server/` | [自托管的每日用量接收端](../telemetry-server/README.md)，使用 Node 内置 SQLite，默认只监听回环地址。与客户端共用 `core/usage-protocol.ts`。 |
| `promo/` | 宣传片与仓库 banner,网页渲染,说明见 [promo/README.md](../promo/README.md) |

## 应用界面与 World 的边界

桌面产品通过 Core 的 WebUI 契约接入功能，界面与 World 按以下方式分工。

- 桌面应用负责托盘、设置、聊天和产品主页。普通模式只通过公开的 WebUI 路由和面板方法访问 Core。
- World 负责自身设备、数据和授权。入口可通过已注册的面板交给桌面呈现，组件之间不依赖对方的页面结构。
- 扩展需要独立界面时，可以提供标准面板或自己托管应用。
  - **经过 Bot。** World 给 Bot 提供读写内容的工具，把使用者需要知道的事投递成事件,Coo 再用桌宠的气泡、选项和对话页告诉使用者。怎么呈现由桌宠 World 决定;呈现能力不够时扩充桌宠 World,不对扩展开放。适合偶尔看一眼的内容。
  - **托管自己的环境。** 使用者要直接、频繁操作的界面，做成扩展自己的小应用：由 World 启动时拉起、停止时关闭,World 在应用和 Bot 之间转递事件和工具。这类扩展需要和使用者在同一台电脑上，发布时用 `os` 字段和 `local` 等标签写明。不要借用 Coopanion 的运行时(`CORTICO_NODE_EXE` 指向的 Electron)开窗口：它只供扩展安装使用，随时可能改。
    要在后台渲染(给形象包画封面、量包围盒)也一样：扩展自带渲染环境，Coopanion 不提供渲染接口;环境不在时把这一步当可选，跳过并提示。

## 内置扩展包（`core/builtin-list.ts`、`core/builtin-packages.ts`、`scripts/builtin-payload.ts`）

`core/builtin-list.ts` 区分两类包。`BUILTIN_PACKAGES` 通过下述流程装入扩展目录，当前包含 `cortico-provider-coo`。`TINA_WORLDS` 则随桌面包直接分发，由 `core/tina-bundle.ts` 校验、装配。出现在清单中的 World 可以尚未启用。

- **构建**:`scripts/stage.ts` 把名单上的包(`pnpm pack`)和它们依赖的每个包打成 npm 包文件，连同 `index.json` 写进 `build/builtin-packages`,`scripts/pack.ts` 把这个目录带进应用。
- **启动**:Core 在加载扩展之前检查扩展目录。`extensions/package.json` 里这个包写的是应用所带的版本号，并且装着的文件和应用带的一致，就不做别的;检查只读这个包自己的文件。不一致(首次启动、应用升级后带了别的版本、包被删掉或换掉)就用应用自带的 pnpm 安装:
  - 扩展目录里没有装别的扩展时,Core 在 127.0.0.1 上临时起一个只含这些包文件的 npm 源，让 pnpm 从它安装，不访问别的主机。
  - 装了别的扩展时,pnpm 从扩展目录配置的 npm 源安装同一个版本。pnpm 每次 `add` 都重新解析已列出的每个依赖，元数据按源缓存，临时源答不出别的扩展。
- **加载**:装好的包由 Cortico 的扩展加载器加载。安装失败、装到的文件和应用带的不一致，或者装好的包没加载上时,Core 注册应用 `node_modules` 里的那一份，Cortico 把它列成 `builtin:provider:coo`,设置窗口仍按包名显示。安装失败的下次启动再试;装到的文件不一致的，到应用带的包或装着的文件变了才再试(记在扩展目录的 `builtin-packages.json`)。
- **设置窗口**:名单上的包显示为已安装的内置扩展，没有删除、更新和安装其他版本的入口，检查更新的结果里也不列它。

pnpm 11 在使用者之后每次安装扩展时，都会向 npm 源重新解析 `extensions/package.json` 里的每个依赖，内置扩展包也在内。所以应用带的版本必须已经发布到 npm,并且内容相同:没发布时，使用者安装任何扩展都会失败(`ERR_PNPM_NO_MATCHING_VERSION`);内容不同时,pnpm 会换成 npm 上的那一份，下次启动 Core 发现文件不一致，改用应用里的那一份。

## 动画与动态效果（`packages/cortico-world-desktop-pet/web/motion-level.js`、`console/base/motion.ts`）

设置窗口和桌宠页的界面动画分高、中、低三档，用户在「习惯 → 显示 → 动态效果」里选，存在桌宠 World 的 `window.motion`(默认 `system`,跟随系统的减少动态效果)。档位写在页面根元素的 `data-motion` 上，样式表按它写规则，脚本问 `motionLevel(win)`;不要再直接读 `prefers-reduced-motion`。

| 档 | 留下 | 去掉 |
|---|---|---|
| 高 | 全部 | — |
| 中 | 颜色、透明度、展开收起、面板出现、拖动让位 | 回弹和过冲、装饰性的小动作；列表换位改为淡入淡出 |
| 低 | 颜色和透明度；表示「正在进行」的指示(转圈、进度条、思考点、等待图标、长按圆环) | 其余全部，连同过渡和动画的延迟 |

新加或修改动画时：

- **时长**用 `--motion-fast`(150ms,颜色、透明度、悬停)、`--motion-base`(200ms,展开、出现)、`--motion-slow`(280ms,滑块、大的布局变化);两套变量分别定义在 `console/styles.css` 和 `pet.css` 的根元素上。脚本要等一段动画放完时，把这段时长写成样式表变量，脚本用 `cssMs(el, '--名字', 后备值)` 读(`motion-frames.js`),不要在两边各写一遍数字。
- **缓动**用变量：设置窗口 `--motion-out`(平稳减速)、`--motion-slide`(滑块、下划线)、`--motion-enter`、`--motion-pop`(回弹);桌宠 `--motion-pop`、`--motion-pop-soft`、`--motion-return`。会过冲的曲线一律用 `--motion-pop`/`--motion-pop-soft`:中档在根元素上把它们换成平稳曲线，不用逐条写覆盖。脚本动画要和 CSS 一样缓动时用 `cssEasing(win, '--motion-pop', 后备值)` 读。
- **关键帧**先找现成的：`spin`、`rise-in`(`--rise` 定起点位移，桌宠还有 `--rise-scale`)、`bump`(`--bump` 定倍数)、`rail-icon-in`。只差参数的动作用这些参数，不另起一个名字。
- **中档要去掉的**(装饰性的循环、悬停小动作、弹跳)加进 `styles.css`/`pet.css` 末尾的 `:where(:root:not([data-motion="high"]))` 规则里。
- **低档**由全局规则把时长和延迟清零；要在低档继续动的指示，加进同一处的 `:where(:root[data-motion="low"])` 例外，写明 `animation-duration`、`animation-iteration-count`,有依次延迟的连延迟一起写，都带 `!important`。
- **脚本动画**用现成的函数，档位由它们处理：
  - 展开收起：`fold()`(设置窗口)、`growFrom()`(桌宠);
  - 位置变化：`slideFrom()`(中档可选继续滑、直接到位或淡入)、`measureReflow()`;
  - 出现与离开：`showHide()`(`packages/cortico-world-desktop-pet/web/show-hide.js`);
  - 拖动排序：`dragItems()`(`packages/cortico-world-desktop-pet/web/drag.js`,设置窗口经 `console/base/drag.ts`);
  - 逐帧补间：`tween()`、`progress()`、`approachShare()`、`typeOut()`(`motion-frames.js`),按经过的时间算，不按帧数。

  其余直接写的 `Element.animate`、平滑滚动和逐帧代码，先问 `motionLevel(win)`:低档跳过，中档去掉过冲。
- `shared/ui/` 也给 Core 自带的页面用，那些页面没有 `data-motion`:那里的规则同时写按档位的和按系统的两份(见 `shared/ui/modal.css`)。

不归档位管的：Coo 的身体和形象包(在沙盒 frame 里，由 `roam` 管)、气泡逐字出现的快慢(`window.bubbleSpeed`)、帧率。高级模式里扩展的面板以 ESM 模块加载进设置窗口同一个页面：低档的全局规则也作用于它们，中档要去掉什么由面板自己按根元素的 `data-motion` 决定。

验证：用 `pnpm run console:test` 打开真实的设置窗口，在「习惯」页切换三档(或 `POST /api/config` 写 `worlds.desktop-pet.window.motion`),设置窗口和桌宠页、装扮页各看一遍。

## 发布

1. 在对应产品分支更新 `package.json` 版本，确认 `app/product.cjs` 中的应用标识和数据目录归属。
2. 随包提供 `docs/releases/v<版本>.md` 和 `docs/releases/v<版本>.en.md`。Coo 按模型语言读取更新说明。
3. 在干净的工作区用 `pnpm run verify` 和对应平台构建命令核对产物。对预装的注册表依赖运行 `pnpm run check:builtin-packages`。自带的本地 World 随桌面分发。
4. 在临时目录检查首次启动、升级和回滚。输出文件按产品归档，保留 `.build.json` 供签名工具核对。发布和签名由发行方使用独立配置完成。

Windows 安装版和 Linux x64 AppImage 支持[自托管签名更新](../tina/OTA.md)。安装者先在应用外配置 `TINA_OTA_CONFIG`，使用者核对地址和公钥后再启用。Core 取得部署锁后通过 `companion:auto-update` 交给主进程。关闭时中止请求并阻止退出时安装。AppImage 就地替换并保留上一镜像，登录项继续使用原路径。

## 提交改动

- 提 PR 前先跑 `pnpm run test`、`pnpm run test:worlds`、`pnpm run typecheck`、`pnpm run typecheck:web` 和 `pnpm run typecheck:worlds`。
- 改到用户能看到的行为时，同步更新 [README](../README.md) 和 [中文说明](../README_zh.md)。
- 写法、测试与提交格式的规则见 [AGENTS.md](../AGENTS.md)。
- 第一次提 PR 要签贡献者许可协议,见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## World 源码来源

桌宠和电脑操作从上游的两个独立包演进而来。各组件来源和许可范围见[授权清单](../LICENSING.md)。上游合并时记录的快照分别为桌宠
[`7ce70c271add681cbcb19cfebb07c40ac03215e3`](https://github.com/Pal-AI-Lab/cortico-world-desktop-pet/commit/7ce70c271add681cbcb19cfebb07c40ac03215e3)
和 CUA [`ce44ed7fed92ec06b60df2609808110a73824fe5`](https://github.com/Pal-AI-Lab/cortico-world-cua/commit/ce44ed7fed92ec06b60df2609808110a73824fe5)。
桌宠本地控制位于 `packages/cortico-world-desktop-pet/src/cua/`。独立的 `cortico-world-fast-cua` 可以指向其他配置的目标。两者分别记录授权和回执。
依赖由仓库根目录管理。更新 Cortico 的步骤见 [UPSTREAM.md](../tina/UPSTREAM.md)。

## 代理、主题与字标

启动环境里有 HTTP_PROXY/HTTPS_PROXY 等变量时，Core 用内置 Electron 的 Node 环境代理支持按这些变量走，不再查系统。没有时，主进程给 Core 设 `COOPANION_SYSTEM_PROXY=1`,Core(`core/system-proxy.ts`)按请求的目标主机经 IPC 问主进程，主进程用 `session.resolveProxy` 回答(PAC 照样生效),每个主机的答案缓存 10 秒;fetch 走按主机选代理的全局 dispatcher,node:http/https 的全局 agent 和子进程继承的代理变量跟随 npm registry 的答案，每 10 秒刷新。HTTP/HTTPS 代理照用,DIRECT、SOCKS 或查询失败时直连;某个主机的答案变了，`core.log` 记一行。NO_PROXY 与 no_proxy 合并后补齐 localhost、127.0.0.1 和 IPv6 回环地址，避免本机控制台和桌宠通信被代理。变量必须存在于应用启动环境中；Finder 启动不自动读取 shell 配置。

装扮页通过 URL 初始值和父窗口消息跟随控制台主题，消息校验精确来源与父窗口；桌宠配色独立保存。控制台打开装扮页时带 `fit=1`，装扮页把自身高度以 `companion:height` 发回控制台，控制台只收这个 iframe 自己的窗口和来源发来的消息，把框设成同高。

执行 `node promo/banner.mjs companion assets` 同步生成 README 明暗 banner 与 `console/branding.ts`。复用现有字母几何，Coopanion 仅开头两个 o 着品牌绿色。生成后重新构建控制台。
