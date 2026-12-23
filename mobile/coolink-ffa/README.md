# Tina CooLink · Android 可选客户端

此分支把 FFA Hub 网页授权、移动登录、消息与输入悬浮窗接入 CooLink 的手机端 World。应用 ID 为 `net.tina.selfevolution.coolink`，可与其他 CooLink 安装并存。版本名沿用本地分支的 `0.1.0-beta.8`，本次集成的 Android 构建号为 `10009`。

**桌面兼容性**　应用连接提供 Cortico Link v1 的宿主，配对时需要电脑签发的配对信息。Tina 桌面稳定线基于 Coopanion 0.2.30 和 Cortico 0.2.22，未包含该宿主。要用稳定线和手机收发消息，请选用同仓的 [CooDock Android](../android/README.md)。本目录的客户端可单独构建、预览和测试。FFA Hub 登录不能替代设备配对，也不代表服务方已对本分支认证。

## 从源码构建

推荐 Node.js 24 和 npm。在本目录按顺序运行以下命令。第一条只用 Node.js 内置库，在装依赖前核对源码。

```sh
node scripts/check-source.mjs
npm ci --ignore-scripts --no-fund --no-audit
npm test
npm run build:preview
```

首次安装从 npm 获取锁定的构建依赖。已有完整缓存时给 `npm ci` 加上 `--offline`。构建所需的 Coopanion、Cortico 源文件和许可已随附，正常构建无需 Git、子模块、账号或外部服务。脚本用 esbuild 编译手机端 World 和页面。仅保留手机构建实际使用的模块，未纳入桌面项目全量类型依赖或独立的 TypeScript 类型检查。

`npm test` 使用本地样例验证登录过期、授权取消、地址解析、会话隔离、输入和悬浮窗。打开 `dist/preview/index.html` 可以离线查看预设场景，其中对话由样例生成。需要可交互的本地开发页时运行 `npm run sync` 和 `npm run dev`，服务仅监听本机回环地址。单独的 `npm run test:loopback` 需要 OpenSSL，会启动短时本机 HTTPS 和 WSS 模拟端点。

### 构建 Android 应用

安装 JDK 17 和 Android SDK，其中包含 API 36 或更高的平台、Build Tools。将 JDK 的 bin 加到 PATH 并设置 ANDROID_HOME。应用最低要求 Android 11，目标 API 35。

```sh
npm run test:ime
npm run build:android
```

本地测试 APK 输出到 `dist/coolink.apk`，由脚本在 `dist/.android/` 生成的调试密钥签名。清空此目录会更换本地签名。正式发布请另行签名。默认构建关闭 OTA，清除预设下载地址，移除安装未知应用的权限和文件提供器。生成文件与私钥均不属于源码。

## 登录、配对和隐私

- Hub 默认地址为 [https://ffahub.net](https://ffahub.net/)。网页授权采用[官方接入指南](https://ffahub.net/integration-guide.md)的主机登录流程。移动登录和特定服务会话是否开放取决于服务端配置。
- 初始连接列表为空。请仅连接自己的设备，公网使用 HTTPS 和 WSS。旧式局域网地址支持 HTTP 和 WS，请限于可信网络。会话保存在应用的本地存储中，退出登录会清除应用内的 Hub 会话。
- 手机 World 只向模型呈现 Hub 登录状态。相机、麦克风、通知与悬浮窗功能需要对应的设备授权。崩溃信息保存在应用内，分享前请自行检查内容。

## 来源和改动

2026-12-24 以 [Pal-AI-Lab/CooLink](https://github.com/Pal-AI-Lab/CooLink/tree/8e4be9ede6562b21ed3acbe95f536b95ca8f6227) 为基础，合入项目所有者的 FFA Hub、手机 World 与 Android 修订。窗口和键盘处理沿用项目所有者的 CooDock 实现。本次集成调整了应用标识、构建脚本、离线资源、默认更新行为和授权状态测试。只带 Coo 形象，未带其他角色贴图、语音素材、个人账号、私有服务地址或签名材料。

[sources.json](sources.json) 标注每个文件的来源和摘要，供取得源码时核对。该清单只校验文件一致性。公开组件对应的版本见 [Coopanion](https://github.com/Pal-AI-Lab/Coopanion/tree/fdde74038cec0f08992e8eefea76af32373ee3d9) 和 [Cortico](https://github.com/Pal-AI-Lab/Cortico/tree/7fc77528646fadf6638d1d64d8d0c901da30faf1)。上游 CooLink 的 [AGPL-3.0-or-later](LICENSE)、各组件许可及[第三方声明](THIRD_PARTY_NOTICES.md)随源码保留。
