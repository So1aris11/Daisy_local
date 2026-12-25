# Daisy 用户指南（本地版）/ Daisy user guide (local edition)

Daisy 本地完整版：运行在这台电脑上的聊天工作台，带多代理协作、独立审核与验收，以及本机的 orchestrator MCP。没有 QG 远程工作区、中转、手机配对、A2A、团队模式或身份密钥；见[本机集成](zh-CN/integrations.md)里的“已经没有的东西”。

Daisy local edition: a chat workbench on this computer, with multi-agent collaboration, independent review and acceptance, and a local orchestrator MCP. There is no QG remote workspace, relay, phone pairing, A2A, team mode or identity key; see "What is not here any more" in [Local integrations](en/integrations.md).

## 中文

| 文档 | 内容 |
| --- | --- |
| [安装、更新与卸载](zh-CN/install.md) | 要求、安装、数据目录、端口、开机自启、语言、更新、卸载、出问题时 |
| [第一次使用](zh-CN/first-use.md) | 启动、设 PIN、打开本机网页、登录 harness、第一轮对话 |
| [命令参考](zh-CN/commands.md) | 每一条 `daisy` 命令（由命令表生成） |
| [harness 支持范围](zh-CN/harnesses.md) | 六家 harness 各自支持什么、问与办、各系统的差异、已知限制 |
| [任务编排与宿主调度](zh-CN/orchestration.md) | 多代理协作、审核与验收、独立核验、恢复与取消 |
| [安全模型](zh-CN/security.md) | 本机连接、PIN、凭据（不透明每轮凭据）、审计与脱敏、已知限制 |
| [写一个 ACP harness 配置](zh-CN/acp-harness.md) | 额外 ACP harness 文件的格式和例子；用 `runner.json` 的 `acpHarnesses`（或 `DAISY_ACP_HARNESSES`）指给 Daisy |
| [本机集成](zh-CN/integrations.md) | orchestrator MCP、本机接口与命令行、ACP harness、插件；已移除的系统 |
| [插件](zh-CN/plugins.md) | 插件是什么、插件名的规则、用 `runner.json` 的 `plugins`（或 `DAISY_PLUGINS`）启用、最小的例子 |
| [环境变量](zh-CN/environment.md) | Daisy 认的环境变量、给 harness 设置的变量、开机自启时也生效的 `runner.json` 设置 |

本机 HTTP 接口：[docs/api/local-api.md](../api/local-api.md)。

## English

| Document | What is in it |
| --- | --- |
| [Install, update and uninstall](en/install.md) | Requirements, install, data directory, port, start at boot, language, updates, uninstall, troubleshooting |
| [First use](en/first-use.md) | Start, set a PIN, open the local web page, log in to a harness, first conversation |
| [Command reference](en/commands.md) | Every `daisy` command (generated from the command table) |
| [What each harness supports](en/harnesses.md) | What each of the six harnesses supports, ask and act, differences between systems, known limits |
| [Orchestration and host scheduling](en/orchestration.md) | Multi-agent collaboration, review and acceptance, independent verification, recovery and cancellation |
| [Security model](en/security.md) | The local connection, PIN, credentials (opaque per-turn credential), audit and redaction, known limits |
| [Writing an ACP harness config](en/acp-harness.md) | Format and example of an extra ACP harness file; point Daisy to it with `acpHarnesses` in `runner.json` (or `DAISY_ACP_HARNESSES`) |
| [Local integrations](en/integrations.md) | The orchestrator MCP, the local API and command line, ACP harnesses, plugins; systems removed from this edition |
| [Plugins](en/plugins.md) | What a plugin is, naming rules, enabling with `plugins` in `runner.json` (or `DAISY_PLUGINS`), a minimal example |
| [Environment variables](en/environment.md) | Variables recognized by Daisy, variables Daisy sets for harnesses, `runner.json` settings that also apply at boot |

Local HTTP API: [docs/api/local-api.md](../api/local-api.md).

## 用词 / Wording

这些指南给人看的文字用下面的说法。“本机面”只指监听 `127.0.0.1` 的那一个入口；本地版没有别的入口。

Text people read — the web page, command-line output, error messages and these guides — uses the words below. "Local face" means the one listener on `127.0.0.1`; this edition has no other entry.

| 现在的说法 | English | 指的是什么 | 在代码和接口里 |
| --- | --- | --- | --- |
| 本机连接 / 本机面 | local connection / local face | 只听 `127.0.0.1` 的那个端口：网页、命令行和 AI 的 harness 工具都经它，永远开着 | `local`、`DAISY_PORT` |
| 本机凭据 | local credential | 数据目录 `keys/` 里的命令行凭据和本机网页会话 | `dcli_…`、`dweb_…` |
| AI 工作凭据 | AI working credential | 每一轮一个、只存在内存里的随机不透明令牌 | `DAISY_AI_CREDENTIAL_FILE`、`run/ai/<会话>` |
| orchestrator MCP | orchestrator MCP | 内置的本机多代理工具面：报告、审核计划/读取/提交、状态 | `packages/daisy/bin/orchestrator-mcp.mjs` |

## 维护 / Maintenance

`zh-CN/commands.md` and `en/commands.md` are generated from the command table. After changing a command, run:

```sh
node scripts/gen-cli-docs.mjs            # rewrite
node scripts/gen-cli-docs.mjs --check    # exit 1 when stale
```

`zh-CN/` and `en/` hold the same pages under the same file names, with the same sections; `tests/guide-pages.test.ts` checks that every page has its counterpart. When you change one language, change the other in the same commit.

The English pages quote the English text Daisy shows on screen; the Chinese pages quote the Chinese text. When a change alters text users see, update the quote in both languages.
