# Daisy 架构决策记录 / Architecture decision records

这里是本地版保留的 ADR。历史 ADR 记录了各项设计当时的决定与取舍；部分早期 ADR 写于本地版裁剪之前，提到已经移除的功能（例如 QG 远程工作区、外部面、中转、签发令牌）。**与本地版现状冲突的以代码、[安全模型](../guide/zh-CN/security.md)、[本机集成](../guide/zh-CN/integrations.md)和用户指南为准。** 专门讲已移除系统的 ADR 和私有导出流水线的 ADR 已随功能一起删除。

These are the ADRs kept for the local edition. Some early ones were written before the local-only cut and mention removed features (QG remote workspaces, the outside face, relays, signed tokens). **Where they conflict with the current code, the [security model](../guide/en/security.md), [local integrations](../guide/en/integrations.md) and the user guide, those win.** ADRs devoted to removed systems and to the private export pipeline were deleted with them.

| ADR | 标题 / Title |
| --- | --- |
| [ADR-102-data-dir-and-ports](ADR-102-data-dir-and-ports.md) | ADR-102：数据目录与端口 |
| [ADR-103-layout-and-packages](ADR-103-layout-and-packages.md) | ADR-103：合并之后的目录与包结构 |
| [ADR-104-update-and-restart](ADR-104-update-and-restart.md) | ADR-104：更新与重启时怎么对待正在运行的会话 |
| [ADR-105-naming](ADR-105-naming.md) | ADR-105：名字收尾——包名、仓库名、npm 前缀 |
| [ADR-106-one-process](ADR-106-one-process.md) | ADR-106：合并成一个进程——Runner 的调用改为进程内接口，更新与重启等空闲 |
| [ADR-107-api-definitions](ADR-107-api-definitions.md) | ADR-107：本机接口的定义只有一份——服务端路由、命令行元数据、接口文档、客户端类型都从它来 |
| [ADR-108-storage](ADR-108-storage.md) | ADR-108：存储——一个数据库文件、结构版本、升级前备份与退回 |
| [ADR-110-single-owner-local-auth](ADR-110-single-owner-local-auth.md) | ADR-110：单主人与本机认证——三种身份、一处检查、两个入口面 |
| [ADR-111-audit-trace-redaction](ADR-111-audit-trace-redaction.md) | ADR-111：审计、链路号与脱敏——一处记、一个号、一层滤 |
| [ADR-112-command-line-and-install](ADR-112-command-line-and-install.md) | ADR-112：`daisy` 命令行与 Linux 上的安装、自启、卸载 |
| [ADR-114-event-outlet](ADR-114-event-outlet.md) | ADR-114：事件出口——同一事务写待发表，按序号读 |
| [ADR-130-generic-acp-adapter](ADR-130-generic-acp-adapter.md) | ADR-130：通用 ACP 适配器——接入一个会说 ACP 的 harness 等于加一条配置 |
| [ADR-131-capability-declaration](ADR-131-capability-declaration.md) | ADR-131：能力声明贯通——统一能力清单按 harness、按 CLI 版本声明，服务端、界面、命令行按声明办事 |
| [ADR-133-claude-auth-preflight](ADR-133-claude-auth-preflight.md) | ADR-133：Claude 订阅登录检查说清是哪里不对（真机检查发现的问题） |
| [ADR-140-macos](ADR-140-macos.md) | ADR-140：macOS 完整支持（P5-04）——进程管理、登录时自启（launchd）、终端、数据目录，清零“尚未支持” |
| [ADR-141-windows](ADR-141-windows.md) | ADR-141：Windows 原生支持（P5-05）——作业对象收进程树、ConPTY 终端、当前用户启动项、ACL 版“只有你能读”、不经 shell 找命令行 |
| [ADR-145-install-and-update](ADR-145-install-and-update.md) | ADR-145：安装与更新（P5-06）——npm 安装的 Daisy 自己更新：先备份、等空闲、试运行、失败退回；卸载不留进程和自启动项 |
| [ADR-151-remove-dead-code](ADR-151-remove-dead-code.md) | ADR-151：开源前删掉已死和已被取代的代码（P6-01）——阶段 4 参考目录、旧部署、git 检出自动更新、Expo 原生应用与 APK 下载 |
| [ADR-152-neutral-contract-values](ADR-152-neutral-contract-values.md) | ADR-152：契约里带旧产品名的取值改成中性写法（P6-02）——能力取值 `fallback`、Daisy 调度器的「后台」条目；写新读旧 |
| [ADR-153-rename-harbor-runtime-names](ADR-153-rename-harbor-runtime-names.md) | ADR-153：环境变量和磁盘 / 运行时名字从 harbor 改成 daisy，旧名字照样能用（P6-03） |
| [ADR-154-model-facing-names](ADR-154-model-facing-names.md) | ADR-154：模型读到的名字从 Harbor 改成 Daisy（P6-04）——提示词与标记、工具名 `daisy`、本机时区；写新读旧，旧对话照旧能用工具 |
| [ADR-155-rename-harbor-identifiers](ADR-155-rename-harbor-identifiers.md) | ADR-155：代码里的标识符和不落盘的名字从 Harbor 改成 Daisy；旧名字只留在兼容需要的地方，有清单和守卫测试（P6-05） |
| [ADR-156-start-settings-in-runner-json](ADR-156-start-settings-in-runner-json.md) | ADR-156：开机自启也生效的启动设置写在 runner.json；坏的 ACP harness 文件不再让一切起不来（P6-11） |
| [ADR-157-generic-callback-jobs](ADR-157-generic-callback-jobs.md) | ADR-157：核心只认外部回调的通用格式，类别和编号的样子归插件（P6-12） |
| [ADR-159-language-packs](ADR-159-language-packs.md) | ADR-159：语言包——界面、命令行、接口提示、提示词和文档都按主人选的语言显示（P6-20） |
| [ADR-160-plugin-package-names](ADR-160-plugin-package-names.md) | ADR-160：插件可以是主人写出的任意 npm 包；短名照旧（P6-16） |
| [ADR-161-codex-host-config-model](ADR-161-codex-host-config-model.md) | ADR-161：主机 Codex 配置里账号用不了的模型；模型被拒时的出路（P6-17） |
| [ADR-168-kimi-kap-and-deepseek-usage](ADR-168-kimi-kap-and-deepseek-usage.md) | ADR-168：Kimi Code 以 KAP 补充原生 steer 和配额；DeepSeek Harness 开启上下文用量 |
| [ADR-169-deepseek-native-bridge](ADR-169-deepseek-native-bridge.md) | ADR-169：以独立 DSH bundle 暴露权限、fork、compact 和 steer |
| [ADR-170-kimi-dsh-independent-review](ADR-170-kimi-dsh-independent-review.md) | ADR-170：Kimi 主代理、DSH 执行与独立 Kimi 审核的三栏编排 |
| [ADR-171-task-permissions-and-work-items](ADR-171-task-permissions-and-work-items.md) | ADR-171：任务级三档权限与工作区—任务—会话层级 |
| [ADR-172-project-workbench-and-role-choice](ADR-172-project-workbench-and-role-choice.md) | ADR-172：项目工作台、可选角色身份与双主题 |
| [ADR-173-persistent-orchestration-collaboration](ADR-173-persistent-orchestration-collaboration.md) | ADR-173：持久 worker 池与异步编排消息 |
| [ADR-174-reviewer-readonly-file-checks](ADR-174-reviewer-readonly-file-checks.md) | ADR-174：reviewer 自动只读文件核验 |
| [ADR-175-role-based-orchestration-routing](ADR-175-role-based-orchestration-routing.md) | ADR-175：职责型 worker roster 与显式路由 |
| [ADR-176-codex-orchestration-roles](ADR-176-codex-orchestration-roles.md) | ADR-176：Codex 编排角色与工具一致接入 |
| [ADR-177-orchestration-report-disclosure](ADR-177-orchestration-report-disclosure.md) | ADR-177：代理报告来源与两层展开 |
| [ADR-178-deepseek-context-window-occupancy](ADR-178-deepseek-context-window-occupancy.md) | ADR-178：DeepSeek 显示模型窗口占用 |
| [ADR-179-private-session-bypass-save](ADR-179-private-session-bypass-save.md) | ADR-179：私有会话可保存完全自动权限 |
| [ADR-180-host-scheduled-orchestration](ADR-180-host-scheduled-orchestration.md) | ADR-180：宿主调度的任务池、执行版本与协作收件箱 |
| [ADR-181-persistent-project-orchestration](ADR-181-persistent-project-orchestration.md) | ADR-181：长期项目编排与空闲接单 |
| [ADR-182-orchestration-report-submission](ADR-182-orchestration-report-submission.md) | ADR-182：报告提交约束、任务收件箱与拒绝诊断 |
| [ADR-183-codex-mcp-tool-approval](ADR-183-codex-mcp-tool-approval.md) | ADR-183：识别 Codex MCP 工具授权请求 |
| [ADR-184-bounded-worker-allocation](ADR-184-bounded-worker-allocation.md) | ADR-184 宿主按任务要求准备执行代理 |
| [ADR-185-independent-verification](ADR-185-independent-verification.md) | ADR-185 独立验证审核 |
| [ADR-186-harness-upgrades](ADR-186-harness-upgrades.md) | ADR-186 Windows Codex 自动发现与 DSH 0.3 兼容 |
| [ADR-187-codex-goals](ADR-187-codex-goals.md) | ADR-187 — Native Codex goals in owner chats |
| [ADR-189-review-assignment-and-failure-wakes](ADR-189-review-assignment-and-failure-wakes.md) | ADR-189 — Bind independent review calls and failed submissions to their jobs |
| [ADR-190-optional-project-review](ADR-190-optional-project-review.md) | ADR-190 — Project review defaults and direct delivery |
| [ADR-191-orchestration-task-groups](ADR-191-orchestration-task-groups.md) | ADR-191 · 编排栏按任务进度分组 |
| [ADR-192-scoped-work-and-review-corrections](ADR-192-scoped-work-and-review-corrections.md) | ADR-192 分阶段派单和局部补验 |
| [ADR-193-profile-new-work-visibility](ADR-193-profile-new-work-visibility.md) | ADR-193 新建工作时隐藏指定身份档 |
| [ADR-194-review-pool-and-shared-inputs](ADR-194-review-pool-and-shared-inputs.md) | ADR-194 · 项目审核并发、共用输入和逐项处置 |
| [ADR-195-adaptive-review](ADR-195-adaptive-review.md) | ADR-195 · 按需核验与独立恢复审核 |
| [ADR-197-ordinary-review](ADR-197-ordinary-review.md) | ADR-197 普通审核以必要验收条件为准 |
| [ADR-198-review-side-questions](ADR-198-review-side-questions.md) | ADR-198 审核在当前轮次询问本次交付 |
| [ADR-199-main-acceptance](ADR-199-main-acceptance.md) | ADR-199 主代理验收与按任务授权 |
| [ADR-201-review-question-approval](ADR-201-review-question-approval.md) | ADR-201 审核侧聊沿用审核会话的核验设置 |
