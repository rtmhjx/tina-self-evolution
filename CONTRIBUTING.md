# 参与 Tina Self Evolution

请把问题和改动提交到 [rtmhjx/tina-self-evolution](https://github.com/rtmhjx/tina-self-evolution)。报告里写明操作系统、版本或提交号、复现方法和预期行为。先检查附件，移除密钥、个人笔记、配对数据、日志中的私人内容和完整聊天记录。

## 开发

使用 Node.js 24、Git 和 pnpm 11.28.6，在一个新目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run setup:electron
pnpm run doctor
pnpm run verify
```

一次只提交一组相关修改，给行为变更加回归测试。修改桌面界面时请同时更新已有的十一种语言。更新外部组件时，请核对并记录版本、授权与来源，保留原始许可证。Cortico 是固定版本的源码快照，更新方式见 [AGENTS.md](AGENTS.md) 与 [版本来源](tina/UPSTREAM.md)。

提交的代码应具备与本项目 [AGPL 第 3 版](LICENSE) 一同分发的授权。此仓独立维护，向原有 Coopanion 项目的提交适用其自己的贡献安排。

## Contributing

Open issues and pull requests in this repository. Include the OS, commit, expected behavior and a minimal example. Remove keys, pairing data, private notes and transcripts. Run the commands above before submitting a change. Keep upstream notices and identify the source and license of imported components. Contributions must be distributable with this project under GNU AGPL version 3.
