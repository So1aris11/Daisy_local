# ADR-168：Kimi Code 以 KAP 补充原生 steer 和配额；DeepSeek Harness 开启上下文用量

- 日期：2026-12-02
- 状态：已实施

## 背景

通用 ACP 没有运行中追加和套餐额度的标准方法。Kimi Code 的官方 `kimi web` REST + WebSocket 服务提供这些原生能力，因此只走 ACP 会把 harness 已有的能力隐藏掉。DeepSeek Harness 的能力表则保守地把 `usage_update` 标为不支持，但其 ACP 实现已经会输出该事件。

## 决定

1. Kimi Code 的会话仍由 ACP 创建、恢复和驱动，不另写 Agent 循环。Runner 按 Kimi 配置目录共享一个 `kimi web --no-open --json` 进程，使用启动响应中的回环地址和内存 token 调用 KAP。
2. `/api/v1/oauth/usage` 只映射配额窗口、重置时间和来源；不保存账户标识、邮箱、token 或额外余额。KAP token 只存在 Runner 进程内，请求只接受回环地址，禁止重定向。
3. 纯文本“立即追加”通过同一会话 ID 调用 `/api/v1/sessions/:id/steer`。带 Daisy 原生任务状态的 input 仍走既有队列，不用 KAP 绕过原生追加的幂等、撤回和恢复语义。KAP steer 只表示文本已交给原生会话，不保证打断正在生成的回答。
4. DeepSeek Harness 的 `usage` 声明改为 `native`。通用适配器已经消费 `usage_update`，不需要新增 DeepSeek 专用适配器。
5. 能力声明只在真实 harness 证据后修改。测试替身覆盖字段映射、回环限制和回归；真实模型验证单独记录，不互相替代。

## 放弃的做法

- 用终端按键模拟 steer：无法可靠恢复、审计和判断送达，不采用。
- 为 Kimi 重写一套会话协议：重复 ACP 已覆盖的生命周期，不采用。
- 把 KAP token 放进浏览器、URL 或会话数据库：扩大泄露面，不采用。
- 为了填齐能力表，把 steer 描述成强制中断：与原生语义不符，不采用。

## 后果

- Kimi Code 的 `steer`、`quota` 和 DeepSeek Harness 的 `usage` 可显示为 `native`。
- 一个 Kimi 配置目录会有一个按需启动的 KAP 进程，随 Daisy 的进程树回收。
- 原生任务包的 steer 仍受 ACP 限制，保持排队；后续如要覆盖，需要单独证明关联和完成语义。

## 验证

- 离线行为测试：`tests/kimi-kap.test.ts`、`tests/acp-harnesses.test.ts`；类型检查通过。
- Windows 真实 Kimi Code 2.8.1：返回配额窗口；纯文本 steer 被原会话接受并写入当前轮记录；长回复中未强制中断生成，也未另起一轮回复。
- Windows 真实 DeepSeek Harness 0.2.2-rc.5：返回基线回答并上报 `usage_update`（一次实测为 `used=7338`、`size=1000000`）。
- 两个 harness 在 Daisy 重启后均恢复原会话。未把 fixture 结果当作真实 harness 验证。
