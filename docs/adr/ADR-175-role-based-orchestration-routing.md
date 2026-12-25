# ADR-175：职责型 worker roster 与显式路由

- 日期：2026-12-03
- 状态：已实施
- 相关：ADR-170（独立审核）、ADR-173（持久协作）、ADR-174（自动只读核验）

## 背景

Daisy 的 `workerName` 已能复用会话，但 roster 只有名字和长期 instructions，主代理看不到成员职责、工作树、当前任务和最近经验，省略该参数时仍不断新建会话。Kimi Code 的普通子代理按任务形状调度并支持恢复，DSH Agent Team 则有持久 roster、owner 和点对点消息。本决定结合两者，避免“固定一个 worker”和“每个任务都新建”两个极端。

## 决定

1. worker 以稳定职责命名，例如 `qg-transport`、`qg-ui`，而不是以一次性任务命名。worker 记录 responsibilities、capabilities、worktree_path、最近 ready 摘要和退休状态；同名 ensure 更新元数据但保留原会话。
2. Roster 由现有任务和报告派生当前任务、最近五项任务、最近文件、排队数和 idle/running/queued/offline/retired 状态，不重复存任务历史，也不额外调用模型总结。
3. `orchestrator_task_create` 支持 `routingMode=reuse/new`、`routingReason`、`worktreePath` 和 `executionMode=queue/parallel`。省略时按旧行为推断，有 workerName 即 reuse，否则 new，并返回路由提示。
4. 主代理负责最终路由：相关串行任务优先复用；职责、工作树或权限不同，以及需要真正并行时新建；很小的任务由主代理直接完成。Daisy 不自动选择 worker。
5. 服务端只强制硬边界：同 run、非退休、工作树一致、同一会话不能在已有运行任务时声明真正并行。queue 允许任务并存，但明确按 Daisy 队列串行执行。
6. 重试沿用原 task/worker，不重新路由。reviewer 仍是独立角色，不进入执行 worker 池。
7. V24 只追加字段，保留 QG 已占用的 V23。旧 run 和未传路由字段的调用保持兼容。
8. UI 展示职责、工作树、当前任务、排队数、最近摘要和每个任务的路由理由，便于人和主代理审查分配是否合理。

## 放弃的做法

- 固定一个项目只用一个 worker：职责混杂、真正并行和权限隔离都受限，不采用。
- Daisy 自动推断并选择 worker：职责判断需要主代理理解任务，不采用。
- 默认所有相关任务都真正并行于同一原生会话：当前会话仍按队列执行，不采用；并行需求必须新建。
- 为路由生成额外模型摘要：会增加 token 和状态延迟，不采用；直接复用 ready 报告摘要。
- 在 V23 修改 QG 已定义的结构：路由改用 V24 追加，不采用。

## 后果

- 相关任务能保留项目理解，减少重复探索，但主代理必须查看 roster 并显式选择，不能保证所有新项目自动复用。
- 同一 worker 可有多项任务记录，原生会话仍按队列执行。
- 职责和能力标签用于路由，不是权限边界；真正的权限仍由 profile 和会话策略决定。
- 本决定不做上下文预算、自动压缩、跨 run 复用或自动路由。

## 验证

- 离线覆盖同名元数据更新、相关任务复用、不同职责新建、工作树不匹配、并行拒绝、退休拒绝、Roster 摘要和旧流程兼容。
- 真实 ACP run `2b82d882-0401-4cbc-9021-b835b5190f19`：`proof-writer` 连续完成 A/B 两个相关任务并保持同一会话，`independent-proof` 以新会话完成 C；routingMode 分别为 reuse/reuse/new，三项均经独立 Kimi 审核通过，run=completed。随后同名 ensure 为 independent-proof 补齐职责，session_id 不变，验证元数据更新不会重建会话。
