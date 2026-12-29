# 参与 Tina Self Evolution

## 提交前

1. 读[许可范围](LICENSING.md)和 [rtmhjx CLA v1.0](CLA.md)。个人需有权许可自己的贡献。职务作品、合作开发或受托开发请先确认授权。
2. 在 PR 中说明变动、测试和材料来源。每位作者按 CLA 单独签署并明确提交范围。由授权代表签署的，注明授权主体。更新贡献后补充确认。
3. 原样引用的依赖、代码和素材须列出文件、版本、来源及许可，保留原声明。无法确认来源的材料暂不合入。只反馈问题或行使软件许可权利无需签署。

维护者在合入前核对作者和授权记录。按提交保存协议版本、贡献者、PR 评论链接、时间、第三方清单及例外。另行商业授权前逐项复核来源和授权链。请将合同和身份材料保存在非公开记录中。

Each author must explicitly accept the [rtmhjx CLA](CLA.md) for the identified contribution before merge. List third-party sources and exceptions. Report issues without signing a CLA. Never post private contracts or identity documents.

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

桌面整体采用 [AGPL 第 3 版](LICENSE)。向 Coopanion 提交贡献时适用其[上游 CLA](tina/licenses/Coopanion-CLA.md)。

## Contributing

Open issues and pull requests in this repository. Include the OS, commit, expected behavior and a minimal example. Remove keys, pairing data, private notes and transcripts. Run the commands above before submitting a change. Keep upstream notices and identify the source and license of imported components. Contributions must be distributable with this project under GNU AGPL version 3.
