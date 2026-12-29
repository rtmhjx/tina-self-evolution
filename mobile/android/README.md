# Tina · CooDock Android

这是手机端 Companion 0.6.0-beta.18（versionCode 88）的独立工程。它可以与原有 CooDock 并存，应用 ID 为 `net.tina.selfevolution.coodock`。本版本使用电脑上的 [CooDock World](../../packages/cortico-world-milkcoo-app)，不在手机中嵌入第二份 Cortico 或个人记忆库。

## 连接电脑

1. 在桌面端的 World 列表中启用 `milkcoo-app`，检查端口和监听地址。仅本机监听时手机无法连接。若需直连，请在可信局域网中使用电脑能被手机访问的地址，默认端口 7801。
2. 在手机「连接与同步」里设置通道地址与连接凭据。仅在自己的设备上传递个人配对材料，避免把连接配置、日志、个性化安装包或扫码信息提交到版本库。
3. 检查手机与桌面消息双向同步，再按需开启摄像头、麦克风、通知、屏幕分享或悬浮窗。这些功能取决于设备权限。公网服务、星邮及 FFAHub 需要各自的账号和可用服务。

主机和手机都使用 `tina-mobile/1`。此目录提供 v88 客户端源码。World 公版 0.6.0-beta.1 自带的通用安装模板仍是 beta.1，不会因源码更新而自动替换。主机未声明 `media_stream` 时，客户端通过 `/v1/media` 获取完整音频。桌面实时状态镜像和桌面读屏由主机能力决定。手机端没有启用私人 OTA、定位或本地工作台，匿名统计默认关闭。

## 构建

使用 JDK 17、Gradle 8.9 和 Android SDK 35，在本目录运行以下命令。首次解析依赖需联网，缓存备齐后可添加 `--offline`。工程没有签名材料，release 输出仍需由维护者完成签名和真机验证。

```sh
gradle :app:testCompanionReleaseUnitTest :app:assembleCompanionRelease
```

Android Gradle Plugin 版本为 8.6.1，Kotlin 和 Compose 编译插件为 2.0.21，最低系统版本为 Android 8（API 26）。构建产物位于 `app/build/outputs/apk/companion/release/`。此工程不写入主机的运行目录。

## 不使用手机或模拟器的检查

以下第一条命令只需要 Node.js 24，可直接离线检查当前客户端与同仓库 World、iOS 的协议、配对标记、能力回退和资源。第二条从 Maven Central 取三项固定的测试依赖并核对 SHA-256，然后使用 JDK 17 编译和运行 25 个 JUnit 测试。第三条复用本地缓存，不发出网络请求。可以传 `--cache 目录` 指定已有缓存。

```sh
node scripts/check-contract.mjs
node scripts/test-jvm.mjs --fetch
node scripts/test-jvm.mjs
```

JVM 测试覆盖语音播放与打断、流式音频回退、轮询间隔和息屏唤醒策略。它们不能代替真实设备的蓝牙、相机、麦克风和后台保活测试。

## 来源

2026-12-24 取自项目所有者的 CooDock 提交 `238badd5df0006c3ed90695e734f7f195b6ad4be`，提取 `coo-lite/android` 的主源码、公开版关闭定位和私有更新的实现、四个 JVM 测试，以及 Android 公共认证适配器。此副本使用独立应用 ID 和名称，保留主机连接方式，以公开 World 配套的离线手册替代内部版本，未打包内部地址配置、预设凭据、私有更新包或本地运行时。

项目整体许可见 [仓库根目录](../../LICENSE)。保留 [认证适配器 MIT 许可](app/src/main/java/net/coodock/auth/LICENSE)、[星邮 MIT 许可](app/src/main/java/net/tina/mobile/starpost/LICENSE.starpost.txt) 及 [上游来源映射](app/src/main/java/net/tina/mobile/starpost/UPSTREAM-SOURCES.json)。映射中的 `adaptedSha256` 是原始移植时的记录，v88 包含后续变动。AndroidX、Compose、Kotlin 和二维码组件的说明见 [移动端手册](app/src/main/assets/guide.html)。

## 后续版本的许可

此客户端快照沿用原有许可。后续版本中权属完整的新增代码适用[组件双授权政策](../../LICENSING.md)，首次采用时会标明具体版本及文件。第三方资源、认证库副本和历史安装包继续按各自条款使用。
