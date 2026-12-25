# ADR-169：以独立 DSH bundle 暴露权限、fork、compact 和 steer

- 日期：2026-12-02
- 状态：已实施

## 背景

DeepSeek Harness 的 ACP 已覆盖会话、模型配置、审批和 usage，但权限预设、fork、compact 和运行中 steer 没有暴露在通用 ACP 接口上。原生实现已经存在，不能把这些能力长期标为缺失，也不能通过修改 `app.asar` 或终端按键补齐。

## 决定

1. 新增独立 `@daisy-ai/dsh-bridge` bundle，只依赖 Cordis `ctx` 和 Node 内置模块，在专用 `daisy` DSH profile 中与 ACP 同进程加载。默认 `acp`、`desktop` 和 `headless` profile 不变。
2. 每个 Daisy 会话使用独立 token 和发现文件。bridge HTTP 只监听 `127.0.0.1`，发现文件位于 Daisy 数据目录，token 不写进发现文件或会话内容。
3. 权限切换映射到 `permissionPresets.set`，steer 映射到原生 `agent.steer`，compact 映射到 `compaction.compactNow`。带 Daisy 原生任务状态的 input 仍走原队列。
4. fork 不直接返回 `SessionStore.fork()` 的 live 对象。ACP 拒绝 resume 带 `parentSession` 的 Session，因此 bridge 保留 fork seed 和 inherited cut，经过 `sessionPersistence.create → append → flush → close` 写成新的根会话。原会话ID在 ACP 启动后登记，供 fork 操作找到原 bridge。
5. 通用适配器继续负责对话、恢复和 usage；Daisy 只在对应能力点调用 bridge，不复制 DSH Agent 循环。

## 放弃的做法

- 修改 Harness 安装包：升级即失效且难以审查，不采用。
- 用文件发现信息携带 token：本地其他读取者会获得调用权，不采用。
- 只 detach `SessionStore.fork()` 的对象：ACP 仍拒绝带 `parentSession` 的会话，不采用。
- 用 `sessions.create/flush` 代替持久化 writer：没有注册 JSONL writer，文件不会生成，不采用。

## 后果

- DSH 的权限预设、fork、compact、usage 和纯文本 steer 可如实声明为原生能力；权限模式仍按 ACP 通用策略在下一轮应用。
- fork 子会话保留历史且能正常 resume。bridge 的发现文件在进程退出时删除，过期文件需要在连接失败时重新等待或清理。
- 用户提问和后台任务管理不属于本次声明范围，仍不模拟。

## 验证

- 离线行为测试：`tests/dsh-bridge.test.ts`、bridge fork 的离线行为用例、`tests/acp-harnesses.test.ts`；类型检查通过。
- Windows 真实 DSH 0.2.2-rc.5：权限预设、compact、fork 后子会话恢复、steer 均通过；steer 实测回复 `DSH_STEER_OK`。
- 调试中确认并修正了：profile 参数转发、内部包 import、会话环境键、HTTP effect 生命周期、AbortSignal、fork 的 writer 注册和根会话元数据。上述问题均有对应实现约束，不视为 harness 原生能力缺失。
