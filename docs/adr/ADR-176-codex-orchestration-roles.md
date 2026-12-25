# ADR-176：Codex 编排角色与工具一致接入

- 日期：2026-12-05
- 状态：已实施
- 相关：ADR-170、ADR-173、ADR-174、ADR-175

## 背景

Codex 已通过原生 App Server 支持订阅登录、模型选择和普通会话，但编排角色选择与服务端只接受 ACP harness。Codex 启动时仅注入 team MCP，缺少 orchestrator 与 QG MCP，因此不能完成与 Kimi 相同的编排流程。

## 决定

1. 在 contracts 统一声明编排角色支持与只读审核配置。Codex 可以担任 main、worker、reviewer；ACP 保持原有能力，未接通的 harness 不自动开放。
2. Codex 通过进程级配置注入现有 team、orchestrator、QG stdio MCP。复用当前会话的工作凭据文件，不更改全局原生配置或登录凭据。sidecar 不注入这些 MCP，visitor 不取得编排能力。
3. 审核身份独立复制。Codex 使用 `sandboxMode=read-only`、`permissionMode=auto`，由原生 `auto_review` 处理工具审批；`never` 会直接拒绝审核所需的 MCP 调用，不能用于审核者。每轮构建 payload 时在权限策略与 bypass 解析之后再次强制审核配置。QG 审核只暴露读取工具，不提供远程写入和 shell。
4. 编排角色说明由中英语言包提供，每轮发送，确保已有会话恢复及消息唤醒时仍能识别角色。
5. ready、blocked、failed、approved、rejected 报告将通知写入主代理的持久 job 队列。通知以 task、attempt、status 标识避免重复入队，不用轮询或外部 headless 执行替代正式编排。
6. 编排 RPC 只能为调用者自己创建运行；dispatch/review 检查任务属于当前 run，避免借另一个 run 的 taskId 越权。

## 理由

原生 Codex 适配已有模型、上下文、恢复和权限能力，不需要转换为 ACP。将角色支持放入 contracts 能让界面与服务端共同使用相同规则。继续沿用持久 worker、独立审核和会话凭据，保留统一任务记录与权限边界。

## 放弃的做法

- 只开放主代理：不能满足 GPT 执行和审核需求。
- 把 Codex 注册成 ACP：重复实现原生能力，且无法直接利用现有 App Server 适配。
- 修改用户全局 MCP 配置或共享管理员凭据：破坏会话权限与轮次凭据边界。
- 审核仅依赖提示词：不能限制本地和 QG 写操作。
- 主代理持续轮询：增加空转，不能保证结束轮次后继续处理审核结果。

## 后果

可以在 Daisy 中分别选择 Codex、Kimi 或其他已支持的身份担任编排角色，三个 GPT 角色保持不同会话。原生 CLI 仍需要安装并登录；模型以该账号返回的原生列表为准。既有数据库结构和 API 路径保持不变，配置与网页构建须在运行实例加载后生效。

## 验证

离线行为测试覆盖三个 Codex 角色、具名 worker 复用、独立审核与退回重试、报告通知、跨 run 拒绝、只读启动保护、进程级 MCP 参数、QG 只读工具和 visitor/sidecar 隔离。真实账号与运行实例的验证单独报告，不能用假 harness 测试代替。
