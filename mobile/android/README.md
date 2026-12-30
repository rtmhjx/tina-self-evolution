<!-- Owner: app/build.gradle, app/src/main/java/net/tina/mobile/MobileRuntime.java, app/src/main/java/net/tina/mobile/LocalStore.java -->
# Tina · CooDock Android

这是手机端 Companion 0.6.0-beta.18（versionCode 88）的独立工程。它可以与原有 CooDock 并存，应用 ID 为 `net.tina.selfevolution.coodock`。本版本使用电脑上的 [CooDock World](../../packages/cortico-world-milkcoo-app)，不在手机中嵌入第二份 Cortico 或个人记忆库。

## 连接电脑

1. 在桌面端的 World 列表中启用 `milkcoo-app`，检查端口和监听地址。仅本机监听时手机无法连接。若需直连，请在可信局域网中使用电脑能被手机访问的地址，以当前实例的 `worlds.milkcoo-app.port` 为准。桌面初始值为 7801，学习版与通用版分别为 7901、8101。
2. 在手机「连接与同步」里设置通道地址与连接凭据。仅在自己的设备上传递个人配对材料，避免把连接配置、日志、个性化安装包或扫码信息提交到版本库。
3. 检查手机与桌面消息双向同步，再按需开启摄像头、麦克风、通知、屏幕分享或悬浮窗。这些功能取决于设备权限。公网服务、星邮及 FFAHub 需要各自的账号和可用服务。

主机和手机都使用 `tina-mobile/1`。此目录提供 v88 客户端源码。配套 World 优先使用可选的 `client/Tina-Companion-v88.apk`。没有模板时，已安装的手机仍可通过「添加设备 → 手动直连」连接。历史 npm 包 0.6.0-beta.1 的 Android 模板实际为 v71，内含统计服务配置。新发的 World 源码包不附带客户端。主机未声明 `media_stream` 时，客户端通过 `/v1/media` 获取完整音频。桌面实时状态镜像和桌面读屏由主机能力决定。手机端没有启用私人 OTA、定位或本地工作台，匿名统计默认关闭。

## 连接与唤醒

Companion 直接调用进程内的设备能力。仅启用本地工作台的构建才监听 `127.0.0.1:8880` 并校验本地请求凭据。远端主机的手机通道保留登录、设备绑定和 Android 授权。

第一次握手验证服务器身份后才开始原生轮询。亮屏、桌宠从隐藏转为显示、语音静音状态变化时，手机会立即发起设备轮询，独立于聊天同步。若已有轮询在途，最新变化合并为一次紧接其后的刷新。重复的系统音频设备清单、信号强度变化和相同桌宠可见状态不重复触发。蓝牙断开时仍会停止需要蓝牙的播放，并按设备设置处理静音。

聊天和 Coo 事件各自保存同步游标。首次导入即使为空也会记录完成状态。之后收到空页时，只有当前服务、游标和完成状态均未变化才跳过写入。已接收的桌宠互动保留在历史中，待发送查询只索引排队中的记录。

首次握手会实际同步事件。之后在直连中，如果只有一页空聊天记录、聊天游标不变，而且主机返回的 `coo_event_head` 与本地事件游标的十进制文本完全相同，就省掉本轮空事件请求。缺少提示、历史导入未完、同步报错、事件进度不同或有新聊天时，仍走原有查询。提示只在本轮使用，不修改本地事件游标。快照之后的新事件留待下一轮。原生设备轮询保持独立。

真机复查时，在同一连接中逐次测试桌宠显隐、熄屏亮屏、静音、蓝牙插拔和 Wi-Fi 切换。核对 `/v1/native/poll` 的请求时间、`tts.muted` 和 `tts.bluetooth_connected`。断网后旧局域网探测结果应失效。另测拒绝录屏、麦克风等授权，以及已接收但尚未播完的音频。

## 原生播放回执

该开发分支的直连原生轮询仍使用 `tina-mobile/1`。只有新主机在 `/v1/native/poll` 同时报出 `native_effects` 和 `server_id`，手机才为 `/native/tts`、`/native/audio` 的 `tts` 或 `play_media` 操作追踪播放效果。旧主机仍只收到 `/v1/native/result`。手机保留原有执行前占位回执和缓存键，重复认领时重发回执。

播放器和 TTS 的结束、中断、出错分别对应 `succeeded`、`stopped`、`playback_error`。手机核对首回执的 `utterance_id` 或 `playback_id` 后，把效果加入本机队列，下次轮询经原连接的 `/v1/native/effect` 上报。网络故障仅重试反馈。每轮最多反馈 4 条，队列最多保留 256 条，超限移除最旧记录。队列保存连接指纹和关联标识及状态，不含目标地址、凭据、语音文本和音频文件。连接切换后不会向其他目标重报。

尚未回调的播放关联表另设 256 条上限。退出时未获回调的语音不推断为已停止。程序在系统回调或持久化前退出、表或队列溢出、回调缺失时，主机可能只拿到首回执。`queued` 和 `speaking` 不证明播放完成。播放器结束也不能证明有人听到。手动播放、本地 HTTP 与流式语音未接入此轮询扩展。现有 Android 权限、静音、通话和输出设备检查保持有效。

## 构建

使用 JDK 17、Gradle 8.9 和 Android SDK 35，在本目录运行以下命令。首次解析依赖需联网，缓存备齐后可添加 `--offline`。工程没有签名材料，release 输出仍需由维护者完成签名和真机验证。

```sh
gradle :app:testCompanionReleaseUnitTest :app:assembleCompanionRelease
```

Android Gradle Plugin 版本为 8.6.1，Kotlin 和 Compose 编译插件为 2.0.21，最低系统版本为 Android 8（API 26）。构建产物位于 `app/build/outputs/apk/companion/release/`。此工程不写入主机的运行目录。

## 不使用手机或模拟器的检查

以下第一条命令只需要 Node.js 24，可直接离线检查当前客户端与同仓库 World、iOS 的协议、配对标记、能力回退和资源，并在内存 SQLite 中检查桌宠互动的待发送查询。第二条从 Maven Central 取三项固定的测试依赖并核对 SHA-256，然后使用 JDK 17 编译和运行 37 个 JUnit 测试。第三条复用本地缓存，不发出网络请求。可以传 `--cache 目录` 指定已有缓存。

```sh
node scripts/check-contract.mjs
node scripts/test-jvm.mjs --fetch
node scripts/test-jvm.mjs
```

第四项可选检查使用编译后的 Java 队列生成三类真实协议报文，投递到当前进程的临时 World 端口，再由 Java 解析实际 HTTP 回执。仅使用合成数据与本机回环，无需连接设备。

```sh
node scripts/test-jvm.mjs --world ../../packages/cortico-world-milkcoo-app
```

Gradle 单测额外核对事件编号的类型与边界。JVM 测试覆盖语音播放与打断、流式音频回退、轮询间隔和息屏唤醒策略。它们不能代替真实设备的蓝牙、相机、麦克风和后台保活测试。

## 来源

2026-12-24 取自项目所有者的 CooDock 提交 `238badd5df0006c3ed90695e734f7f195b6ad4be`，提取 `coo-lite/android` 的主源码、公开版关闭定位和私有更新的实现、四个 JVM 测试，以及 Android 公共认证适配器。此副本使用独立应用 ID 和名称，保留主机连接方式，以公开 World 配套的离线手册替代内部版本，未打包内部地址配置、预设凭据、私有更新包或本地运行时。

项目整体许可见 [仓库根目录](../../LICENSE)。保留 [认证适配器 MIT 许可](app/src/main/java/net/coodock/auth/LICENSE)、[星邮 MIT 许可](app/src/main/java/net/tina/mobile/starpost/LICENSE.starpost.txt) 及 [上游来源映射](app/src/main/java/net/tina/mobile/starpost/UPSTREAM-SOURCES.json)。映射中的 `adaptedSha256` 是原始移植时的记录，v88 包含后续变动。AndroidX、Compose、Kotlin 和二维码组件的说明见 [移动端手册](app/src/main/assets/guide.html)。

## 后续版本的许可

此客户端快照沿用原有许可。后续版本中权属完整的新增代码适用[组件双授权政策](../../LICENSING.md)，首次采用时会标明具体版本及文件。第三方资源、认证库副本和历史安装包继续按各自条款使用。
