<!-- Owner: 奶Coo/CooStore.swift, 奶Coo/Models.swift, scripts/verify-on-mac.sh -->
# CooDock for iOS 0.2.2

本地源码保留了原有前台同步节奏。消息、回执、事件和同步位置都没变化时，省去重复写入整份历史和刷新列表。首次事件导入、恢复未完成的导入，以及只有游标推进的空页仍保存进度。连接状态变化时照常更新。旧版下载模板不会随源码变更。

直连每轮会核对主机身份。该连接已经实际读完事件、没有待发消息和上次错误，且只有一页游标未变的空聊天记录时，客户端可以用主机返回的 `coo_event_head` 判断是否省去空事件请求。只比较本地已经保存的编号，不据此更新进度。切换主机、启动、分页、旧主机未返回提示或进度变化时照常查询。快照之后的新事件在下一轮同步。

此目录是 Tina Self Evolution 的 iOS 客户端源码，支持 iOS 16 及以上。打开 `MilkCoo.xcodeproj`，选择 `MilkCoo` 方案。主机端启用 [CooDock World](../../packages/cortico-world-milkcoo-app)，从电脑端的苹果设备配对页取得一次性连接码，在手机端扫码或手动填写电脑的实际地址和端口。界面里的 `192.0.2.2` 是文档示例地址。请在可信网络内使用直连 HTTP。

在 macOS 上安装 Xcode 后，可在本目录运行以下命令检查 Swift 逻辑和未签名模拟器构建。

```sh
bash scripts/verify-on-mac.sh
```

无 Apple 工具链时也能检查内置指南和桌宠桥的消息收发。

```sh
python3 scripts/build-guide.py --check
node Tests/pet-bridge-smoke.mjs
```

本项目不含开发者团队、签名材料或可安装的 IPA。构建真机版本需要在 Xcode 配置自己的团队及唯一标识。摄像头、通知、文件访问和后台运行须在目标设备验证。配对码兑换后设备会使用主机共享的通道凭据，请勿对外分享个人配对材料。

## 来源与修改

上游来自 [rtmhjx 的 CooDock 公开包](https://registry.npmjs.org/cortico-world-milkcoo-app/-/cortico-world-milkcoo-app-0.6.0-beta.1.tgz) 内的 `client/MilkCoo-iOS-0.2.2-source.zip`。压缩包 SHA-256 为 `32b18ef65c7652d23a77122b641b77d3334e89beb41e4e35fbf1e9eaac5b4cab`。随包保留 [MIT 许可](LICENSE) 和 [原版说明](README.upstream.md)。本副本于 2026-12-24 将 Bundle ID 改为 `net.tina.selfevolution.coodock`，连接示例改用文档保留网段及 World 的默认端口 7801，测试用例同步调整。

## 后续版本的许可

此客户端快照沿用原有许可。后续版本中权属完整的新增代码适用[组件双授权政策](../../LICENSING.md)，首次采用时会标明具体版本及文件。第三方资源、认证库副本和历史安装包继续按各自条款使用。
