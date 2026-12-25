# ADR-174：reviewer 自动只读文件核验

- 日期：2026-12-03
- 状态：已实施
- 相关：ADR-170（独立审核）、ADR-173（持久协作）

## 背景

reviewer 的 `orchestrator_status/report` 已自动放行，但原生 plan/read-only 模式仍会为每次 Bash 文件读取、字节比较和 SHA256 计算请求人工卡片。真实持久 worker 验收中，独立审核因此多次停顿。直接把 reviewer 改成 auto/yolo 或按命令开头放行 Bash，会破坏只读边界或留下 Shell 绕过风险。

QG 工作区把文件放在远端主机，`orchestrator_file_check` 只认可 run 的本地工作区，访问不了 `/home/...` 这类 QG 路径。reviewer 对 QG 的只读核验只能经 QG MCP；但 QG 的只读工具在该角色下仍会为每次调用弹人工卡片，真实审核再次停顿。

## 决定

1. 新增 `orchestrator_file_check`，由 Daisy 服务端直接完成文件存在性、精确 UTF-8 文本、Base64 字节、SHA256、文件大小和尾随换行核验，不为这些操作启动 Shell。
2. 文件检查限制在 run 工作区内，同时校验词法路径和 realpath；工作区外路径、非普通文件和超过 16 MiB 的输入拒绝。返回核验结果，不返回整份文件。
3. 主代理、worker 和 reviewer 都可以在各自 run 内使用该只读工具。reviewer 默认 `reviewVerification=auto`，结构化文件检查、状态和报告自动放行，任意 Bash 仍然询问。
4. 会话设置提供 `auto`（自动只读核验）与 `strict`（严格人工）。strict 只把结构化文件检查也变成人工卡片，不改变原生 plan/read-only 模式，不禁止经人工明确批准的检查。
5. reviewer 提示词优先使用结构化文件检查，避免为常规文件验收使用 Bash。复杂测试和任意命令仍走原权限流程。
6. 不采用正则表达式判断 Bash 是否只读，也不把 reviewer 提升到 auto/yolo。
7. QG 工作区中的 reviewer（`session.orchestration.role=reviewer`、`workspace.kind=qg`、`reviewVerification != strict`）自动放行且只放行 `mcp__qg__qg_probe`、`qg_ls`、`qg_read`、`qg_grep`。QG 服务对 reviewer 本已只读（不注册写/执行工具），实现仍按工具名显式拒绝 `qg_write`/`qg_sh`，并拒绝其他 MCP 服务、Bash、普通工作区和 strict 模式。批准选项只认 `approve_once`/`allow_once`/`accept`。

## 放弃的做法

- 把 reviewer 整体切到自动权限：会允许写文件和副作用命令，不采用。
- 自动批准 `Get-Content`、`wc`、`sha256sum` 等开头的命令：分号、管道、子表达式和重定向可绕过，不采用。
- 允许检查任意本机路径：审核只需 run 工作区产物，不采用。
- 为 QG 打开 qg_sh 或 Bash 的只读判断：Shell 的读取/写入无法可靠区分，会留下绕过写边界的路径，不采用。
- 让 `orchestrator_file_check` 直连 QG 远端路径：该工具的边界是 run 本地工作区，QG 已有专职只读 MCP 工具，不扩大现有工具的范围。

## 后果

- 常见文件存在性、精确内容和哈希验收不再产生人工卡片。
- 复杂测试仍可能需要人工批准，本改动不承诺零审批。
- 旧 reviewer 没有设置字段时按 auto 读取；既有历史报告不变。
- 结构化工具本身仍受角色和 run 归属检查，不能跨 run 或跨工作区读取。
- reviewer 在 QG 工作区的常规只读核验不再产生人工卡片；写和命令在该角色下仍不可自动批准（QG 服务根本不下发），本改动不扩大 reviewer 权限。
- QG 只读边界由服务端工具表和自动批准的名字白名单双重保证：漏改一处也不会放行 `qg_write`/`qg_sh`。

## 验证

- 离线测试覆盖精确匹配、哈希、尾随换行、不匹配、缺失文件、工作区外路径、默认自动权限、strict 人工权限及 Bash 不自动放行。
- 离线测试覆盖 reviewer + QG 四工具自动放行（三种批准选项拼写）、`qg_write`/`qg_sh`/其他 MCP/Bash 不放行、worker/main/local/strict 不放行、缺少批准选项不抛错；原编排权限测试保留。
- 真实 ACP 验收需确认 reviewer 使用 `orchestrator_file_check` 完成核验，且没有为常规文件检查生成 Bash 人工卡片。
