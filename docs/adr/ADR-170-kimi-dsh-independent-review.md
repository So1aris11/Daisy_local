# ADR-170：Kimi 主代理、DSH 执行与独立 Kimi 审核的三栏编排

- 日期：2026-12-01
- 状态：已实施
- 相关：ADR-159（语言包）、ADR-168（Kimi KAP）、ADR-169（DSH bridge）

## 背景

跨 harness 协作需要把“执行代理声称完成”和“独立审核通过”分开。普通子代理由主代理控制并汇总，不能充分保证审核独立；但另开一条没有归属的审核对话又会让用户失去任务上下文。还需要在不复制各家 Agent 循环的前提下，保留报告、打回重试和审计记录。

## 决定

1. 主代理必须是主人拥有的 Kimi 会话。编排服务为它创建独立 Kimi reviewer 会话和只读/plan 身份档；reviewer 与主代理、DSH worker 都是不同会话，但共享同一工作区。
2. 任务状态依次为 `pending → running → ready → reviewing → approved/rejected`。worker 只能提交 `progress/ready/blocked/failed`，reviewer 只能提交 `approved/rejected`；主代理负责创建、派发、送审和完成。打回后复用原 DSH worker 会话，并带上最近一次的审核意见。
3. 每个 ACP 会话获得独立编排 MCP 入口，经既有 AI 凭据调用本机 RPC。服务端按会话身份限制工具行为，审核会话不能成为新的主代理，worker 不能自行审核。
4. 网页采用“会话｜对话｜编排”三栏。右栏仅在当前会话属于某个 run 时出现，提供 Tasks、Reports、Files 三个页签，并可跳到主代理、worker 或 reviewer 的会话；普通会话和窄屏不保留空白栏。宿主已有的 `sessionAside` 仍优先。
5. 给模型和给用户看的编排文字都放在中英文语言包。右栏只读，不为网页增加绕过主代理的状态变更通道。

## 放弃的做法

- 用主代理的普通子代理代替独立 reviewer：身份、权限和记录受主代理控制，审核独立性较弱。
- reviewer 直接复述 worker 结论：提示词要求独立读取产物和证据，报告记录分别保存。
- 为每个角色各放一列完整对话：窄屏难以使用，也不符合既有会话导航；采用当前对话加右侧编排详情。
- 在网页直接调用 AI 专用 RPC 来改变任务状态：绕过主代理的职责边界，不采用。

## 后果

- 数据库追加 run、task、report 三张表；原会话和工作区数据保持兼容。
- reviewer 是独立私有会话，会出现在会话列表，并在右栏标明其归属；它的完整记录可用于审计和恢复。
- 编排工具仍受 harness 的权限确认与 Daisy PIN 规则约束。右栏不代替审批界面。
- 主代理一轮结束后，worker/reviewer 可以继续运行；主代理可在后续轮次查询并推进，不要求页面保持打开。

## 验证

- 离线测试覆盖角色边界、ready 后送审、rejected 后原会话重试、完成条件、MCP 错误传递、右栏会话归属、进度和文件去重、中英文语言包。
- Windows 真实 Kimi Code + DeepSeek Harness：run `04b0b6b4-c83c-4b09-a633-1655af1e9def` 完成；主 Kimi 实际调用创建、派单、状态、送审和完成工具，DSH 写入并校验证明文件后提交 ready，独立 Kimi 读取字节和哈希后提交 approved。
- 浏览器实际检查三栏、Tasks/Reports/Files、审核会话跳转及普通会话无空白右栏；类型检查、API 契约检查和 Web 构建通过。
