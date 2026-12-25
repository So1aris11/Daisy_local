# 安全问题报告 / Security policy

## 怎么报告 / Reporting a vulnerability

**请不要在公开的 issue、讨论或合并请求里报告安全问题。**
**Please do not report security issues in public issues, discussions or pull requests.**

这个仓库是 Daisy 的本地完整版，不在 GitHub 上公开发布，也没有 GitHub 私密漏洞报告入口。请私下报告给本仓库的主人或维护者（例如直接联系交付给你这个仓库的人），不要贴出可利用细节；修复和公告也在私下协调。

This repository is the local-only edition of Daisy and is not published on GitHub; it has no GitHub private vulnerability reporting entry. Report the issue privately to the owner or maintainer of this repository (for example whoever gave you this checkout), and do not post exploitable details in public. The fix and any advisory are coordinated privately.

请尽量写上 / Please include:

- 受影响的组件和版本（`daisy --version`）和操作系统；
  the component, version and OS;
- 能复现的步骤或概念验证，以及你认为的影响（谁能对谁做什么）；
  steps or a proof of concept to reproduce it, and the impact as you see it (who can do what to whom);
- 不要附带真实的凭据、令牌、PIN 或别人的数据。
  no real credentials, tokens, PINs or other people's data.

请在修复可用之前不要公开细节。
Please keep the details private until a fix is available.

## 范围 / Scope

在范围内 / In scope：这个仓库里的全部代码——Daisy 进程和 `daisy` 命令、本机网页、契约、客户端、UI、orchestrator MCP 服务器和插件 seam。尤其是：

- 没有有效本机凭据的人访问到 API、网页、会话或工作目录；
- 绕过本机面的 Host / Origin / Sec-Fetch-Site 检查，或让被移除的远程入口（外部面、A2A、中转、设备配对、外部签发方、团队网关）重新可达；
- AI 的工作凭据越出它这一轮、这个会话或本机面的范围，或在轮次结束后仍然有效；
- 本机凭据、网页会话、PIN 校验值或 PIN 授权被借用、越权或泄露给其他通道；
- 日志、错误信息、审计里出现凭据、令牌、PIN；
- 不生成签名密钥这一保证被破坏（出现 `identity-key.json`、JWT 或对外签发）。

不在范围内 / Out of scope：各家 harness（Claude Code、Codex、Kimi Code CLI 等）自身的问题，请报告给它们的作者；需要已经控制了主人的系统账户或能读数据目录才能做到的事（本地版没有防御本机账户被攻破的承诺，见安全模型里的已知限制）。

## 支持的版本 / Supported versions

只对最新的版本提供安全修复。Security fixes go to the latest release only.

| 版本 / Version | 支持 / Supported |
| --- | --- |
| 0.1.x（本地版 / local edition） | 是 / yes |
