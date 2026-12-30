# 版本、来源与许可

Tina Self Evolution 的首次集成日期为 2026 年 12 月 24 日。维护者为 [rtmhjx](https://github.com/rtmhjx)。当前项目在 [GNU Affero General Public License 第 3 版](../LICENSE) 下发布。保留原作者的版权、附加许可及各组件的许可文件。修改记录可通过本项目 Git 历史查看。

## 许可范围

桌面整包保留 [AGPL-3.0-only](../LICENSE)。本页及 `tina/locks` 记录输入版本及其原许可。新组件的版本、授权起点和排除项见[许可范围](../LICENSING.md)和[组件清单](../licensing.json)。已发布的 MIT 版本保留原权利。

## 桌面和框架

| 组件 | 本次来源 | 本仓处理 |
| --- | --- | --- |
| [Coopanion](https://github.com/Pal-AI-Lab/Coopanion/tree/d24a554b89ce1a5509cc1782e1e059a7ceadc67a) | Pal-AI-Lab，v0.2.30，AGPL-3.0-or-later | 派生桌面端、设置、Coo Persona、提供商和桌宠。独立应用 ID、数据目录、源码入口，默认关闭统计和自动更新 |
| [Cortico](https://github.com/Pal-AI-Lab/Cortico/tree/7fc77528646fadf6638d1d64d8d0c901da30faf1) | Pal-AI-Lab，0.3.0-beta.0，[MIT](../vendor/cortico/LICENSE) | 在官方 dev/0.3.0 的固定提交上合入本地归档恢复修复，完整源码见 [vendor/cortico](../vendor/cortico) |
| [自我进化系列](https://github.com/rtmhjx/cortico-world-self-evolution) | rtmhjx，MIT，见[逐包版本与摘要](locks/series.json) | 五件套和 Swarm CLI 在本地工作区加载，保留各包自己的许可。Tina 扩展了记忆检索索引和令牌隔离、派单、回执及退出逻辑 |
| [Step 4/5](../packages/cortico-world-step45-advisory) | rtmhjx 本地候选，MIT | 0.1.0-tina.2 集成 W848 的回执分类和最低样本量，保留原工具名 |
| [Coo Provider](https://github.com/Pal-AI-Lab/Coopanion/tree/fdde74038cec0f08992e8eefea76af32373ee3d9/packages/cortico-provider-coo) | 官方 dev/0.3.0 | 同步 Responses 传输层接口，桌面仍从原派生版装配 |
| [Fast CUA](../packages/cortico-world-fast-cua) | 0.1.8，MIT | W1138 与 W1151，适配独立凭据和可移植路径 |
| [Step 5](../packages/cortico-world-step5-advisory) | W849 0.1.0-beta.2，MIT | 新增按需开启的离线回放 World |

上游桌宠的 [第三方声明](../packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md) 列出语音、识别模型、词典、原生组件与形象包的各自条款。大肥鱼和哈基米的贴图在上游 AGPL 范围之外。此仓沿用 Coo，在导入历史时排除了这两组贴图及其旧目录，保留 552 个来源提交，因路径过滤而重新生成了部分提交 ID。测试夹具只保留程序和描述数据。用于核对原始版本的提交 ID 与派生父提交分别见 [base.json](locks/base.json)。上游关于 Steamworks 的额外许可随[上游许可原文](licenses/Coopanion.txt)保留，本项目不发布 Steam 客户端。原版 [CLA](https://github.com/Pal-AI-Lab/Coopanion/blob/d24a554b89ce1a5509cc1782e1e059a7ceadc67a/CLA.md) 适用于向原项目贡献。

原始包的摘要描述输入版本。本分支移植 W1125、W1146、W1152、W1153 的编辑和运行提示，W1148 的笔记字段兼容，以及 W723、W1148 和 W853 的手机端改动。变更范围以 Git 差异为准。

## 更新 Cortico

[来源记录](locks/base.json) 中的 `framework.commit` 和 `upstreamTree` 标明官方基线。`localCommit` 与 `tree` 标明完整纳入的本地 Cortico 提交和目录树。可用 `git rev-parse HEAD:vendor/cortico` 核对后者。修复来自单独的 Cortico 分支，未上传上游。

下一次同步先在 Cortico 中核对 `tests/core/event-store.test.ts`、`tests/core/loop.test.ts` 和 `tests/link/link.test.ts`。重点复验长消息、追加写入中断、补投上限、按发送者查重和宿主确认挂载。若新版尚未提供等效行为，将本地归档恢复提交移植到新版后再整体更新目录和来源记录。执行手机包的真实 Core 测试，核对较早消息待处理时，新隐藏的消息仍只在本地归档。新记录使用 `finalArchive` 和单个或多个撤回游标，原记录不重写。回退到不识别这些字段的版本会失去这项保证。

## 移动端

- [CooDock World](https://github.com/rtmhjx/cortico-world-milkcoo-app/tree/101fcaa3458da08a5125dd66fea2a8b664b14d2f) 采用 rtmhjx 的 0.6.0-beta.1，[MIT](../packages/cortico-world-milkcoo-app/LICENSES/MIT.txt)。本项目补齐了配置默认值、FFAHub 域名及公开可运行的协议测试。保留 [auth-adapter](../packages/auth-adapter) 0.1.0-dev.1 和包内副本的来源校验。
- [Android Companion](../mobile/android) 0.6.0-beta.18（88）来自本机较新的客户端源码，独立应用 ID 为 `net.tina.selfevolution.coodock`。[iOS](../mobile/ios) 0.2.2 来自 CooDock 发布包内的源码归档。各客户端内的第三方组件遵循其原有许可。
- [CooLink FFA](../mobile/coolink-ffa) 是单独的 Android 工程，0.1.0-beta.8（10012）。沿用 10009 的应用标识，增加聊天行写入回执。使用 Cortico Link v1，保留 Pal AI Lab 署名，见[逐文件清单](../mobile/coolink-ffa/sources.json)和[第三方声明](../mobile/coolink-ffa/THIRD_PARTY_NOTICES.md)。
- 上游通用 APK、IPA 和 ZIP 由用户选择下载。[CooDock 锁文件](locks/coodock.json) 记录原版 npm 包 SRI 及五个文件各自的字节数、SHA-256。恢复脚本不会替换内容异常的已有文件。个性化安装包可能携带设备连接信息，请留在设备所有者控制的目录。

## 搜索与社区

选择依据是同一份[社区目录快照](locks/community.json)的 505 个 World 条目。在可用的网页搜索方案中，优先考虑免搜索密钥、多源、中文覆盖、API 6 兼容性、可复核源码与本地回归。用户所在地区的连通性和实时排名会影响搜索结果。

| 软件 | 版本 | 许可及处理 |
| --- | --- | --- |
| [Free Search](https://github.com/wocwang/cortico-world-free-search/tree/e76cd2a97d83b3edb464a62e8d8caee5b8d27030) | 0.2.1 | wocwang，[MIT](../packages/cortico-world-free-search/LICENSE)，默认七个来源 |
| [星邮](https://github.com/hth768/cortico-world-starpost/tree/ab26fad9e8b0eab5105cc93ff2cd73f1e2c050ac) | 0.36.3 | 本次采用 GitHub 源码树的 [AGPL-3.0-only](../packages/cortico-world-starpost/LICENSE) 及 [NOTICE](../packages/cortico-world-starpost/NOTICE)。npm 元数据的 MIT 字段只作为上游快照记录。Tina 增加已验签小程序清单、官网入口和面板测试 |
| [花语乡](https://www.npmjs.com/package/cortico-world-bloom-kpect/v/2.6.1) | 2.6.1 | kpect，[MIT](../packages/cortico-world-bloom-kpect/LICENSE)。上游在 npm 提供构建好的 JavaScript，未取得原始 TypeScript。与旧包 2.3.2 共用 `bloom`，只启用 2.6.1 |
| [形象工坊](https://github.com/rtmhjx/ffahub-avatar-workshop) | 0.3.0 | 发布包未标明可再分发的许可证。源码仓库仅含[原包摘要](locks/avatar-workshop.json)与按需安装脚本，保留其独立发布方式 |

[FFA Hub 公开信息快照](locks/ffa-public.json) 区分 OIDC 登录、星邮签名小程序目录以及其他客户端的发行版本。签名目录第 5 号的全部三项可在星邮面板离线核对并从[官方宿主](https://www.starpost.com.cn/app/social)安装。这里分发已签名的元数据和校验器，实际小程序由官方宿主按需获取。独立星邮安卓 1.19.0、iOS 0.2.4 及其他宿主适配器有自己的发布渠道。星邮仓库内的 Android 源码按对应提交保留，不能代替官网最新客户端。

带有 FFA 登录的服务各自授权。该签名目录的范围限于星邮小程序。没有证据表明 CooDock 可选的[海边信箱](locks/bottle-optional.json)或社区提到的每个 World 都获此认证。未公开的 FFAHub 服务端、第三方运营服务、用户账号和运行数据均不包含在内。

## 源码与再分发

[上游 CLA 归档](licenses/Coopanion-CLA.md)只记录原项目条款。当前项目的[贡献说明](../CONTRIBUTING.md)单独维护。

本项目源码入口为 [rtmhjx/tina-self-evolution](https://github.com/rtmhjx/tina-self-evolution)。再发布时保留适用的许可证、版权及变更说明，向用户提供该版本的对应源码。以网络服务运行修改后的 AGPL 程序时，请保留用户可见的对应源码入口。修改版本的源码链接需要随部署更新。具体条款见项目和各组件的许可原文，以及 [AGPL 第 13 条](https://opensource.org/license/agpl-3.0)。

运行时另用 Electron、Chromium、pnpm、Node.js、esbuild、React、Express、SQLite、Koffi、sherpa-onnx 等组件。版本由 [pnpm-lock.yaml](../pnpm-lock.yaml) 与各源包记录，分发目录内携带其相应说明。Windows 便携版另带 [Git for Windows](https://github.com/git-for-windows/git/releases/tag/v2.56.0.windows.1) 发布的 MinGit，详见该发行包内的许可。

## 本地改动

`locks/series.json` 记录引入时的版本与原始摘要。工作区包增加了有序的忽略规则和搜索回归测试。副事件流的命令行和心跳测试同步自 [3.5.3 源码](https://github.com/rtmhjx/cortico-world-self-evolution/tree/25a40edec8e2689e0d8eafa510217ee586c90b22/packages/cortico-world-peer-stream)。本分支的 Peer 与 CLI 在此基础上支持补充决定、取消、同单修订及可选跳数预算，旧派单保留原预算。内置的 `cortico-provider-coo` 单独保留 [Coopanion 许可原文](licenses/Coopanion.txt)，与同版本的 npm 文件一致。
