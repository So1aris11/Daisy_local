# 本机集成：orchestrator MCP、本机接口与插件

[English](../en/integrations.md)

本地版是这台电脑上自给自足的工作台。程序或 AI 和 Daisy 打交道的方式全都是本机的：内置的 orchestrator MCP、本机 HTTP 接口、命令行、ACP harness 定义和插件。这个版本不连别的 Daisy、不连中转、没有外部签发方，也没有团队网关。

## AI 怎么拿到 orchestrator MCP

每个有运行中轮次的普通 AI 轮次（不是旁支提问）都会得到一个名为 `orchestrator` 的 MCP 服务器，启动命令是 `node …/packages/daisy/bin/orchestrator-mcp.mjs`。Daisy 自己把它注入 harness（ACP 的 `session/new`、Codex 的 `-c mcp_servers.…` 参数、Claude Code 的 MCP 配置），不需要你写进 `runner.json`。

服务器会拿到三个环境变量：

| 变量 | 含义 |
| --- | --- |
| `DAISY_URL` | 这个 Daisy 的本机地址 `http://127.0.0.1:<端口>` |
| `DAISY_AI_CREDENTIAL_FILE` | 这一轮工作凭据的路径：数据目录里的 `run/ai/<会话>` |
| `DAISY_SESSION_ID` | 这一轮所属的会话 |

对审核者或回复审核的执行者，Daisy 还会设置 `DAISY_INDEPENDENT_REVIEW=1`（适用时还有 `DAISY_STANDARD_REVIEW` 或 `DAISY_ADAPTIVE_REVIEW`）。令牌从不作为环境变量的值传给服务器；服务器在发请求时读那个 0600 文件。凭据是只存在于 Daisy 内存里的随机不透明值，只为这一轮有效：不是 JWT，不签名任何东西，轮次一结束就失效。

服务器提供的工具就是多代理协议：`orchestrator_status`、`orchestrator_report`、`orchestrator_report_read`、`orchestrator_review_plan`、`orchestrator_review_read`、`orchestrator_review_submit`，自适应审核另有 `orchestrator_review_clarify`，执行者回复审核用 `orchestrator_review_reply`。它们带着这一轮的凭据调用本机接口（`POST /api/sessions/<id>/orchestration/rpc`）。服务器每次调用都核对凭据是否属于那个会话仍在运行的轮次；独立审核只允许该会话的 RPC，其他一律拒绝。每个角色能做什么见[任务编排与宿主调度](orchestration.md)。

## 本机 HTTP 接口与命令行

接口只在 `packages/contracts/src/api/` 定义一次，只在本机面提供。生成的参考是 [docs/api/local-api.md](../../api/local-api.md)；命令行由同一份定义生成（`docs/guide/zh-CN/commands.md`）。认证只有三种：

- 命令行凭据（`keys/cli-credential`），给本机的脚本用；
- 本机网页会话令牌；
- AI 工作凭据，只用于 `session.orchestrationRpc`，且只限自己的会话。

除健康检查、界面语言包和本机网页会话交换（它自己校验一次性口令）之外没有公开路由。其他路由都要上面某一种凭据，修改口令或更新来源的路由还要一次新的 PIN 授权。本机上想驱动 Daisy 的程序，应该像命令行那样调用接口，或者直接运行 `daisy` 命令。

## ACP harness 与插件

- **ACP harness**：把 `runner.json` 的 `acpHarnesses`（或 `DAISY_ACP_HARNESSES`）指向一个 JSON 文件就能加一家 harness。见[写一个 ACP harness 配置](acp-harness.md)。
- **插件**：装在 Daisy 旁边，在 `runner.json` 的 `plugins`（或 `DAISY_PLUGINS`）里按名字启用。插件 seam 是通用的：可以加提示词段落、通知、钩子和插件自己的本机工具，但不能注册远程路由，也不能把已移除的远程系统装回来。见[插件](plugins.md)。
- **常驻提示词和定时工作**留在本机：定时器、后台命令和数据目录里的内置提示词仍由这个 Daisy 的调度器运行。

## 已经没有的东西

本地版有意去掉了上游 Daisy 的远程和多用户系统：

- QG 远程工作区与 QG MCP 服务器（`qg_*` 工具、只读远程审核、授权的共享输入）；
- A2A：公开 agent、联系人、名片、调用授权、来访者令牌、`daisy-mcp` 以及 `a2a-*` 几个包；
- 中转（`daisy-relay`）、外部面、TLS 证书和外部界面来源；
- 配对手机或其他电脑、设备凭据和设备会话；
- Trinity 团队模式、团队 MCP 网关、团队会话和外部团队加入；
- 外部签发的身份令牌：没有身份密钥、没有 JWT、没有 `daisy token`、没有外部签发方。

旧的远程接口没有注册，返回 404。旧的数据目录照常打开：数据库结构保留历史迁移，`config.json` 里旧的 `external` 设置会被忽略。主人入口只剩本机网页和本机命令行。
