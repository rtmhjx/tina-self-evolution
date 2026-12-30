# 桌面签名更新（`app/update-feed.cjs`、`app/updater.cjs`、`tina/release-artifact.mjs`、`tina/ota-release.mjs`）

Windows x64、Windows Arm64 安装版和 Linux x64 AppImage 支持自托管更新。Steam 由平台更新，deb、macOS 和 Windows 便携版保留手动安装。软件包、仓库和下载站均不提供默认信任根。未指定本地授权文件，或使用者未开启更新时，不发起更新请求。[每日用量统计](../docs/TELEMETRY.md)另行授权。

## 安装者配置

从独立的可信渠道取得发布者的 Ed25519 公钥和指纹。核对公钥的 SPKI DER 编码的 SHA-256 摘要。不要从待验证的下载站获取信任根，签名私钥应留在受控的离线签名环境中。设置文件要放在应用安装目录之外，使用安装者管理的绝对路径，限制写权限。应用不接受符号链接形式的配置文件。

以下命令从已有的公钥文件创建策略。把 `PUBLIC_PEM` 指向已核对的 SPKI 公钥 PEM，按部署情况替换示例地址。已有策略不会被此命令覆盖。

```sh
export TINA_OTA_CONFIG="$HOME/.config/tina/updates.json"
mkdir -p "$(dirname "$TINA_OTA_CONFIG")"
node --input-type=module - "$PUBLIC_PEM" "$TINA_OTA_CONFIG" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
const [, , pem, file] = process.argv
const policy = { origin: 'https://updates.example', publicKey: readFileSync(pem, 'utf8') }
writeFileSync(file, JSON.stringify(policy), { flag: 'wx', mode: 0o600 })
JS
```

使启动应用的环境包含 `TINA_OTA_CONFIG`，然后重启桌面应用。Windows 用户可将该变量设为安装目录外的 Windows 绝对路径。接收地址必须为标准 HTTPS 源地址，不允许路径、认证信息、查询参数或片段。仅在回环测试中允许使用 `http://127.0.0.1:端口` 或 `http://[::1]:端口`。

在「习惯 → 通用」核对地址和公钥指纹后开启「自动更新」。地址和指纹共同决定授权范围。旧的 `companion.autoUpdate` 无效，新地址或新公钥需要重新开启。关闭会中止检查和下载、取消就绪提示并阻止退出时安装。更新程序启动后更换或删除本地信任文件会阻止旧授权继续安装，重启应用后读入新策略。

## 发布者生成清单

使用 `scripts/pack.ts` 产出的最终完整安装包。先完成平台签名，再量取文件。每个目标在源地址根目录使用一份清单和一个同目录文件。

| 平台与架构 | 清单 | 安装包模板 |
| --- | --- | --- |
| `win32 x64` | `tina-win32-x64.json` | `tina-self-evolution-Setup-<版本>.exe` |
| `win32 arm64` | `tina-win32-arm64.json` | `tina-self-evolution-Setup-<版本>-arm64.exe` |
| `linux x64` | `tina-linux-x64.json` | `tina-self-evolution-<版本>-linux-x64.AppImage` |

上表为 Tina Self Evolution 保留的清单名。Tina Learning 和 Tina Personal 分别将清单前缀 `tina-` 换成 `tina-learning-` 和 `tina-personal-`，安装包前缀与各自的 `package.json` 中 `name` 一致。签名工具从当前构建读取应用标识。用对应产品的源码和包准备清单，客户端拒绝其他产品的签名清单。

### 保留本次构建的核验记录

让 `scripts/pack.ts` 完成平台签名和打包。在支持 OTA 的渠道，打包脚本会检查解包目录内的产品清单、产品标记、渠道和版本。然后它会将最终文件名、长度和 SHA-512 与同次构建生成的 `latest.yml`、`latest-arm64.yml` 或 `latest-linux.yml` 比对。通过后在安装包旁生成 `<安装包文件名>.build.json`。每次打包都应保留该次记录，尤其在共用输出目录构建多个产品时。

发布者在受控位置保存完整包、对应产品和版本的源码以及构建记录。`prepare` 和 `seal` 都会核对产品、版本、平台、架构、文件名、字节数和摘要。如果文件改了名字、重新签了平台签名、换过内容，或记录缺失、混用，请用正确的源码和签名配置重新打包。不要对来源不明的文件补写记录。旧流程生成的包也需要重新构建。记录只用于发现本地交付中的错配，无法证明可被同时替换的文件和记录来自谁。更新客户端的信任仍来自独立核对的 Ed25519 公钥。发布站点不需要构建记录。

### 准备和封装更新

在仓库根目录运行以下命令，示例以 Linux 为目标，有效期为七天，最长可设 30 天。版本号必须与包内应用版本一致。工具接受三段数字版本，以及 `-beta.N`、`-rc.N`、`-tina.N` 后缀。

```sh
VERSION=$(node -p 'require("./package.json").version')
NAME=$(node -p 'require("./package.json").name')
FILE="dist/$NAME-$VERSION-linux-x64.AppImage"
test -f "$FILE.build.json" || exit 1
FEED=$(node -p 'require("./app/update-feed.cjs").manifestName("linux", "x64")')
EXPIRES=$(node -p 'new Date(Date.now() + 7 * 86400000).toISOString()')
node tina/ota-release.mjs prepare https://updates.example linux x64 "$VERSION" "$EXPIRES" "$FILE" > payload.json
```

在独立签名环境核对应用标识、源地址、平台、架构、版本、期限、文件名、长度和 SHA-512。对 `payload.json` **原始字节**签名，保留末尾换行。例如使用 [OpenSSL 的 Ed25519 签名](https://docs.openssl.org/3.0/man1/openssl-pkeyutl/)。

```sh
openssl pkeyutl -sign -rawin -inkey "$OFFLINE_SIGNING_KEY" -in payload.json -out payload.sig
```

将 64 字节的分离签名交给发布环境，用已核对的本地公钥和安装包复核。命令成功后再将完整安装包放到源地址根目录，最后原子替换清单。更新站只需要提供该安装包与封装后的 JSON。

```sh
node tina/ota-release.mjs seal "$TINA_OTA_CONFIG" payload.json payload.sig "$FILE" > "$FEED"
```

封装结果仅含 `payload` 字符串和 Base64 `signature`。提供静态文件时，清单不超过 16 KiB，安装包不超过 4 GiB。包下载需返回 `200`、准确的 `Content-Length`，不启用压缩或跳转。清单路径不附加本机版本或安装标识。网络服务方仍能看到访问地址、时间和目标平台。

## 核验和恢复

- 开启后立即检查，随后每六小时检查一次。[Node.js 签名验证](https://nodejs.org/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback)通过后，应用才接受清单中的字段。客户端只接受本应用、本机平台和架构、未过期且高于当前版本的发布。稳定版不自动进入预发布通道。
- [electron-updater](https://www.electron.build/docs/api/electron-updater.class.nsisupdater/) 使用自定义提供程序下载单个完整包。更新会话只放行签名中指定的 URL。内置的 GitHub 发布元数据不会令客户端自动查询 GitHub。标题栏链接和失败时的下载链接均由用户手动打开。
- 下载完成和退出安装前均核对本地信任文件、有效期、实际文件路径、长度和 SHA-512。失败时保留当前安装。安装启动后，Windows 由 `installer/update.nsh` 对程序文件做事务替换和失败恢复。
- Linux 在当前镜像所在目录准备新文件，复核后将原镜像保存为 Electron 用户数据目录的 `ota/previous.AppImage`，再原子替换原路径。保留原启动路径和登录项。若新版本启动后出现异常，退出应用后可手动用备份替换当前镜像。备份只含程序，更新前另行备份业务数据。没有启动后自动降级机制。
- 自动更新失败信息保存在用户数据目录的 `logs/updater.log`，只记录时间、阶段、版本或固定错误码。授权撤回不清理已下载的原生缓存，再次使用时仍需校验。

本地开发可运行 `pnpm run console:test --test-services` 检查两项开关的显示。该模式只配置回环测试地址，无安装器。执行 `pnpm exec vitest run --maxWorkers=1 tests/ota.test.js tests/updater.test.js` 可验证签名、下载、停用、回退和缓存篡改。测试在临时目录操作示例字节，不会执行安装包。
