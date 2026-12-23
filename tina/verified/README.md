# FFA Hub 星邮小程序验签

这里跟踪 [FFA Hub 审批后分发的星邮小程序](https://ffahub.net/starpost-miniapps.md)。不用账号或第三方依赖。需要 Node.js 22 或更高版本。在该目录运行以下命令。

| 命令 | 用途 |
| --- | --- |
| `node verify.mjs` | 用附带的公钥离线验证快照，列出每个小程序的版本 |
| `node verify.mjs --check-online` | 通过 HTTPS 核对最新公钥、签名与全部当前面板，保留现有文件 |
| `node verify.mjs --refresh` | 全部通过后，用较新的目录原子更新本地快照 |
| `node verify.mjs --json` | 生成机器可读清单，也能与任一联网选项一起用 |
| `node --test verify.test.mjs` | 用离线样本测试签名、回退、文件大小、权限和错误处理 |

首份核验快照为正式通道第 5 号，包含 CooDock 1.1.0、剧本杀 1.0.1 和狼人杀 1.1.0。小程序和 Cortico World 各用自己的版本号。登录 FFA Hub 的其他应用也可能独立发布。该目录仅覆盖星邮公开上架的项目。

离线检查只验证签名元数据。联网检查会读取每项当前版本的 `panel.json`，比对标识、版本、字节数与 SHA-256，不保存面板正文、执行操作、安装小程序或发起登录。使用时从[星邮](https://8.148.13.225/)小程序列表选择并确认。工具也能通过 `import { verifyCatalog } from './verify.mjs'` 调用，在返回的 `services` 中读取面板链接和完整性信息。

## 来源与分发范围

- [正式目录](https://8.137.59.209/downloads/ffa/addons/starpost/v2/catalog.json)是文件 `starpost-stable.json` 的来源。该文件保留上游签名和原始载荷，修改或重新格式化载荷会使校验失败。
- [星邮发布公钥](https://www.starpost.com.cn/addon-catalog.spki)对应 `starpost.spki.base64`。校验器固定了公钥 DER 的 SHA-256 指纹。请以[星邮正式客户端的校验逻辑](https://8.148.13.225/service-catalog.js)和发行方可信公告交叉核对公钥变化。相同序号的不同载荷以及较旧目录会被拒绝。
- 两个数据文件保留上游权利，仅用于版本识别和验签。工具源码与测试采用 AGPL-3.0-only。这里不分发小程序内容、服务端源码或用户数据。管理项目权限和提交作品另见 [FFA Hub 开发者说明](https://ffahub.net/developer-api.md)。
