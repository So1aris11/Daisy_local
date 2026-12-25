# Daisy 工作约定（给贡献者和编程 agent）

在这个仓库里改代码的人和 AI 编程 agent 都按这里办。开发环境、测试命令、提交格式见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)（English: [CONTRIBUTING.md](CONTRIBUTING.md)）；产品怎么用见 [用户指南](docs/guide/README.md)；设计为什么这样定，见 [docs/adr](docs/adr/) 里的架构决策记录（ADR）；本机接口的契约以 `packages/contracts/src/api/` 为准，生成的本机接口文档在 [docs/api/local-api.md](docs/api/local-api.md)。

## 改动

- 产品名和命令名只从 `packages/contracts/src/names.ts` 取；界面、日志、帮助文字不直接写产品名。
- 给人看的文字和给模型的提示词只写在语言包里（`packages/contracts/locales/<语言>/`，见 ADR-159）：源代码只写键，`en` 和 `zh-CN` 两边一起加，`npm run gen:i18n`；还没转换的文件记在 `tests/i18n-pending.json`，只减不增。
- 界面接入只经 `@daisy-ai/client` 和 `@daisy-ai/contracts`，不依赖某一家 harness 的原始协议。
- 本机接口只有一份定义（`packages/contracts/src/api/`）。改了接口要重新生成 `docs/api`（`npm run gen:api`），每条接口都经集中的路由表和访问检查。
- 数据库结构的改动在 `packages/daisy/src/store/schema.ts` 里追加一步迁移，不改已有的步骤。
- 核心代码不提任何插件；插件只经 `@daisy-ai/daisy/plugin` 接入。
- 改名要兼容旧名：先读新名，没有再读旧名并提示改名；已有的数据和工作区照旧能用。
- 运行中的一轮不能因为网页关掉而中止；重放不能重复产生工具的副作用。

## 本地版边界

- 这是 Daisy 的本地完整版：唯一的监听是本机面 `127.0.0.1`，AI 的工作凭据是只存在内存里的每轮不透明随机值，不生成 `keys/identity-key.json`，不签发或接受 JWT。
- 不要把已移除的系统加回来：QG 远程工作区与 `qg_*` MCP、A2A/公开 agent/联系人/名片/调用授权/`daisy-mcp`、`daisy-relay`/外部面/TLS、手机与设备配对、Trinity 团队模式/团队 MCP、外部签发方、私有导出流水线。旧的远程接口保持 404。
- 测试不得依赖已移除的脚本或 fixture；`tests/local-edition.test.ts` 钉住上面这些保证。

## 测试与验证

- 改行为，先写说明这个行为的测试；权限、认证、协议的改动必须有行为测试。
- 测试不联网、不用真实的 harness 登录或额度，用 `tests/fixtures/` 里的假程序。
- 提交前跑本地关口（命令见 CONTRIBUTING.zh-CN.md）：`npm run typecheck`、`npm run gen:api -- --check`、`npm run gen:i18n -- --check`、`node scripts/gen-cli-docs.mjs --check`、`node scripts/ci-test.mjs`。某个系统上暂时不支持的测试记在 `tests/platform-pending.json`，条目只减不增。
- 文档与指南要反映本地版的实际能力；已移除系统的提到只能出现在“已移除/差异”说明里，不能作为功能宣传或给出失效的链接/脚本名。
- 用假程序做的测试和真实 harness / 真机上的验证要分开报告，不能拿前者冒充后者。

## 安全

- 不改动机器上已有的 harness 凭据、别的仓库或系统设置。
- 不提交数据目录（`.data/`）、账号凭据、附件或工作区内容；日志、错误信息、测试、文档里不出现凭据、令牌、PIN。
- 安全问题按 [SECURITY.md](SECURITY.md) 私下报告。

## 读 ADR 时

- 有设计决定的改动写一份 ADR（`docs/adr/ADR-<编号>-<名字>.md`）：背景、决定、理由、放弃的做法、后果。
- ADR 里的 `P1-03`、`P4-02` 之类是 Daisy 重写时各个工作包的编号，`审查 H-1`、`M-2` 之类是那个工作包安全审查意见的编号；它们只是标签，说明这条决定从哪一步来。ADR 编号不连续的地方是没有公开的内部记录。
