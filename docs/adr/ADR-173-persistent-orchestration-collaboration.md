# ADR-173：持久 worker 池与异步编排消息

- 日期：2026-12-03
- 状态：已实施
- 相关：ADR-169（DSH bridge）、ADR-170（独立审核）、ADR-171（权限与任务归组）

## 背景

Daisy 已能由主代理并行创建多个 worker 并交独立 reviewer 验收，但每次新任务默认创建新会话，无法让小任务连续复用同一执行上下文，也没有主代理与 worker、worker 之间的正式沟通渠道。一次 QG 改造中，主代理因编排 MCP 的通用错误改用外部 `dsh-run.js` headless 进程，导致 Daisy 的 run、侧栏、权限和审核均看不到实际执行者。

DSH Agent Team 提供持久 teammate、inbox 和共享任务板，但其当前实现是单进程、共享 checkout，不提供 Daisy 所需的跨 harness、独立审核和 run 归组，不能直接替代现有编排。

## 决定

1. 一个 run 内可以登记具名持久 worker。`orchestrator_worker_ensure` 以 `run_id + name` 唯一确定 worker，保存独立 Daisy 会话、agent、profile 和持续 instructions。
2. `orchestrator_task_create` 接受可选 `workerName`。同名任务复用同一会话，每次派单仍生成独立 task、attempt、验收报告；不传名字时保留原来的每任务独立 worker 行为。重试继续复用原会话。
3. 第一阶段只允许 run 内复用，不跨 run 共享 worker。一个会话仍只有一个 `session.orchestration.runId`，避免归属、权限和审核边界混乱。
4. 主代理和 run 内 worker（包括旧版非具名 worker）可用 `orchestrator_message_send` 向主代理或具名 worker 发送异步消息。消息写入 run 历史，并通过 Daisy 原 job/队列投递到目标会话；目标正在工作时排队，空闲时启动新轮次。reviewer 不参与执行讨论，只能读取状态并提交独立审核报告。
5. `orchestrator_workers` 提供成员目录，`orchestrator_status` 对主代理、run 内 worker 和 reviewer 开放同一状态视图，供协调与独立核验。自动权限遵循角色：主代理可管理成员、任务和消息，worker 可读成员/状态并通信，reviewer 只能读状态和报告。
6. 右侧编排面板显示持久成员及其名字；左栏继续按 run 聚合所有会话。
7. 编排 MCP 保留具体、可操作的错误原因，遮蔽凭据，并引导主代理先用 `orchestrator_status` 恢复，不把外部 headless 当作降级路径。
8. Daisy 正式编排不依赖 Herdr 或 `dsh-run.js`。是否删除这些外部工具属于独立迁移和清理决定，不在本改动中执行。

## 放弃的做法

- 直接嵌入 DSH Agent Team：会引入单进程、共享 checkout 和另一套 roster/task 语义，不采用；只借鉴持久成员和异步沟通。
- 默认所有任务共享一个 worker：会破坏原有隔离假设，不采用；复用必须由主代理按名字显式选择。
- 跨 run 任意复用 worker：一个会话无法同时表达多个 run 的归属和审核边界，不采用。
- 允许 reviewer 加入执行消息：会混淆独立审核与执行讨论，不采用。
- 用同步等待回复实现消息：会阻塞其他并行任务，不采用；消息是 Daisy 持久队列中的异步输入。

## 后果

- 小任务可以保留 worker 的上下文和持续 instructions，减少冷启动及重复说明。
- 同一 worker 同时收到多个任务时，任务记录可以并行存在，但会话内轮次仍遵守 Daisy 队列顺序，不承诺同一原生会话的真正并行执行。
- 消息到达表示进入目标 Daisy 队列，不表示模型已阅读或处理。调用方需要继续工作或通过状态/后续消息协调。
- 旧 run 没有成员或消息记录时按空数组展示，旧任务行为不变。
- 结构迁移只追加 worker、message 表和 task 的可选 `worker_name`，不改写旧数据。
- 外部 headless 仍可由用户手工使用，但不再是 Daisy 编排错误或成员沟通的推荐降级方式。
- `herdr-tools/ORCHESTRATION.md` 仍记录独立的 QG/`hc` 工作流，因此本改动不删除整个 Herdr 工具目录；移除的只是 Daisy 对 `dsh-run` 的依赖。

## 验证

- 离线行为测试覆盖具名创建与复用、持续 instructions、两任务同一 worker、主/worker/worker 消息、投递文本、成员目录、状态读取和 reviewer 越权拒绝。
- 既有编排、并行 worker、权限、MCP 和 schema 兼容测试用于确认旧流程不变。
- 真实 ACP run `4cf1af76-fb0c-4115-9988-bf464498fcda`：Kimi 主代理创建具名 DSH `proof`，两个连续小任务复用同一会话 `2ee14bae-04af-44e8-9b76-e95ecbd56a34`，主/worker 正式消息 5 条，两个任务均由独立 Kimi reviewer 通过只读状态和字节核验后 approved，最终 run=completed。审核恢复过程中保留 Daisy 历史并新建原生 ACP 会话；恢复脚本重复发送完成指令的冲突不影响最终状态。
