# ADR-171：任务级三档权限与工作区—任务—会话层级

- 日期：2026-12-01
- 状态：已实施
- 相关：ADR-159（语言包）、ADR-163（网页本人确认）、ADR-169（DSH bridge）、ADR-170（独立审核）

## 背景

真实编排中，主代理的每个控制调用、worker 的文件操作和 reviewer 的报告都会生成人工审批，导致自动链路频繁停顿。左栏又平铺每个 worker/reviewer，任务一多就无法辨认。身份档的 `/permissions` 会改变使用同一身份的所有会话，不能直接承担单任务授权。

DSH 安装附带实验性 Auto review，但默认 profile 不包含它；它逐调用审查、额外消耗模型额度，放行后以 Full access 执行，不能把它描述成文件沙箱。

## 决定

1. 统一用户档位为 `ask`（始终询问）、`auto`（必要时询问/自动审查）、`bypass`（完全自动）。映射到原生设置：Kimi `default/auto/yolo`，DSH `workspace-write/auto/danger-full-access`，Claude `manual/auto/bypassPermissions`，Codex `on-request/auto/never`，Codex 另带 workspace 或 danger 沙箱。
2. `Session.settings.permissionPolicy` 是单会话覆盖，Runner 在每次派发前应用到 profile 副本；身份档和其他会话不变。外部任务的原生权限选择仍优先。切到 bypass 继续使用现有本人确认、私有会话和外部会话限制。
3. 新编排 run 默认让主代理和 worker 使用 `auto`，reviewer 仍为只读/plan。主代理只有在 auto/bypass 时才自动执行角色允许的编排控制工具；worker/reviewer 只自动放行 `orchestrator_report`，其他工具仍走原生审批。
4. DSH Auto review 只加入专用 `daisy` profile，版本必须与当前 harness 完全一致；不改 `app.asar`。UI 只显示该 harness 声明支持的档位。三档选择直接位于会话设置首层，`/permissions` 保留为同一设置的命令入口；reviewer 只读/plan 固定显示但不可提升。
5. 左栏使用派生的 `WorkItemView`：一个编排 run 是一个任务；同一工作区里相同外部 `Session.task.id` 也归为一个任务；其余旧会话是单会话任务。session 自带的编排归属优先，run 表用于兼容旧数据。旧 run 记录的主会话已删除时，入口回退到现存主角色或 worker，避免把有效成员历史变成坏链接。
6. 任务默认只占一行，展开后才显示 main、worker、reviewer、subagent。标题和右侧箭头都能切换展开状态；当前选中不强制展开，用户的收起选择优先。状态按 waiting、running、queued、error 聚合，通知也按任务聚合；归档、搜索和折叠 rail 使用同一任务模型。
7. 右栏仍负责当前 run 的 Tasks / Reports / Files。普通会话没有编排右栏，但可作为单会话任务存在。

## 放弃的做法

- 用 PIN 代替每次工具审批：PIN 是主人本人和对外授权机制，不是权限档位，不采用。
- 直接改身份档来给一个任务提速：会影响其他会话，不采用。
- 把 reviewer 的只读模式换成完全自动：会破坏审核边界，不采用。
- 直接照搬 Agent HUD 的日期列表或项目筛选：不能表达 Daisy 的任务成员和审核角色，不采用；只借鉴三栏与聚合展示。
- 为当前归组新增数据库表：现有 session/run/task 关系已经足够，派生模型保持旧数据兼容，不采用。

## 后果

- 主代理和工作代理的常规操作不再要求逐项人工确认；高风险操作仍可升级给人。Auto review 的误判和额外 token 是明确代价。
- 所有角色保留独立会话和原生权限记录。编排控制自动放行只认角色和工具名，不认 Bash、写文件等一般操作。
- 旧会话无需迁移即可归组；当前派生模型不包含 harness 未上报的隐藏子代理。
- 任务状态是成员会话的展示聚合，不改变原生命令、审批和队列的所有权。

## 验证

- 离线测试覆盖四家 harness 的三档映射、Runner 覆盖、身份档不变、编排控制与报告的角色边界、run/外部 task/旧会话归组、角色顺序、搜索和归档。
- Windows 真实 DSH 0.2.2-rc.5：专用 profile 启用同版本 Auto review 后，创建、读取并字节核对 `DSH_AUTO_REVIEW_OK` 文件，未产生待人工批准的权限卡片。
- 浏览器实际检查工作区分组、任务展开、主/worker/reviewer 跳转、右侧 run 面板和三档选择器；真实 DSH auto 会话正确显示“必要时询问”。
- Windows 真实自动编排 run `1e565daa-0aea-4de2-8467-a39929acccf1`：主 Kimi 创建/派单/送审/完成、DSH 执行并提交 ready、独立 Kimi 提交 approved，最终 run=completed。只有 reviewer 的只读 Bash 字节检查由主人批准一次；报告和其他控制调用自动完成，三个会话最终均无待审批卡片。
- Windows 真实并行编排 run `6cb1fee9-a71f-43e8-8e26-d384a5da2fa0`：同一主代理同时管理两个不同的 DSH worker（`8a7416c3-7fed-4703-89c1-9df2e7a3232e`、`aaeafe98-494d-4795-bd4e-3bc6e5fc3e3f`）；两个任务分别经独立 Kimi reviewer 批准，最终两个 task 均为 approved、run=completed。
