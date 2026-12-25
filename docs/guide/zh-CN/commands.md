# 命令参考

[English](../en/commands.md)

<!-- 由 scripts/gen-cli-docs.mjs 从命令行自己的命令表生成，不要手改；改了命令后运行 node scripts/gen-cli-docs.mjs -->

这一页列出 `daisy` 的每一条命令，内容就是 `daisy <命令> --help` 打印的帮助。

命令分两类：

- **本地命令**：管这台机器上的 Daisy 进程和文件，Daisy 没在运行时也能用。
- **接口命令**：经本机接口调用正在运行的 Daisy。网页上能做的，这里都能做；回答 AI 的工具授权和提问除外（只在网页上）。

几条通用的规则：

- 标着“要 PIN”的命令会先在终端里提示输入 PIN。
- 凭据（PIN、API key、授权码）从提示或标准输入读取，从不接受命令行里的值，免得留在 shell 历史里。
- 接口命令的回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
- 全局选项 `--data-dir <目录>`（或环境变量 `DAISY_DATA`）换一个数据目录；`--lang <语言>`（或 `DAISY_LANG`）换一种语言。

接口命令背后的 HTTP 接口见 [本机接口文档](../../api/local-api.md)。

## 总览

```text
daisy —— Daisy 的命令行

用法：daisy <命令> [子命令] [参数] [选项]

本地命令（管这台机器上的 Daisy 进程和文件，Daisy 没在运行时也能用）：
  setup          完成本机服务、PIN 和浏览器的首次设置
  start          在后台启动 Daisy（已在运行时只说明一下）
  stop           停止 Daisy（正在运行的一轮会结束并标为中断，不会重放）
  status         看 Daisy 是否在运行、监听在哪、PIN 是否设置、自启与更新状态
  open           打开本地网页（带一次性口令的链接）
  update         查看、检查或换上新版本（等空闲、先备份、失败自动退回）
  doctor         自检：Node 版本、数据目录权限、各家 harness 是否安装与登录、PIN、端口、自启
  uninstall      卸载前的清理：停掉 Daisy、去掉开机自启；数据目录保留
  autostart      开启或关闭开机自启（Linux：systemd 用户单元；macOS：launchd 登录项；Windows：当前用户的启动项；都不要 root / 管理员）
  watch          持续读事件出口：AI 请求授权、AI 提问、有人想调用待批准，各自的出现与了结

接口命令（经本机接口，网页上能做的这里都能做；回答 AI 的工具授权和提问除外）：
  access         passcode、show
  approval       comment add、comment list、list、show
  attachment     download、upload
  audit          list、logs
  events         list、snapshot
  language       set、show
  login          cancel、input、list、show、start
  notify         list、set、show
  orchestration  create、list、manage、show
  pin            reset、reset-cancel、set、status
  profile        auto-compact restart、auto-compact show、create、create-managed、delete、update
  prompt         layers apply、layers apply-cancel、layers forget-node、layers set、layers show、mine set …
  restart        cancel、request、status
  session        activity、background stop、cancel、create、delete、events …
  whoami         我是谁：主人、经哪个通道、经哪种连接
  workspace      add、browse、browse-result、catalog、edit、remove

第一次使用：daisy start → daisy pin set → daisy open（在网页里登录 harness、建会话）

全局选项：
  --data-dir <目录>   用这个数据目录（默认按系统惯例；也可以设 DAISY_DATA）
  --lang <语言>       用这个语言（en、zh-CN；也可以设 DAISY_LANG；默认按设置或系统）
  -h, --help          帮助；每条命令都有：daisy <命令> --help
  -V, --version       版本
```

## 本地命令

### daisy setup

```text
用法：daisy setup [--no-autostart]

完成本机服务、PIN 和浏览器的首次设置

启用登录时自启，启动服务，首次使用时设置 PIN，检查已登录的 AI 并打开本机网页。加 --no-autostart 可跳过启用自启。

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy start

```text
用法：daisy start [--port <端口>] [--foreground]

在后台启动 Daisy（已在运行时只说明一下）

开着开机自启（daisy autostart on）时由 systemd（Linux）或 launchd（macOS）启动，否则作为后台进程启动，输出写进数据目录的 logs/daisy.log。
macOS 上建议先 autostart on：launchd 在你的登录会话里启动它，Claude 的钥匙串登录才读得到。
端口不用指定：按系统账户 uid 派生、被占就找空闲的并记住。数据目录按系统惯例，--data-dir 或 DAISY_DATA 可以改。

选项：
  --port <端口>     指定这台电脑上的连接用的端口，1024–65535（被占就报错，不悄悄换）
  --foreground      在这个终端里前台运行（调试，或交给别的服务管理器）

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy stop

```text
用法：daisy stop

停止 Daisy（正在运行的一轮会结束并标为中断，不会重放）

发 SIGTERM，等它收尾：正在运行的一轮标为中断（原则 2，不重放），网页连接断开，然后退出。由 systemd 托管时用 systemctl --user stop，由 launchd 托管时用 launchctl bootout。
开机自启照旧：下次开机还会启动（要关掉用 daisy autostart off）。

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy status

```text
用法：daisy status [--json]

看 Daisy 是否在运行、监听在哪、PIN 是否设置、自启与更新状态

退出码：0 在运行；3 没在运行。

选项：
  --json    以 JSON 输出（给脚本和 AI 读）

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy open

```text
用法：daisy open [--print]

打开本地网页（带一次性口令的链接）

向 Daisy 要一个一次性口令（10 分钟内有效，只能用一次），并在浏览器里打开带有它的链接；打不开浏览器时直接打印链接。

选项：
  --print      只打印链接，不打开浏览器

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy update

```text
用法：daisy update [--check | --apply [--from <tgz>] [--allow-downgrade] | --rollback | --source <来源> | --now | --cancel]

查看、检查或换上新版本（等空闲、先备份、失败自动退回）

不带选项：装在磁盘上的版本、正在运行的版本、找到的新版本、自动更新开关、上一次更新的结果。
换版本要重启，而重启会打断正在运行的一轮（不重放），所以默认等完全空闲再换。
换之前先备份数据库（数据目录的 backups/），留下当前版本的包作退路（update/packages/）；新版本 120 秒内没有正常运行就自动退回。
Linux、macOS、Windows 上命令相同；Daisy 没在运行时也能用（下次启动时先备份数据库，再试新版本）。

选项：
  --check            现在就向更新来源查一次，不安装（没有默认来源：先 --source）
  --apply            等空闲后换上来源里最新的版本（自动更新关着也执行）；手动 npm install -g 过新版本时，等空闲后换上它
  --from <tgz>       和 --apply 一起：换上这台机器上的这个包
  --allow-downgrade  和 --apply 一起：允许换成更旧的版本
  --rollback         换回上一个版本（数据目录里留着的包）
  --source <来源>    设置更新来源（要 PIN）：放 .tgz 的目录或一个 .tgz（绝对路径）、npm:@daisy-ai/daisy@latest（这个 scope 注册、包发布之后才用）、off；none 去掉
  --now              立即重启：先列出会被打断的会话，确认后执行
  --cancel           撤回还没执行的重启 / 更新请求

重启这一组接口也可以直接用：daisy restart status|request|cancel。

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy doctor

```text
用法：daisy doctor [--json]

自检：Node 版本、数据目录权限、各家 harness 是否安装与登录、PIN、端口、自启

只读检查，不改任何东西，不读也不打印任何凭据（harness 的登录状态用它们自己的只读命令查）。
有 ✗ 时退出码为 1。

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy uninstall

```text
用法：daisy uninstall [--yes]

卸载前的清理：停掉 Daisy、去掉开机自启；数据目录保留

依次：停止 Daisy（正在运行的一轮标为中断）→ 结束它留下的 harness 进程 → 停用并删除开机自启项 → 检查没有留下后台进程和自启动项。
数据目录（会话、设置、密钥、更新前的备份）不删，最后告诉你它在哪、要删怎么删。命令本身最后用包管理器卸载（Linux、macOS、Windows 相同）：
  npm uninstall -g --prefix <这份安装所在的 npm 全局目录> @daisy-ai/daisy（daisy uninstall 最后打印的就是这份安装的确切命令）

选项：
  --yes    不再询问确认（脚本里用）

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy autostart

```text
用法：daisy autostart [on | off]

开启或关闭开机自启（Linux：systemd 用户单元；macOS：launchd 登录项；Windows：当前用户的启动项；都不要 root / 管理员）

on：Linux 生成并启用一个用户级 systemd 单元（~/.config/systemd/user/daisy.service）；macOS 写一个 LaunchAgent（~/Library/LaunchAgents/ai.daisy.daisy.plist），在你登录后由 launchd 启动；Windows 写当前用户的启动项（HKCU\Software\Microsoft\Windows\CurrentVersion\Run 下的 Daisy），在你登录后由 Daisy 的 Windows 守护进程启动。之后 daisy start / stop 经 systemd / launchd / 那个守护进程。
off：停用并删除它（正在运行的 Daisy 不受影响，下次开机 / 登录不再启动）。
不带参数：看现在的状态。
macOS 上建议开着：launchd 在你的登录会话里启动它，Claude 的钥匙串登录才读得到。

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

### daisy watch

```text
用法：daisy watch [--after <序号>] [--cursor-file <文件>] [--wait <秒>] [--max <条数>]

持续读事件出口：AI 请求授权、AI 提问、有人想调用待批准，各自的出现与了结

每条事件一行（CloudEvents 1.0 的 JSON，见 docs/contracts/events.md），打印到标准输出；状态提示打印到标准错误。
不带 --after 也没有游标文件时，先取一次快照（现在所有没了结的卡片），再从快照的序号接着读；之后长轮询，有新事件立即打印。
Daisy 重启或暂时连不上时等它回来，从同一个序号接着读；序号接不上（旧事件已清理、数据重建过）时重新取快照。

选项：
  --after <序号>         从这个序号之后开始读（不取快照）
  --cursor-file <文件>   把读到的序号存进这个文件（每处理完一页存一次），下次从它接着读；断在一页中间会再读到同一页，按事件的 id 去重
  --wait <秒>            每次最多等多久（1–30，默认 30）
  --max <条数>           打印这么多条后退出（脚本里用）

只读一页：daisy events list --after <序号>；快照：daisy events snapshot。

通用选项：--data-dir <目录>（默认按系统惯例，或 DAISY_DATA）；--lang <语言>（或 DAISY_LANG）
```

## 接口命令

### daisy access

```text
用法：daisy access <子命令> …

子命令：
  passcode  设置本机网页的口令：auto（默认）、on、off（要 PIN）
  show      看两种连接和口令：在哪里监听、端口从哪来、口令是否启用

每条子命令的参数：daisy access <子命令> --help
```

#### daisy access passcode

```text
用法：daisy access passcode <mode>

设置本机网页的口令：auto（默认）、on、off

auto：当这台机器上还有别人的账户时开启。更改这个设置可能扩大能打开网页的人，所以需要 PIN。

参数：
  <mode>                   （"auto" | "on" | "off"，必填）

这一步要输入 PIN（终端里提示）。

接口：PUT /api/access/passcode（settings.passcode）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy access show

```text
用法：daisy access show

看两种连接和口令：在哪里监听、端口从哪来、口令是否启用

本机访问状态：监听的端口、是否已设置 PIN、以及 passcode 的生效方式。

接口：GET /api/access（settings.show）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy approval

```text
用法：daisy approval <子命令> …

子命令：
  comment add   在审批卡片上留言或要求修改
  comment list  读一张审批卡片上的讨论
  list          列出审批卡片（默认只列待处理的）
  show          读一张审批卡片

每条子命令的参数：daisy approval <子命令> --help
```

#### daisy approval comment add

```text
用法：daisy approval comment add <aid> [选项]

在审批卡片上留言或要求修改

留言不做决定。`requestId` 是幂等键：重发只记一条。

参数：
  <aid>                    （string，必填）

选项：
  --body                   （string，1–4000 字符，必填）
  --kind                   （"comment" | "change_request"，默认 "comment"）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/approvals/:aid/comments（approval.comment）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy approval comment list

```text
用法：daisy approval comment list <aid>

读一张审批卡片上的讨论

参数：
  <aid>                    （string，必填）

接口：GET /api/approvals/:aid/comments（approval.comments）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy approval list

```text
用法：daisy approval list [选项]

列出审批卡片（默认只列待处理的）

新的在前；`before` 取某个时间之前的，翻页用。

选项：
  --status                 待处理、已处理或全部（"pending" | "decided" | "all"，默认 "pending"）
  --before                 只列出早于这个时间（毫秒）的（integer，≥ 0）
  --limit                  条数（integer，1–200，默认 100）

接口：GET /api/approvals（approval.list）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy approval show

```text
用法：daisy approval show <aid>

读一张审批卡片

参数：
  <aid>                    （string，必填）

接口：GET /api/approvals/:aid（approval.show）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy attachment

```text
用法：daisy attachment <子命令> …

子命令：
  download  下载附件
  upload    上传附件

每条子命令的参数：daisy attachment <子命令> --help
```

#### daisy attachment download

```text
用法：daisy attachment download <id>

下载附件

常见图片类型以 inline 返回，其余作为下载。

参数：
  <id>                     （string，必填）

接口：GET /api/attachments/:id（attachment.download）

通用选项：
  --output <文件>          把下载的内容存到文件（不写就输出到标准输出）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy attachment upload

```text
用法：daisy attachment upload [选项]

上传附件

内容用 base64 放在 `data` 里；解码后最多 8 MiB。

选项：
  --name                   文件名（string，1–250 字符，必填）
  --mime                   MIME 类型（string，≤ 150 字符，必填）
  --data <文件>              文件内容，base64（给文件路径，发送文件内容，≤ 12582912 字符，必填）

接口：POST /api/attachments（attachment.upload）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy audit

```text
用法：daisy audit <子命令> …

子命令：
  list  查看审计：谁、经什么入口、对什么做了什么、结果、链路号
  logs  查看最近的日志（已隐去凭据、令牌、PIN）

每条子命令的参数：daisy audit <子命令> --help
```

#### daisy audit list

```text
用法：daisy audit list [选项]

查看审计：谁、经什么入口、对什么做了什么、结果、链路号

从新到旧分页。每个本机接口的动作（读取除外）、每次被拒绝、AI 用的每个工具、各处理函数自己的领域记录（如 pin.*、session.create）都在这里；同一次动作引起的记录带同一个链路号。只有主人能看（网页、命令行），AI 的工作凭据不能。读审计本身也记一条。

选项：
  --limit                  最多取多少条（1–500，默认 100），从新到旧（integer，1–500，默认 100）
  --before                 翻页：上一页回答里的 next（string）
  --since                  只取这个时间（毫秒）及以后的（integer，≥ 0）
  --until                  只取这个时间（毫秒）以前的（integer，≥ 0）
  --channel                只看这个通道的：web、cli、ai、system、none（"web" | "cli" | "ai" | "system" | "none"）
  --route                  只取这个接口（如 session.cancel）或工具（如 tool.wakeup）的（string，1–100 字符）
  --action                 只取这个动作的（如 api.session.create、access.denied、pin.grant）（string，1–100 字符）
  --actor                  只取这类身份的（"owner" | "cli" | "ai" | "anonymous" | "system"）
  --outcome                只取这个结果的：ok、denied、error（"ok" | "denied" | "error"）
  --session                只取这个会话的 AI（或为它这一轮做的）（string，1–200 字符）
  --trace                  只取这个链路号的（string）

接口：GET /api/audit（system.auditList）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy audit logs

```text
用法：daisy audit logs [选项]

查看最近的日志（已隐去凭据、令牌、PIN）

这个进程最近写的日志行（最多 1000 行，重启后清空；完整日志在服务管理器里，如 journalctl）。每行都已经过脱敏，带链路号的可以和审计对上。只有主人能看。

选项：
  --limit                  最多取多少行（默认 200），最新的在最后（integer，1–1000，默认 200）
  --level                  最低级别：info（全部）、warn、error（"info" | "warn" | "error"）
  --trace                  只取这个链路号的（string）
  --after                  只取这个序号之后的（接着上次读）（integer，≥ 0）

接口：GET /api/logs（system.logs）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy events

```text
用法：daisy events <子命令> …

子命令：
  list      按序号增量读取事件出口（可长轮询）
  snapshot  事件出口的快照：现在所有没了结的卡片，和接着读的序号

每条子命令的参数：daisy events <子命令> --help
```

#### daisy events list

```text
用法：daisy events list [选项]

按序号增量读取事件出口（可长轮询）

每条事件是一条 CloudEvents 1.0 事件（docs/contracts/events.md）：AI 请求授权、AI 提问、有人想调用待批准，各有“出现”和“了结”两种。按 `seq` 从小到大；`cursor` 是这一页最后一条的 `seq`（这一页为空时等于 `after`），下次当 `after` 用；`hasMore` 为真时立即接着读。

`wait` 秒内（最多 30）没有新事件就回空页；有新事件立即回答。

断线续读：订阅方处理完一页再保存 `cursor`，重启后从它接着读；可能再读到同一批，按 `id` 去重。`after` 早于保留期内的事件（已被清理），或比这个 Daisy 写过的最大序号还大（数据被重建过）时回 410、`code: cursor_reset`：先取快照，再从快照的 `cursor` 接着读。

没人订阅时什么都不发生：事件照写，保留 30 天后清理；没了结的卡片对应的“出现”事件在了结之前不清理。

选项：
  --after                  只回答 seq 大于它的事件（上次回答的 cursor），默认 0（integer，≥ 0）
  --limit                  最多几条，默认 200（integer，1–200）
  --wait                   长轮询：没有新事件时最多等这么多秒（0–30），有新事件立即回答（integer，0–30）

接口：GET /api/events（events.list）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy events snapshot

```text
用法：daisy events snapshot

事件出口的快照：现在所有没了结的卡片，和接着读的序号

回答每张还没了结的卡片的“出现”事件（按 `seq` 从小到大），以及 `cursor`：之后用它做 `GET /api/events` 的 `after`，不会漏掉取快照之后的事件。第一次订阅、或收到 `cursor_reset` 时用。

接口：GET /api/events/snapshot（events.snapshot）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy language

```text
用法：daisy language <子命令> …

子命令：
  set   设置显示语言（null 表示跟随系统）
  show  查看显示语言：主人的设置、现在用的、可选的

每条子命令的参数：daisy language <子命令> --help
```

#### daisy language set

```text
用法：daisy language set <language>

设置显示语言（null 表示跟随系统）

网页、命令行、本机接口的提示和新会话给模型的提示词都用它；已经在运行的会话保持原来的语言，下一个新会话起换。Daisy 没在运行时，daisy language set 和 daisy language show 自己读写数据目录里的 config.json（下次启动时生效）。

参数：
  <language>               语言（en、zh-CN …，见 language show 的 available）；null 跟随系统（string | null，必填）

接口：PUT /api/settings/language（settings.languageSet）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy language show

```text
用法：daisy language show

查看显示语言：主人的设置、现在用的、可选的

接口：GET /api/settings/language（settings.languageShow）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy login

```text
用法：daisy login <子命令> …

子命令：
  cancel  取消登录流程
  input   交授权页给的授权码
  list    列出自己最近的登录流程（30 条）
  show    看一个登录流程的状态、授权地址
  start   开始登录一家 harness（独立登录的身份档）

登录一家 harness（`login` 是一组命令，不是一个交互程序；网页的“设置 → 登录”做的是同一件事）：
  1. daisy workspace catalog                      看执行节点 id（nodes[].id）和已有的身份档
  2. daisy profile create-managed --agent codex --node-id <节点 id> --label 我的 Codex
                                                  建一个独立登录的身份档（不动这台机器上原有的登录）
  3. daisy login start <身份档 id>                 开始登录，回答里有登录流程 id
  4. daisy login show <流程 id>                    拿到授权地址（url、userCode），在任何一台机器的浏览器里打开
  5. daisy login input <流程 id>                   授权页给了授权码时交给它（提示输入，不回显）
  6. daisy login show <流程 id>                    status 变成 complete 就好了；取消用 daisy login cancel <流程 id>
用 API key 的 Claude：daisy profile create --agent claude --auth-mode apiKey --node-id <节点 id> --label 我的 key --api-key（提示输入 key，不回显）。

每条子命令的参数：daisy login <子命令> --help
```

#### daisy login cancel

```text
用法：daisy login cancel <id>

取消登录流程

参数：
  <id>                     登录流程 id（string，必填）

接口：POST /api/logins/:id/cancel（profile.loginCancel）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy login input

```text
用法：daisy login input <id> [选项]

交授权页给的授权码

参数：
  <id>                     登录流程 id（string，必填）

选项：
  --code                   授权码（从标准输入或提示读取，不接受命令行里的值，1–2048 字符，必填）

接口：POST /api/logins/:id/input（profile.loginInput）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy login list

```text
用法：daisy login list

列出自己最近的登录流程（30 条）

接口：GET /api/logins（profile.logins）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy login show

```text
用法：daisy login show <id>

看一个登录流程的状态、授权地址

参数：
  <id>                     登录流程 id（string，必填）

接口：GET /api/logins/:id（profile.login）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy login start

```text
用法：daisy login start <id>

开始登录一家 harness（独立登录的身份档）

已有进行中的登录时回答那一个。之后用 `login show` 看授权地址，需要时 `login input` 交授权码。

参数：
  <id>                     身份档 id（string，必填）

接口：POST /api/profiles/:id/login（profile.loginStart）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy notify

```text
用法：daisy notify <子命令> …

子命令：
  list  列出会话的通知：一轮结束、审批卡片、AI 出错
  set   改通知设置
  show  读通知设置（种类 × 设备）

每条子命令的参数：daisy notify <子命令> --help
```

#### daisy notify list

```text
用法：daisy notify list [选项]

列出会话的通知：一轮结束、审批卡片、AI 出错

每条通知只回答它现在的样子（最后一次修订）：待处理的审批是 `pending`，审批处理或撤回之后是 `handled` / `canceled` / `expired`，其余是 `unread`（已读与否由各界面自己记）。按最后变化从新到旧排列。

选项：
  --session-id             只看这个会话的通知（string，1–200 字符）
  --after                  游标：只回答在它之后有变化的条目（上次回答的 cursor）（integer，≥ 0）
  --limit                  最多几条，默认 50（integer，1–200）
  --device                 按这台设备的通知设置算出每条是否提醒（alert）（"web" | "mobile"）

接口：GET /api/notifications（session.notifications）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy notify set

```text
用法：daisy notify set [选项]

改通知设置

只改请求里列出的格子；带 `revision` 时防止覆盖另一台设备上的修改。

选项：
  --revision               上次读到的版本；不一致时回 409（integer，≥ 0）
  --device                 在哪台设备上改的（"web" | "mobile"）
  --matrix                 要改的格子：种类 → 设备 → 开关（Record<string, object>）

接口：PUT /api/notification-preferences（settings.notificationsSet）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy notify show

```text
用法：daisy notify show

读通知设置（种类 × 设备）

接口：GET /api/notification-preferences（settings.notifications）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy orchestration

```text
用法：daisy orchestration <子命令> …

子命令：
  create  创建带独立审核代理的编排运行
  list    列出跨 harness 的编排运行
  manage  管理宿主调度，恢复、取消或替代任务
  show    查看编排运行、任务和审核报告

每条子命令的参数：daisy orchestration <子命令> --help
```

#### daisy orchestration create

```text
用法：daisy orchestration create [选项]

创建带独立审核代理的编排运行

选项：
  --main-session-id        （string，1–100 字符，必填）
  --reviewer-profile-id    （string，≤ 100 字符）
  --worker-profile-id      （string，≤ 100 字符）
  --scheduling             （"automatic" | "manual"，默认 "automatic"）
  --review-enabled         （boolean）
  --review-policy          （"classic" | "adaptive" | "standard"）
  --review-level           （"L1" | "L2" | "L3"）
  --review-minimum         （"L1" | "L2" | "L3"）

接口：POST /api/orchestration/runs（session.orchestrationCreate）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy orchestration list

```text
用法：daisy orchestration list

列出跨 harness 的编排运行

接口：GET /api/orchestration/runs（session.orchestrationList）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy orchestration manage

```text
用法：daisy orchestration manage <id> [选项]

管理宿主调度，恢复、取消或替代任务

主人管理已有编排：成员静止后启用宿主调度，明确恢复、取消或替代所属任务；不重放历史工作。

参数：
  <id>                     （string，必填）

选项：
  --action                 （"enable" | "retry" | "cancel" | "supersede" | "review_policy" | "review_toggle" | "review_share"，必填）
  --shared-file            （object）
  --review-enabled         （boolean）
  --apply-to-unstarted     （boolean）
  --review-policy          （"classic" | "adaptive" | "standard"）
  --review-level           （"legacy" | "L1" | "L2" | "L3"）
  --review-minimum         （"L1" | "L2" | "L3"）
  --cross-review           （boolean）
  --review-parallelism     （integer，1–3）
  --task-id                （string，1–100 字符）
  --superseded-by          （string，1–100 字符）
  --reason                 （string，1–1000 字符）

接口：POST /api/orchestration/runs/:id/actions（session.orchestrationManage）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy orchestration show

```text
用法：daisy orchestration show <id>

查看编排运行、任务和审核报告

参数：
  <id>                     （string，必填）

接口：GET /api/orchestration/runs/:id（session.orchestrationGet）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy pin

```text
用法：daisy pin <子命令> …

子命令：
  reset         把 PIN 重置成新的（要你本人在这台电脑前确认，或者等一段时间）
  reset-cancel  取消正在等的 PIN 重置
  set           设置或修改 PIN
  status        查看 PIN 是否已设置、是否被锁定

每条子命令的参数：daisy pin <子命令> --help
```

#### daisy pin reset

```text
用法：daisy pin reset [选项]

把 PIN 重置成新的（要你本人在这台电脑前确认，或者等一段时间）

忘记 PIN 时使用。只能在本机命令行执行，且仅凭命令行凭据不够：由这台电脑自己的密码窗口询问坐在电脑前的人（macOS：系统密码；带桌面的 Linux：polkit 窗口）。系统无法询问时，重置会在 72 小时后生效；期间每个页面都会提示，你可以取消。新的 PIN 随请求一起提交，并在同一步替换旧 PIN。生效时：所有运行中的轮次停止；所有 PIN 授权失效；写入一条审计记录。

选项：
  --confirm                确认重置：所有 PIN 授权都会被收回，运行中的轮次会停止（true，必填）
  --pin                    新 PIN（6–128 位，可以是纯数字）（从标准输入或提示读取，不接受命令行里的值，1–512 字符，必填）
  --code                   终端里显示的几位确认码；系统的密码窗口里会写同一个码，用来确认这个窗口就是你刚运行的命令弹出来的（string）

接口：POST /api/pin/reset（settings.pinReset）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy pin reset-cancel

```text
用法：daisy pin reset-cancel

取消正在等的 PIN 重置

让还没生效的重置作废（密码窗口还开着的话，一起关掉）。PIN 不变。你自己的任何入口都能取消；别的网站上的网页不能。

接口：POST /api/pin/reset/cancel（settings.pinResetCancel）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy pin set

```text
用法：daisy pin set [选项]

设置或修改 PIN

第一次设置不需要旧 PIN；在本机重置过之后，只能在这台机器的命令行上重新设置。已经设置过时要带旧 PIN，旧 PIN 输错和换授权一样计入连续输错。修改后，之前发出的 PIN 授权全部失效。Daisy 只保存 PIN 的校验值。PIN 设好之前 Daisy 不启动任何 AI 轮次。

选项：
  --pin                    新 PIN（6–128 位，可以是纯数字）（从标准输入或提示读取，不接受命令行里的值，1–512 字符，必填）
  --old-pin                旧 PIN：已经设置过时必填（从标准输入或提示读取，不接受命令行里的值，1–512 字符）

接口：POST /api/pin（settings.pinSet）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy pin status

```text
用法：daisy pin status

查看 PIN 是否已设置、是否被锁定

还给出最近一次设置和重置的时间与入口，网页据此持续提示主人。PIN 没设置时 Daisy 不启动任何 AI 轮次。

接口：GET /api/pin（settings.pinStatus）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy profile

```text
用法：daisy profile <子命令> …

子命令：
  auto-compact restart  立即重启还没用上新阈值的在线进程
  auto-compact show     看身份档的自动压缩阈值，以及各在线进程是否已用上
  create                新建身份档（API key 或复用本机已登录的 CLI）
  create-managed        新建独立登录的身份档（订阅登录，有自己的 CLI 目录）
  delete                删除身份档
  update                改身份档的模型、推理强度、权限模式、模型槽位、自动压缩阈值

每条子命令的参数：daisy profile <子命令> --help
```

#### daisy profile auto-compact restart

```text
用法：daisy profile auto-compact restart <id>

立即重启还没用上新阈值的在线进程

会打断这些进程正在做的事；先用 `show` 看 `interrupts`。

参数：
  <id>                     身份档 id（string，必填）

接口：POST /api/profiles/:id/auto-compact/restart（profile.autoCompactRestart）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy profile auto-compact show

```text
用法：daisy profile auto-compact show <id>

看身份档的自动压缩阈值，以及各在线进程是否已用上

参数：
  <id>                     身份档 id（string，必填）

接口：GET /api/profiles/:id/auto-compact（profile.autoCompact）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy profile create

```text
用法：daisy profile create [选项]

新建身份档（API key 或复用本机已登录的 CLI）

API key 身份只用于 Claude 及兼容服务；其他 Agent 用 `login` 登录。

选项：
  --label                  （string，1–100 字符，必填）
  --node-id                （string，必填）
  --agent                  （"claude" | "codex" | "kimi" | "opencode" | "antigravity" | "deepseek"，必填）
  --auth-mode              （"subscription" | "apiKey"，必填）
  --model                  （string，≤ 200 字符，默认 ""）
  --base-url               （string，≤ 1000 字符，默认 ""）
  --config-dir             （string，≤ 1000 字符，默认 ""）
  --api-key                （从标准输入或提示读取，不接受命令行里的值，≤ 10000 字符）
  --auth-header            （"apiKey" | "bearer"，默认 "apiKey"）
  --model-slots            （object）

接口：POST /api/profiles（profile.create）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy profile create-managed

```text
用法：daisy profile create-managed [选项]

新建独立登录的身份档（订阅登录，有自己的 CLI 目录）

建好后用 `daisy login start <id>` 登录；不会动本机原有的 CLI 凭据。

选项：
  --agent                  （"claude" | "codex" | "kimi" | "opencode" | "antigravity" | "deepseek"，必填）
  --node-id                执行节点 id（string，必填）
  --label                  显示名（string，1–100 字符，必填）

接口：POST /api/identities（profile.createManaged）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy profile delete

```text
用法：daisy profile delete <id>

删除身份档

还有排队或运行中的任务时拒绝；未完成的登录一并取消。用过它的会话仍可读，但不能再发消息。

参数：
  <id>                     身份档 id（string，必填）

接口：DELETE /api/profiles/:id（profile.delete）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy profile update

```text
用法：daisy profile update <id> [选项]

改身份档的模型、推理强度、权限模式、模型槽位、自动压缩阈值

带 `model` 时是整组模型设置（没带的字段清空）；只带 `autoCompactTokens` 时只改阈值，回答里附带 `autoCompact`。

参数：
  <id>                     身份档 id（string，必填）

选项：
  --model                  （string，≤ 200 字符）
  --reasoning-effort       （"" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "on" | "off"）
  --service-tier           （string，≤ 40 字符）
  --permission-mode        （string，≤ 80 字符）
  --sandbox-mode           （"read-only" | "workspace-write" | "danger-full-access"）
  --model-slots            （object）
  --auto-compact-tokens    自动压缩阈值（token）；null = CLI 默认（integer | null）

接口：PATCH /api/profiles/:id（profile.update）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy prompt

```text
用法：daisy prompt <子命令> …

子命令：
  layers apply         「立即生效」：先预估，再凭预估凭证确认
  layers apply-cancel  取消这一批里还没开始的排队
  layers forget-node   忘掉一个节点上报的组织核心
  layers set           改分层提示词的设置
  layers show          看分层提示词的设置、各节点上报与生效队列
  mine set             改自己的提示词补充（说明与可选段落）
  mine show            看自己的提示词补充

每条子命令的参数：daisy prompt <子命令> --help
```

#### daisy prompt layers apply

```text
用法：daisy prompt layers apply [选项]

「立即生效」：先预估，再凭预估凭证确认

不带 `confirm` 只回答预估和一张一次性的 `token`；带 `confirm: true` 和这张 `token` 才执行：压缩最近使用、还没用上新文字的至多 `limit` 个会话。

选项：
  --confirm                确认执行（否则只预估）（boolean，默认 false）
  --limit                  这一批最多压缩几个会话（integer，1–100，默认 20）
  --token                  预估时拿到的凭证（string，≤ 100 字符）

接口：POST /api/admin/prompt-layers/apply-now（settings.layersApplyNow）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy prompt layers apply-cancel

```text
用法：daisy prompt layers apply-cancel

取消这一批里还没开始的排队

接口：POST /api/admin/prompt-layers/apply-cancel（settings.layersApplyCancel）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy prompt layers forget-node

```text
用法：daisy prompt layers forget-node <id>

忘掉一个节点上报的组织核心

参数：
  <id>                     （string，必填）

接口：DELETE /api/admin/prompt-layers/nodes/:id（settings.layersForgetNode）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy prompt layers set

```text
用法：daisy prompt layers set [选项]

改分层提示词的设置

选项：
  --mode                   （"off" | "allowlist" | "all"）
  --sessions               （string[]，≤ 500 项）
  --users                  （string[]，≤ 500 项）
  --static-rules           （boolean）
  --claude-fresh           （boolean）
  --fresh-list             （string[]，≤ 500 项）
  --org-read               （boolean）
  --org-expected           （string）

接口：PUT /api/admin/prompt-layers（settings.layersSet）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy prompt layers show

```text
用法：daisy prompt layers show

看分层提示词的设置、各节点上报与生效队列

接口：GET /api/admin/prompt-layers（settings.layersShow）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy prompt mine set

```text
用法：daisy prompt mine set [选项]

改自己的提示词补充（说明与可选段落）

选项：
  --note                   个人补充说明（string，≤ 4000 字符）
  --sections               可选段落的开关；null 表示回到默认（object）

接口：PUT /api/me/prompt（settings.mineSet）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy prompt mine show

```text
用法：daisy prompt mine show

看自己的提示词补充

接口：GET /api/me/prompt（settings.mineShow）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy restart

```text
用法：daisy restart <子命令> …

子命令：
  cancel   撤回还没执行的重启请求
  request  重启 Daisy（空闲时，或立即）
  status   查看待做的更新和重启，以及它在等什么

每条子命令的参数：daisy restart <子命令> --help
```

#### daisy restart cancel

```text
用法：daisy restart cancel

撤回还没执行的重启请求

接口：DELETE /api/update/restart（settings.updateCancel）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy restart request

```text
用法：daisy restart request [选项]

重启 Daisy（空闲时，或立即）

`idle` 等没有任何运行中的工作再重启；`now` 立即重启，会打断正在运行的轮次：先回 409，列出会打断什么并给一个 `confirm` 凭据；带回这个凭据才执行（这期间又有新工作开始，就再 409、给新清单和新凭据）。被打断的不重放。

选项：
  --mode                   idle：等空闲；now：立即（"idle" | "now"，默认 "idle"）
  --confirm                上一次 409 给的确认凭据：确认打断那份清单上的工作（string，1–64000 字符）

接口：POST /api/update/restart（settings.updateRestart）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy restart status

```text
用法：daisy restart status

查看待做的更新和重启，以及它在等什么

列出已装好或已构建、等空闲才生效的版本，主人的重启请求，以及正在运行、会被打断的会话和命令；npm 安装的 Daisy 另有 `package`：来源、找到的新版本、自动更新开关、上一次更新的结果（换上 / 退回 / 失败，原因、更新前的备份）。

接口：GET /api/update（settings.updateStatus）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy session

```text
用法：daisy session <子命令> …

子命令：
  activity             在线进程最近在做什么
  background stop      停止「后台」里的一项（Agent 的后台任务或 Daisy 的定时）
  cancel               停下会话当前这一轮
  create               新建会话
  delete               删除会话
  events               按序号增量读会话事件
  identity fresh       不带历史继续：放弃无法搬过来的原生历史
  identity switch      换身份：会话以自己的另一个身份档继续
  items                往前翻页：某一条之前的条目
  list                 列出自己的会话
  offline              让会话下线：关掉它的在线进程
  operation harness    改会话所用 harness 的配置：配置文件、MCP 服务、插件、技能
  operation run        在会话上执行一个原生操作（列模型、分叉、回退、压缩等）
  operation status     查一个原生操作的状态与结果
  prompt apply         立即压缩并让新提示词生效
  prompt apply-cancel  取消排队中的「立即生效」
  prompt set           改会话自己的提示词补充
  prompt show          看会话的分层提示词与生效状态
  queue jump           插队发送：一条排队消息立即开始
  queue list           列出排队中的消息（已追加未读的在前，插队的其次）
  queue merge-jump     合并插队：选中的排队消息合成一条并插队
  queue merge-steer    合并追加：选中的排队消息合成一条送进正在运行的这一轮
  queue remove         移除一条排队消息（已追加未读的则撤回）
  queue remove-many    批量移除排队消息（选中的，或全部）
  queue resume         继续执行暂停的队列：发出下一条排队消息
  recovery events      分页读一条恢复记录的事件
  recovery list        列出被中断的轮次留下的恢复记录（最近 50 条）
  schedule add         设一个定时器（一次性唤醒或周期 cron）
  schedule cancel      取消一个定时器或后台命令
  schedule list        列出会话的定时器与后台命令
  schedule update      修改一个还在等待的定时器
  send                 向会话发一条消息
  shell run            在会话的工作目录里执行一条命令
  shell status         读一条命令的状态与输出
  show                 读取会话：设置、条目与游标
  steer                立即追加：把一条消息送进正在运行的这一轮
  terminal input       向终端输入文字或改窗口大小
  terminal open        在会话的工作目录里打开一个终端
  terminal output      按序号增量读终端输出
  terminal show        会话最近一个终端任务
  update               改会话：标题、归档、相关任务、模型与推理强度

常用：daisy session create … → daisy session send <id> "消息" → daisy session show <id>；
归档：daisy session update <id> --archived；回答 AI 的工具授权和提问只在网页上（daisy open）。

每条子命令的参数：daisy session <子命令> --help
```

#### daisy session activity

```text
用法：daisy session activity <id>

在线进程最近在做什么

会话不在线时 `items` 为空。

参数：
  <id>                     （string，必填）

接口：GET /api/sessions/:id/live/activity（session.activity）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session background stop

```text
用法：daisy session background stop <id> <tid>

停止「后台」里的一项（Agent 的后台任务或 Daisy 的定时）

`scheduler:` 开头的是 Daisy 的定时或后台命令，立即取消（旧写法 `harbor:` 也认）；其余是 Agent 的后台任务，交给在线进程去停。只有会话主人可以停。

参数：
  <id>                     （string，必填）
  <tid>                    （string，必填）

接口：POST /api/sessions/:id/background/:tid/stop（session.backgroundStop）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session cancel

```text
用法：daisy session cancel <id>

停下会话当前这一轮

排队中的消息保留。已经产生的副作用不回滚。

参数：
  <id>                     （string，必填）

接口：POST /api/sessions/:id/cancel（session.cancel）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session create

```text
用法：daisy session create [选项]

新建会话

`requestId` 是幂等键：同一个键再发一次，回答原来那个会话（带 `duplicate: true`）。

选项：
  --workspace-mode         （"shared" | "isolated" | "read-only" | "snapshot"，默认 "shared"）
  --title                  （string，≤ 200 字符，默认 ""）
  --agent                  （"claude" | "codex" | "kimi" | "opencode" | "antigravity" | "deepseek"，必填）
  --workspace-id           （string，必填）
  --profile-id             （string，必填）
  --task                   （object）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/sessions（session.create）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session delete

```text
用法：daisy session delete <id>

删除会话

停下它的一切工作并立即隐藏；没有正在运行的一轮时立即清除数据。`stopping: true` 表示还有一轮正在被结束，结束后再清除。

参数：
  <id>                     （string，必填）

接口：DELETE /api/sessions/:id（session.delete）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session events

```text
用法：daisy session events <id> [选项]

按序号增量读会话事件

每次最多 500 条；`hasMore` 为真时用最后一条的序号接着读。

参数：
  <id>                     （string，必填）

选项：
  --after                  从这个序号之后读，默认 0（integer，≥ 0，必填）

接口：GET /api/sessions/:id/events（session.events）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session identity fresh

```text
用法：daisy session identity fresh <id>

不带历史继续：放弃无法搬过来的原生历史

换身份时对话记录搬不过来、旧身份又不再使用时用。下一条消息起开一个新的原生会话（对话视图保留全部条目）。

参数：
  <id>                     （string，必填）

接口：POST /api/sessions/:id/identity/fresh（session.freshIdentity）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session identity switch

```text
用法：daisy session identity switch <id> [选项]

换身份：会话以自己的另一个身份档继续

只限会话所有者、Claude Code 会话，且没有排队或运行中的一轮。会话单独选的模型清除，改用新身份的模型。

参数：
  <id>                     （string，必填）

选项：
  --profile-id             （string，1–100 字符，必填）

接口：POST /api/sessions/:id/identity（session.switchIdentity）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session items

```text
用法：daisy session items <id> [选项]

往前翻页：某一条之前的条目

参数：
  <id>                     （string，必填）

选项：
  --before                 从这一条（id）往前取（string，1–400 字符，必填）
  --view                   常驻会话的对话视图；别的会话忽略（"conversation"）
  --limit                  条数，默认 200（对话视图默认 20，最多 100）（integer，1–1000，默认 200）

接口：GET /api/sessions/:id/items（session.items）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session list

```text
用法：daisy session list [选项]

列出自己的会话

按最近更新排序；已删除的和「只问」的旁路会话不列出。

选项：
  --task-id                只列出与这个任务相关的会话（string，1–200 字符）

接口：GET /api/sessions（session.list）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session offline

```text
用法：daisy session offline <id>

让会话下线：关掉它的在线进程

进程在执行端下一次报告时关闭；`stopping` 表示确有进程要关。

参数：
  <id>                     （string，必填）

接口：POST /api/sessions/:id/offline（session.offline）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session operation harness

```text
用法：daisy session operation harness <id> <name> [选项]

改会话所用 harness 的配置：配置文件、MCP 服务、插件、技能

和原生操作一样异步执行、用 `session.operationStatus` 查结果，但它改的是这个身份档下 harness 的配置（以后每个会话都受影响），属于“管理”（`daisy:manage`），不是会话操作。

参数：
  <id>                     （string，必填）
  <name>                   操作名（"config.write" | "mcp.add" | "mcp.remove" | "plugin.install" | "plugin.uninstall" | "skill.write"，必填）

选项：
  --args                   操作的参数（Record<string, any>，默认 {}）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/sessions/:id/operations/harness（session.harnessConfig）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session operation run

```text
用法：daisy session operation run <id> <name> [选项]

在会话上执行一个原生操作（列模型、分叉、回退、压缩等）

异步：回答操作的 id，用 `session.operationStatus` 查结果。`fork` 的结果在新会话里（回答的 `sessionId`）。会话有排队或运行中的工作时拒绝。`rewind` 的 `args.count` 是回退几轮（1–10000，默认 1）。`fork`、`compact`、`rewind`（带 `files: true` 还要「回退时同时撤销文件」）要会话的 AI 声明了这项能力（快照的 `features`），否则回 409 `capability_unsupported`，`fix` 说怎么办。

参数：
  <id>                     （string，必填）
  <name>                   操作名（改 harness 配置的那几个走 `session operation harness`，打开终端走 `session terminal open`）（"catalog" | "models" | "skills" | "mcp" | "plugins" | "config.read" | "fork" | "rewind" | "compact" | "review"，必填）

选项：
  --args                   操作的参数（Record<string, any>，默认 {}）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/sessions/:id/operations（session.operation）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session operation status

```text
用法：daisy session operation status <id> <jid>

查一个原生操作的状态与结果

参数：
  <id>                     （string，必填）
  <jid>                    （string，必填）

接口：GET /api/sessions/:id/operations/:jid（session.operationStatus）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session prompt apply

```text
用法：daisy session prompt apply <id>

立即压缩并让新提示词生效

参数：
  <id>                     （string，必填）

接口：POST /api/sessions/:id/prompt/apply（session.promptApply）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session prompt apply-cancel

```text
用法：daisy session prompt apply-cancel <id>

取消排队中的「立即生效」

参数：
  <id>                     （string，必填）

接口：DELETE /api/sessions/:id/prompt/apply（session.promptApplyCancel）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session prompt set

```text
用法：daisy session prompt set <id> [选项]

改会话自己的提示词补充

常驻 Agent 和「只问」支线不能在这里改。

参数：
  <id>                     （string，必填）

选项：
  --note                   这个会话的补充说明；null 清除（string | null）
  --sections               可选段落的开关；null 表示跟随个人设置（object）

接口：PUT /api/sessions/:id/prompt/extra（session.promptExtra）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session prompt show

```text
用法：daisy session prompt show <id>

看会话的分层提示词与生效状态

参数：
  <id>                     （string，必填）

接口：GET /api/sessions/:id/prompt（session.promptShow）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session queue jump

```text
用法：daisy session queue jump <id> <jid>

插队发送：一条排队消息立即开始

正在运行的一轮不会被打断，它排在最前、下一轮发出。

参数：
  <id>                     （string，必填）
  <jid>                    （string，必填）

接口：POST /api/sessions/:id/queue/:jid/jump（session.queueJump）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session queue list

```text
用法：daisy session queue list <id>

列出排队中的消息（已追加未读的在前，插队的其次）

参数：
  <id>                     （string，必填）

接口：GET /api/sessions/:id/queue（session.queue）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session queue merge-jump

```text
用法：daisy session queue merge-jump <id> [选项]

合并插队：选中的排队消息合成一条并插队

来源不同的消息不能合在一条里，各自成一条，依次排在后面。

参数：
  <id>                     （string，必填）

选项：
  --ids                    选中的排队消息 id（string[]，≤ 20 项）
  --all                    全部排队消息（boolean）

接口：POST /api/sessions/:id/queue/merge-jump（session.queueMergeJump）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session queue merge-steer

```text
用法：daisy session queue merge-steer <id> [选项]

合并追加：选中的排队消息合成一条送进正在运行的这一轮

没有正在运行的一轮、或有消息不能追加时回 409；会话的 AI 没有声明「运行中追加」时回 409 `capability_unsupported`。

参数：
  <id>                     （string，必填）

选项：
  --ids                    选中的排队消息 id（string[]，≤ 20 项）
  --all                    全部排队消息（boolean）

接口：POST /api/sessions/:id/queue/merge-steer（session.queueMergeSteer）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session queue remove

```text
用法：daisy session queue remove <id> <jid>

移除一条排队消息（已追加未读的则撤回）

参数：
  <id>                     （string，必填）
  <jid>                    （string，必填）

接口：DELETE /api/sessions/:id/queue/:jid（session.queueRemove）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session queue remove-many

```text
用法：daisy session queue remove-many <id> [选项]

批量移除排队消息（选中的，或全部）

每条与单独移除相同；`all` 跳过 AI 已读的。逐条回答结果。

参数：
  <id>                     （string，必填）

选项：
  --ids                    选中的排队消息 id（string[]，≤ 100 项）
  --all                    全部排队消息（boolean）

接口：POST /api/sessions/:id/queue/remove（session.queueRemoveMany）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session queue resume

```text
用法：daisy session queue resume <id>

继续执行暂停的队列：发出下一条排队消息

参数：
  <id>                     （string，必填）

接口：POST /api/sessions/:id/queue/resume（session.queueResume）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session recovery events

```text
用法：daisy session recovery events <id> <jid> [选项]

分页读一条恢复记录的事件

参数：
  <id>                     （string，必填）
  <jid>                    （string，必填）

选项：
  --after                  从这个序号之后读（integer，≥ 0，默认 0）

接口：GET /api/sessions/:id/recoveries/:jid/events（session.recoveryEvents）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session recovery list

```text
用法：daisy session recovery list <id>

列出被中断的轮次留下的恢复记录（最近 50 条）

参数：
  <id>                     （string，必填）

接口：GET /api/sessions/:id/recoveries（session.recoveries）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session schedule add

```text
用法：daisy session schedule add <id> [选项]

设一个定时器（一次性唤醒或周期 cron）

这里先只校验 `kind`；其余字段按 ScheduleCreate（`delaySeconds`、`cron`、`prompt`、`label`…）由定时器再校验一次。只有会话主人可以设。

参数：
  <id>                     （string，必填）

选项：
  --kind                   （"wakeup" | "cron"，必填）
  --delay-seconds          （integer，60–2592000）
  --prompt                 （string，1–4000 字符，必填）
  --reason                 （string，≤ 300 字符，默认 ""）
  --cron                   （string，9–100 字符）
  --label                  （string，≤ 300 字符，默认 ""）
  --recurring              （boolean，默认 true）
  --expires-in-days        （integer，1–30，默认 7）

接口：POST /api/sessions/:id/schedules（session.scheduleAdd）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session schedule cancel

```text
用法：daisy session schedule cancel <id> <scid>

取消一个定时器或后台命令

参数：
  <id>                     （string，必填）
  <scid>                   （string，必填）

接口：POST /api/sessions/:id/schedules/:scid/cancel（session.scheduleCancel）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session schedule list

```text
用法：daisy session schedule list <id>

列出会话的定时器与后台命令

带今天已用的轮数和服务端时区（cron 按它解释）。

参数：
  <id>                     （string，必填）

接口：GET /api/sessions/:id/schedules（session.scheduleList）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session schedule update

```text
用法：daisy session schedule update <id> <scid> [选项]

修改一个还在等待的定时器

可改 cron、提示词、标签、结束时间；一次性的可改触发时间。后台命令不能改。

参数：
  <id>                     （string，必填）
  <scid>                   （string，必填）

选项：
  --cron                   （string，9–100 字符）
  --prompt                 （string，1–4000 字符）
  --label                  （string，≤ 300 字符）
  --delay-seconds          （integer，60–2592000）
  --expires-in-days        （integer，1–30）

接口：PATCH /api/sessions/:id/schedules/:scid（session.scheduleUpdate）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session send

```text
用法：daisy session send <id> <text> [选项]

向会话发一条消息

`delivery: "queue"` 时进排队；正在运行一轮时也会排在它之后。`requestId` 是幂等键：同一个键再发一次，回答原来那条（带 `duplicate: true`）。常驻 agent 暂停时拒绝。

参数：
  <id>                     （string，必填）
  <text>                   （string，≤ 100000 字符，必填）

选项：
  --delivery               （"normal" | "queue"，默认 "normal"）
  --goal                   （object）
  --attachment-ids         （string[]，≤ 8 项，默认 []）
  --context                （object）
  --terminal-ids           （string[]，≤ 8 项，默认 []）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/sessions/:id/messages（session.send）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session shell run

```text
用法：daisy session shell run <id> <command>

在会话的工作目录里执行一条命令

只在自己的会话里；命令排队交给执行端，用 `session shell status` 取结果。

参数：
  <id>                     （string，必填）
  <command>                （string，≤ 4000 字符，必填）

接口：POST /api/sessions/:id/shell（session.shellRun）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session shell status

```text
用法：daisy session shell status <id>

读一条命令的状态与输出

参数：
  <id>                     （string，必填）

接口：GET /api/shell/:id（session.shellStatus）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session show

```text
用法：daisy session show <id> [选项]

读取会话：设置、条目与游标

不带参数时回答完整快照；`tail` 只取最新的若干条；`since`（加 `from`）只取客户端版本之后的变化，做不到时退回快照。

参数：
  <id>                     （string，必填）

选项：
  --tail                   只取最新的 N 条（0 = 全部）（integer，0–5000，默认 0）
  --since                  客户端持有的游标：只回答其后的变化（integer，≥ 0）
  --from                   客户端持有的最早一条的 id（与 since 一起用）（string，1–400 字符）
  --view                   常驻会话的对话视图；别的会话忽略（"conversation"）
  --message-limit          每页条数，默认 20，服务端收进 1–100（string | number）

接口：GET /api/sessions/:id（session.show）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session steer

```text
用法：daisy session steer <id> <text> [选项]

立即追加：把一条消息送进正在运行的这一轮

正在运行的一轮不是主人自己的（别人的请求、AI 自己的、唤醒）时，改为排在它之后（`queued: true` 加 `reason`）。会话的 AI 没有声明「运行中追加」（快照 `features.steer` 为 `none`，如 Kimi Code）时回 409 `capability_unsupported`。`requestId` 是幂等键。

参数：
  <id>                     （string，必填）
  <text>                   （string，1–100000 字符，必填）

选项：
  --context                宿主页面的上下文（object）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/sessions/:id/steer（session.steer）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session terminal input

```text
用法：daisy session terminal input <id> <jid> [选项]

向终端输入文字或改窗口大小

请求体的 `id` 是这次输入的去重键：同一个 id 只收一次（命令行自动生成）。

参数：
  <id>                     （string，必填）
  <jid>                    （string，必填）

选项：
  --text                   要输入的文字（string，≤ 16000 字符）
  --cols                   列数（integer，20–500）
  --rows                   行数（integer，5–150）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/sessions/:id/terminal/:jid/input（session.terminalInput）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session terminal open

```text
用法：daisy session terminal open <id> [选项]

在会话的工作目录里打开一个终端

和原生操作一样异步执行，用 `session.operationStatus` 查状态，用 `session terminal output` / `input` 读写。

参数：
  <id>                     （string，必填）

选项：
  --name                   固定为 terminal（"terminal"，必填）
  --args                   操作的参数（Record<string, any>，默认 {}）

重发同一条命令不会重复执行（自动带幂等键）。

接口：POST /api/sessions/:id/operations/terminal（session.terminalOpen）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  --idempotency-key <键>   指定幂等键（默认自动生成）；断线后用同一个键重发不会重复执行
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session terminal output

```text
用法：daisy session terminal output <id> <jid> [选项]

按序号增量读终端输出

每次最多 100 段；`truncated` 表示更早的输出已不保留。

参数：
  <id>                     （string，必填）
  <jid>                    （string，必填）

选项：
  --after                  从这个序号之后读，默认 0（integer，≥ 0，必填）

接口：GET /api/sessions/:id/terminal/:jid/output（session.terminalOutput）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session terminal show

```text
用法：daisy session terminal show <id>

会话最近一个终端任务

参数：
  <id>                     （string，必填）

接口：GET /api/sessions/:id/terminal（session.terminalList）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy session update

```text
用法：daisy session update <id> [选项]

改会话：标题、归档、相关任务、模型与推理强度

归档会停下它正在做的一切，并取消它的定时。给会话单独设模型或推理强度，要会话的 AI 声明了「切模型」/「切推理强度」，否则回 409 `capability_unsupported`。

参数：
  <id>                     （string，必填）

选项：
  --title                  （string，1–200 字符）
  --archived               （boolean）
  --related-tasks          要保留的相关任务 id；没列出的移除，不会新增（string[]，≤ 200 项）
  --settings               这个会话的模型、推理强度等；空串表示用身份档的（object）

接口：PATCH /api/sessions/:id（session.update）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy whoami

```text
用法：daisy whoami

我是谁：主人、经哪个通道、经哪种连接

单一主人：主人就是运行 Daisy 的系统账户。回答这个请求被识别为哪个通道（网页或命令行）以及连接种类（本机）。

接口：GET /api/me（system.me）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

### daisy workspace

```text
用法：daisy workspace <子命令> …

子命令：
  add            登记一个工作目录
  browse         在执行节点上浏览目录，或创建并登记一个目录
  browse-result  取目录请求的结果
  catalog        列出能用的执行节点、工作区和自己的身份档
  edit           重命名工作区或修改它的路径
  remove         从项目导航移除一个工作区

每条子命令的参数：daisy workspace <子命令> --help
```

#### daisy workspace add

```text
用法：daisy workspace add [选项]

登记一个工作目录

路径必须是执行节点上、它允许的根目录内的绝对路径。

选项：
  --node-id                执行节点 id（string，必填）
  --label                  显示名（string，1–100 字符，必填）
  --path                   绝对路径（string，≤ 2000 字符）

接口：POST /api/workspaces（workspace.add）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy workspace browse

```text
用法：daisy workspace browse <id> [选项]

在执行节点上浏览目录，或创建并登记一个目录

异步：回答一个请求 id，用 `workspace browse-result` 取结果（30 秒内）。`ensure` 会在目录不存在时创建它，并登记为工作区。

参数：
  <id>                     执行节点 id（string，必填）

选项：
  --operation              browse：列目录；ensure：确保目录存在并登记（"browse" | "ensure"，必填）
  --path                   目录；空 = 主目录（string，≤ 4096 字符，默认 ""）
  --offset                 列目录的起始位置（翻页）（integer，0–1000000，默认 0）
  --hidden                 是否列出隐藏项（boolean，默认 false）

接口：POST /api/nodes/:id/filesystem（workspace.browse）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy workspace browse-result

```text
用法：daisy workspace browse-result <id>

取目录请求的结果

参数：
  <id>                     目录请求 id（string，必填）

接口：GET /api/filesystem/:id（workspace.browseResult）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy workspace catalog

```text
用法：daisy workspace catalog

列出能用的执行节点、工作区和自己的身份档

接口：GET /api/catalog（workspace.catalog）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy workspace edit

```text
用法：daisy workspace edit <id> [选项]

重命名工作区或修改它的路径

路径按登记工作区的规则校验：绝对路径、规范化、在执行节点允许的根目录内。

参数：
  <id>                     工作区 id（string，必填）

选项：
  --label                  新的显示名（string，1–100 字符）
  --path                   新的绝对路径（string，1–2000 字符）

接口：PATCH /api/workspaces/:id（workspace.update）

通用选项：
  --json <对象>            先用这个 JSON 对象作请求体，再按选项覆盖（@文件、- 同上）
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```

#### daisy workspace remove

```text
用法：daisy workspace remove <id>

从项目导航移除一个工作区

只把目录项从项目导航里隐藏；文件夹、它的会话和全部历史都保留。之后添加同一路径会恢复它。

参数：
  <id>                     工作区 id（string，必填）

接口：DELETE /api/workspaces/:id（workspace.remove）

通用选项：
  -h, --help               显示这段帮助

回答以 JSON 打印到标准输出；出错时说明出了什么事、怎么解决，退出码非 0。
```
