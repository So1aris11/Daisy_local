# Daisy · 本地版

[English](README.md) · [使用指南](docs/guide/README.md) · [多代理协作](docs/guide/zh-CN/orchestration.md) · [本机 API](docs/api/local-api.md) · [参与开发](CONTRIBUTING.zh-CN.md)

**Daisy 是运行在你电脑上的 AI 工作台。** 你可以单独使用熟悉的命令行代理，也可以让 Codex 拆分任务、OpenCode 执行、Kimi Code 独立审核。你只需在同一个主对话里提出目标、查看结果、继续派活。

这个仓库是 Daisy 的**本地完整版**：一切都在本机、在你的系统账户下运行，只有一个监听在 `127.0.0.1` 的入口。它保留本机聊天工作台、多代理协作（主代理、执行代理、独立审核、编排、报告、验收与独立核验）、侧聊提问、定时工作，以及内置的本机 **orchestrator MCP**；去掉了上游 Daisy 的远程和多用户系统：QG 远程工作区、A2A/公开 agent/联系人、中转与手机配对、Trinity 团队模式、外部签发方、身份密钥和签名令牌。

支持 Linux、macOS 和 Windows，提供简体中文和英文界面。当前仓库版本为 **0.1.0 预发布版**。

## 从源码开始

需要 Node.js 24 或更高版本、npm 和至少一个可用的代理命令行工具。在仓库根目录运行：

```sh
npm ci
npm run build:web
npm run daisy -- setup --no-autostart --data-dir .data
```

首次设置会启动后台服务、引导你设置 PIN、检查已有登录并打开本机网页。上面的命令跳过开机自启，把数据保存在仓库的 `.data/` 目录。已有用户请沿用原数据目录。

1. 点 **新的工作**，选择本机目录。
2. 选择代理和身份档。可用身份取决于本机安装、登录状态和 CLI 版本。
3. 选择 **单代理** 直接对话，或选择 **多代理协作** 分别指定主代理、执行代理和审核代理。

以后可以从同一目录检查服务状态或重新打开网页。

```sh
npm run daisy -- status --data-dir .data
npm run daisy -- open --data-dir .data
```

需要全局 `daisy` 命令时，完成网页构建后运行 `npm run pack:daisy`，再按[安装指南](docs/guide/zh-CN/install.md)安装生成的本地包。首次登录、orchestrator MCP、macOS 钥匙串和 Windows 环境要求见[第一次使用](docs/guide/zh-CN/first-use.md)、[本机集成](docs/guide/zh-CN/integrations.md)与[各代理支持范围](docs/guide/zh-CN/harnesses.md)。

## 试一次多代理协作

选一个能运行 Python 3 的本机空工作目录，开启多代理协作，保留默认的普通审核，把这段话发给主代理。

> 写一个只用 Python 标准库的 CSV 汇总工具。输入有 id 和 amount 两列，同一 id 只计第一次出现的金额。请先约定程序入口，再把程序和测试分给不同的执行代理，分别写到 `src/` 和 `tests/`。依次输入三条记录 `A,10`、`A,20`、`B,5`，结果应为 `15`。请让审核代理独立验证，最后告诉我如何复现。

这个例子能区分三种结果。保留第一次记录得到 **15**，保留最后一次得到 **25**，重复计入则得到 **35**。

主对话里可以直接看见每份报告的代理身份和状态。点 **展开摘要** 看结论，再点 **展开报告** 查证据。右侧编排栏把任务分成 **执行中**、**待开始** 和 **已完成**，已完成任务默认折叠。

| 谁负责 | 在这个例子里做什么 |
| --- | --- |
| 主代理 | 确定去重规则、约定程序入口和测试接口，指定必要验收条件，决定成果能否使用 |
| 执行代理 | 分别实现程序和测试，自检后提交报告，说明如何复现 |
| 审核代理 | 检查重复记录的处理逻辑，必要时抽查或运行隔离测试，指出影响结果的缺陷 |
| 宿主调度器 | 匹配空闲成员，检查依赖和资源占用，传递报告，执行主代理已授权的流转规则 |

并行度取决于空闲成员和资源声明。默认按工作区串行。主代理可用 `resources` 声明互不冲突的目录，用 `dependsOn` 表示真正的前置依赖。资源声明只协调调度，不会创建独立工作树或文件系统沙箱。

## 审核与验收

**主代理负责验收，审核代理提供独立意见。** 两个设置分别决定要不要审核，以及谁来确认交付。

| 项目审核方式 | 适用场景 | 交付方式 |
| --- | --- | --- |
| 普通审核，默认开启 | 日常开发、数据整理、实验 | 按任务目标和必要条件检查。无需逐文件提交凭证、完整快照或固定测试清单 |
| 严格审核 | 需核对输入版本、复验关键结论的任务 | 使用 L3 深度核验，可开启第二个独立审核会话交叉复核 |
| 关闭独立审核 | 原型、草稿、快速试验 | 执行代理自检并正式交付，标记为 **已交付 · 未审核** |

主代理派单时用 `acceptance` 写清验收条件，例如“同一 id 只计第一笔，样例总额为 15”。默认的 `acceptanceMode=auto` 允许常规通过和针对性返工自动推进。关键工单可设为 `acceptanceMode=main`，由主代理决定接受、只放行给指定下游或要求局部修复。原审核意见会保留。

- **遇到疑问时**，审核代理可通过侧聊询问本次交付。即使原执行代理已开始下一项任务，也不用把问题排进它的工作队列。侧聊答复供审核参考，新问题可能消耗模型额度。
- **发现缺陷时**，例如程序算出 25，原执行代理可针对去重逻辑返工。只需澄清口径时，可以继续审核同一份交付。
- **多项工作同时送审时**，项目可设置 1 至 3 个并发审核名额。并行审核不同任务和对同一成果做双审是两个独立选项。

在 **编排 → 主代理 → 独立审核** 切换后续工单的审核开关。已有项目升级后保留原设置，已派发任务和返工沿用原规则。详见[任务编排与宿主调度](docs/guide/zh-CN/orchestration.md)。

## 本机凭据与 orchestrator MCP

- **谁能进来。** 主人凭据只有本机命令行凭据（`keys/cli-credential`）和本机网页会话（`keys/web-sessions.json` 只存哈希）。共用一台机器时网页要一次性口令（`daisy open`）；PIN 守着本机访问设置和更新来源。没有外部面、中转、TLS 证书或对外监听。
- **AI 的凭据。** 每个运行中的轮次得到一个随机 256 位不透明凭据，只存在 Daisy 进程内存里，经 `run/ai/<会话>`（0600）交给 harness。它不是 JWT，不签名任何东西，也不会生成 `identity-key.json`。最多有效 1 小时，轮次运行中接近到期会续期，只在 `127.0.0.1`、只在它自己那一轮和那个会话有效，轮次结束即失效。
- **orchestrator MCP。** Daisy 给每个普通轮次注入一个名为 `orchestrator` 的本机 MCP 服务器，工具（`orchestrator_status`、`orchestrator_report`、`orchestrator_report_read`、`orchestrator_review_plan`、`orchestrator_review_read`、`orchestrator_review_submit`，以及追问/回复）带着这一轮的凭据调用 `POST /api/sessions/:id/orchestration/rpc`。独立审核只能调自己的这个 RPC；服务器按会话的编排记录判定，不看提示词。见[本机集成](docs/guide/zh-CN/integrations.md)。

## 日常使用

网页支持流式回复、附件和消息排队。视代理能力，还可以在执行中追加指令、分叉对话、切换模型或调节推理强度。需要你确认的工具调用会显示审批卡。

- **编辑长消息**时，点输入框右侧的「展开」。点「收起」或按 Esc 恢复原高度，发送成功后自动收起。平时仍可拖动输入框上边缘调高。
- **使用 Codex 持续模式**时，在支持原生 Goals 的单代理或主会话里输入 `/goal 目标内容`，或在界面里设置目标和 Token 预算。可以暂停、恢复或清除目标。
- **选择工作区**时，直接使用本机目录；没有远程工作区模式、同步或远程命令执行。
- **在私有会话中**，可以单独调整工具审批。审核代理有自己的「自动核验与追问」和「严格人工」选项。允许侧聊不会授权执行 Shell 命令，也不会让成果自动通过审核。
- **常驻提示词与定时任务**留在本机：定时器、后台命令和数据目录里的内置常驻提示词都由这个 Daisy 的调度器在本机运行。
- **其他也都是本机的。** 插件来自装在 Daisy 旁边的 npm 包并按名字启用；ACP harness 来自本机 JSON 文件。

## 相对上游已移除的内容

这个版本有意不包含：QG 远程工作区与 QG MCP 工具（`qg_*`）、A2A 入口、公开 agent、联系人、名片、调用授权、来访者令牌、`daisy-relay` 与外部面、手机/设备配对、Trinity 团队模式与团队 MCP 网关、外部签发方和签名身份令牌。旧的远程接口返回 404。已有数据目录照常打开：数据库迁移保留，`config.json` 里旧的 `external` 设置会被忽略。完整列表见[安全模型](docs/guide/zh-CN/security.md)和[本机集成](docs/guide/zh-CN/integrations.md)。

## 更新与开发

从源码更新时，先等正在执行的工作结束，保留原数据目录。依赖有变化时重新运行 `npm ci`，网页有变化时运行 `npm run build:web`。重启原服务并刷新页面后使用新版。数据库迁移会保留已有项目和历史报告。请勿提交 `.data/`、登录凭据或工作区内容。

| 路径 | 内容 |
| --- | --- |
| `packages/daisy` | 本机服务、CLI、代理适配器、orchestrator MCP 服务器和调度器 |
| `packages/contracts` | 共用类型、接口定义、能力声明和语言包 |
| `packages/ui`、`apps/app` | 对话、编排界面和网页应用 |
| `packages/client` | 本机 API 的 TypeScript 客户端 |
| `packages/dsh-daisy-bridge` | DeepSeek Harness 会话的 bridge |

开发检查可运行 `npm run typecheck` 和 `npm test`；`node scripts/ci-test.mjs` 按各平台的挂起标记运行 CI 矩阵。文档检查：`npm run gen:api -- --check`、`npm run gen:i18n -- --check`、`node scripts/gen-cli-docs.mjs --check`。更多资料见[贡献指南](CONTRIBUTING.zh-CN.md)、[命令参考](docs/guide/zh-CN/commands.md)、[OpenAPI](docs/api/openapi.json)、[安全模型](docs/guide/zh-CN/security.md)和[架构决策](docs/adr)。

## 许可证

[Apache License 2.0](LICENSE) · [NOTICE](NOTICE)

Copyright The Daisy Authors.
