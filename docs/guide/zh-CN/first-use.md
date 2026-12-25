# 第一次使用

[English](../en/first-use.md)

先按 [安装](install.md) 装好 `daisy`。下面五步走完，就有了第一轮对话。每条命令都有 `--help`。

> 网页、命令行和给 AI 的提示词有中文（简体）和英文两种。Daisy 跟随系统的语言；要切换，见 [语言](install.md#语言)。

首次使用可运行 `daisy setup`。它会启动服务，首次设置时提示输入两次 PIN，检查已有的 AI 登录，然后打开本机网页。通过 SSH 使用时，终端会给出链接和端口转发说明。需要跳过自启时用 `daisy setup --no-autostart`。下面列出各步对应的命令。

## 1. 启动

```sh
daisy start
```

Daisy 在后台运行，打印这台电脑上的连接的地址（`http://127.0.0.1:<端口>`）、进程号、数据目录和日志位置。已经在运行时只说明一下。

macOS 上建议先 `daisy autostart on`，再 `daisy start`（原因见 [安装 › 开机自启](install.md#开机自启)）。

## 2. 设一个 PIN

```sh
daisy pin set
```

- 至少 6 位，可以是纯数字。输入时不显示，要输两次。
- **没设 PIN 之前，Daisy 不启动任何 AI 轮次。** `daisy status` 和网页会一直提醒。
- PIN 守着这台电脑的访问设置：修改网页口令模式和更新来源。AI 不能替你输入；命令行和网页做这些修改时都要带一次新的 PIN 授权。
- Daisy 只保存 PIN 的校验值。连续输错 5 次锁 15 分钟，之后逐轮加长，最长 24 小时。
- 忘了 PIN：在这台机器上 `daisy pin reset --confirm`，输两遍新 PIN，再在屏幕上弹出的系统密码窗口里输这台电脑的密码（系统没法弹窗时要等 72 小时，除非取消）。重置会清掉所有未用的 PIN 授权并替换校验值；已有的本机凭据不受影响。见 [安全模型](security.md)。

## 3. 打开本地网页

```sh
daisy open
```

它向 Daisy 要一个一次性口令（10 分钟内有效、只能用一次），在浏览器里打开带口令的链接。没有图形界面时把链接打印出来。

**经 SSH 登录服务器时**，链接只在那台机器本机能打开。在自己电脑上建一条隧道，再打开打印出来的链接：

```sh
ssh -N -L <端口>:127.0.0.1:<端口> <服务器>
```

本地版没有“从别的机器直接打开”的选项：只监听 `127.0.0.1`。请用上面的 SSH 隧道，或直接在这台电脑上使用。

## 4. 登录一家 harness

Daisy 不重造 harness，它驱动你装好的官方命令行。第一次启动时，Daisy 已经为每家 harness 建好一个“主机登录”身份档，用工作目录“用户主目录”（你的家目录）。所以有两种做法：

- **沿用这台机器上已有的登录。** 你已经在终端里登录过 `claude`、`codex` 或 `kimi` 的话，什么都不用做，新建会话时选“`<harness> · 主机登录`”这个身份档即可。
- **给 Daisy 一份独立的登录。** 在网页的“设置 › AI 账号与工作目录 › AI 账号（身份档）”里新建、按提示登录。独立登录有自己的目录，不动这台机器上原有的登录。用 API key 的 Claude 也在这里加。

终端里也能做独立登录：

```sh
daisy workspace catalog                              # 看执行节点 id（nodes[].id）和已有的身份档
daisy profile create-managed --agent codex --node-id <节点 id> --label 我的 Codex
daisy login start <身份档 id>                        # 回答里有登录流程 id
daisy login show <流程 id>                           # 拿到授权地址，在任何一台机器的浏览器里打开
daisy login input <流程 id>                          # 授权页给了授权码时交给它（提示输入，不回显）
daisy login show <流程 id>                           # status 变成 complete 就好了
```

`daisy doctor` 会显示每家 harness 是否安装、是否登录。各家能做什么，见 [harness 支持范围](harnesses.md)。

## 5. 第一轮对话

在网页里点新建会话，选身份档和工作目录，发一条消息。

写长消息时，点输入框右侧的「展开」。点「收起」或在网页输入框里按 Esc 可恢复普通高度。文字、选区和附件会保留，发送成功后自动收起。想长期调高输入框，可以在普通模式下拖动输入框的上边缘。临时展开不会改动这个高度。

**第一轮就报模型不支持**（例如 `The '…' model is not supported when using Codex with a ChatGPT account`）：登录没问题，是这个账号用不了那个模型。点对话底部显示的模型，点“读取原生模型列表”，选列表里的一个模型，再发一次（只改这个会话）。Codex 的主机配置里写了这个账号用不了的模型时，Daisy 会改用列表里的默认模型开始，并在对话里说明。

终端里也行：

```sh
daisy workspace catalog                       # 工作目录 id 和身份档 id
daisy session create --agent claude --workspace-id <工作目录 id> --profile-id <身份档 id> --title 第一个会话
daisy session send <会话 id> "你好，介绍一下这个目录"
daisy session show <会话 id>
```

AI 要用工具时，可能会请求授权或向你提问。**回答这些卡片只在本机网页上**，命令行不提供。用 `daisy watch` 可以在终端里看到有卡片在等。

要换一个工作目录：`daisy workspace add --node-id <节点 id> --label 项目 --path /绝对/路径`，或在网页的设置里加。

## 下一步

多代理会话里的代理报告会独立显示来源和状态，不再作为“你”的消息。默认只显示一行卡片；点“展开摘要”查看任务与摘要，再点“展开报告”查看完整证据和文件。点“收起报告”回到摘要，点“收起摘要”回到单行。折叠改变显示方式。宿主调度运行向主代理发送简短摘要，完整证据按需读取；旧的手动运行保留原投递方式。详见[任务编排与宿主调度](orchestration.md)。

- 让 AI 们用本机 orchestrator MCP 协作：[本机集成](integrations.md)
- 用多代理与独立审核完成工作：[任务编排与宿主调度](orchestration.md)
- 每条命令：[命令参考](commands.md)
- 安全怎么保证、有哪些已知限制：[安全模型](security.md)
