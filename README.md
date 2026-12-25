# Daisy · local edition

[简体中文](README.zh-CN.md) · [User guide](docs/guide/README.md) · [Orchestration](docs/guide/en/orchestration.md) · [Local API](docs/api/local-api.md) · [Contributing](CONTRIBUTING.md)

**Daisy is a local workbench for coding agents.** Work with one CLI or put several on the same project. For example, Codex can plan the work, OpenCode can implement it, and Kimi Code can review the result. You give instructions, read reports and follow up in one conversation.

This repository is the **local-only edition** of Daisy: everything runs on this computer under your own account, with one listener on `127.0.0.1`. It keeps the local chat workbench, multi-agent collaboration (main agent, workers, independent reviewer, orchestration, reports, acceptance and independent verification), side questions, scheduled work and a built-in local **orchestrator MCP**. It removes the remote and multi-user systems of upstream Daisy: QG remote workspaces, A2A/public agents/contacts, the relay and phone pairing, Trinity team mode, external issuers, identity keys and signed tokens.

Daisy runs on Linux, macOS and Windows. The interface is available in English and Simplified Chinese. This repository contains **0.1.0, a pre-release**.

## Run from source

You'll need Node.js 24 or later, npm and at least one working agent CLI. From the repository root:

```sh
npm ci
npm run build:web
npm run daisy -- setup --no-autostart --data-dir .data
```

Setup starts the background service, prompts you to set a PIN, checks existing sign-ins and opens the local web page. The command above skips startup at login and keeps data in this checkout's `.data/` directory. If you already use Daisy, keep using your existing data directory.

1. Choose **New work** and select a local folder.
2. Choose a CLI and an identity. Available choices depend on the installed tools, their versions and your sign-ins.
3. Choose **Single agent** to start chatting or **Multiple agents** to select a main agent, worker and independent reviewer.

From the same directory, you can check the service or reopen the web page.

```sh
npm run daisy -- status --data-dir .data
npm run daisy -- open --data-dir .data
```

For a global `daisy` command, run `npm run pack:daisy` after building the web app and [install the resulting package](docs/guide/en/install.md). See [First use](docs/guide/en/first-use.md), [Local integrations](docs/guide/en/integrations.md) and [Harness support](docs/guide/en/harnesses.md) for sign-in, the orchestrator MCP, macOS Keychain access and Windows prerequisites.

## Try a small project

Choose an empty local workspace where Python 3 is available. Start a multi-agent conversation, keep the default **Ordinary review** setting and send this request to the main agent.

> Build a CSV total calculator using only the Python standard library. The CSV has id and amount columns. Count only the first amount for each id. Agree on a program interface first. Assign the program and tests to separate workers writing to `src/` and `tests/` respectively. For the three rows `A,10`, `A,20` and `B,5` in that order, the total must be `15`. Have the reviewer verify the result independently and tell me how to reproduce it.

The example distinguishes three outcomes. Keeping the first row for each id gives **15**, keeping the last gives **25**, and counting every row gives **35**.

Each report card identifies the sender and shows its status. Expand the summary for the conclusion, then open the full report for evidence. The task board groups work into **In progress**, **Not started** and **Completed**. Completed tasks start collapsed.

| Role | Responsibility in this example |
| --- | --- |
| Main agent | Define the duplicate rule, agree on a program interface, set acceptance criteria and decide when the result is usable |
| Worker | Implement the program or tests, check the work and report how to reproduce it |
| Independent reviewer | Check how the program handles duplicate rows, inspect examples or run isolated checks and identify defects that affect the result |
| Host scheduler | Assign available workers, check dependencies and resource conflicts, deliver reports and apply the main agent's instructions |

Parallel work requires available workers and compatible resource declarations. A workspace runs tasks serially by default. The main agent can declare separate output directories with `resources` and real prerequisites with `dependsOn`. Resource declarations coordinate scheduling. They don't create worktrees or isolate the filesystem.

## Review and acceptance

**The main agent owns acceptance. The reviewer gives an independent assessment.** You can choose how to review work separately from who makes the final decision.

| Project setting | Good fit | How delivery works |
| --- | --- | --- |
| Ordinary review (default) | Everyday development, analysis and experiments | Check the result against the required outcomes. No mandatory file-by-file evidence, full snapshot or fixed test checklist |
| Strict review | Work that requires version checks or verification of critical conclusions | Run L3 verification, with an optional second independent session to cross-check the same delivery |
| Independent review off | Drafts, prototypes and quick experiments | The worker checks its work and submits a report. The result is marked **Delivered · Unreviewed** |

The main agent writes a testable requirement in `acceptance`, such as “Count the first amount per id and return 15 for the sample.” With the default `acceptanceMode=auto`, the main agent authorizes routine approvals and targeted repairs in advance. For a critical task, `acceptanceMode=main` lets the main agent accept the result, release it only to selected downstream tasks or request a specific repair. The original review stays on record.

- **Clarify an existing delivery** through a side conversation, even if the worker has moved on. The question stays out of the worker's active queue. The reviewer verifies the reply independently. New questions can use model quota.
- **Repair the affected work** when the reviewer finds a defect. For example, if the calculator counts the last row for each id, the original worker can fix that rule. If the rule only needs clarification, the reviewer can resume the same review.
- **Review separate tasks in parallel** with a project limit of one to three reviewers. This is independent of the option to have two reviewers check a single delivery.

Use **Orchestration → Main agent → Independent review** to change the default for future tasks. Upgrading preserves existing project settings. Assigned tasks and repairs keep their original rules. See [Orchestration and host scheduling](docs/guide/en/orchestration.md).

## Supported agents

| CLI | Integration | Single agent | Main agent | Worker | Reviewer |
| --- | --- | :---: | :---: | :---: | :---: |
| Codex (GPT) | Native App Server | ✓ | ✓ | ✓ | ✓ |
| Kimi Code CLI | ACP | ✓ | ✓ | ✓ | ✓ |
| OpenCode | ACP | ✓ | ✓ | ✓ | ✓ |
| DeepSeek Harness (experimental) | ACP | ✓ | ✓ | ✓ | ✓ |
| Antigravity CLI | ACP | ✓ | ✓ | ✓ | — |
| Claude Code | Native protocol | ✓ | — | — | — |

These are the roles declared by the built-in adapters. Daisy checks local capabilities at runtime. You can add other compatible CLIs through [ACP configuration](docs/guide/en/acp-harness.md).

## Local credentials and the orchestrator MCP

- **Who gets in.** The only owner credentials are the local command-line credential (`keys/cli-credential`) and local web sessions (`keys/web-sessions.json`, which stores only hashes). On a shared machine the web page asks for a one-time passcode (`daisy open`); the PIN guards the local access settings and the update source. There is no external face, relay, TLS certificate or outside listener.
- **The AI's credential.** Each running turn gets an opaque random 256-bit credential kept in memory, delivered to the harness in `run/ai/<session>` (0600). It is not a JWT, nothing is signed and no `identity-key.json` is created. It lives at most an hour, is renewed while the turn runs, is valid only on `127.0.0.1`, only for its own turn and session, and dies when the turn ends.
- **The orchestrator MCP.** Daisy injects one local MCP server named `orchestrator` into every ordinary turn. Its tools (`orchestrator_status`, `orchestrator_report`, `orchestrator_report_read`, `orchestrator_review_plan`, `orchestrator_review_read`, `orchestrator_review_submit`, plus clarify/reply) call `POST /api/sessions/:id/orchestration/rpc` with the turn's credential. Independent reviewers can call only that own RPC; the server checks the session's orchestration record, not the prompt. See [Local integrations](docs/guide/en/integrations.md).

## Everyday use

The web app streams replies, accepts attachments and queues messages. Depending on the CLI, you can also steer a running task, fork a conversation, switch models or adjust reasoning effort. Tool requests that need your approval appear as cards.

- **Expand the message box** for a long draft. Click **Collapse** or press Esc to restore the previous height. The box collapses after a successful send. Drag the top edge to change its usual height.
- **Use Codex Goal mode** in supported single-agent or main sessions. Enter `/goal` followed by an objective, or use the interface to set a goal and an optional token budget. You can pause, resume or clear the goal.
- **Work in a local folder.** Daisy uses the local directory you choose; there is no remote workspace mode, sync or remote command execution.
- **Set tool approvals** for a private session without changing the identity's defaults. Reviewers have separate **Automatic checks and questions** and **Strict manual review** settings. Allowing a side question grants no shell access or acceptance of the delivery.
- **Residents and schedules** stay local: timers, background commands and the built-in resident prompts are run by this Daisy's scheduler on this computer.
- **Everything else is local too.** Plugins come from packages installed next to Daisy and are enabled by name; ACP harnesses come from a local JSON file.

## What was removed from upstream Daisy

This edition deliberately has no QG remote workspace or QG MCP tools (`qg_*`), no A2A entry, public agents, contacts, cards, call grants or visitor tokens, no `daisy-relay` or outside face, no phone/device pairing, no Trinity team mode or team MCP gateway, no external issuer and no signed identity tokens. Old remote endpoints return 404. Existing data directories still open: database migrations are preserved and legacy `external` settings in `config.json` are ignored. The [security model](docs/guide/en/security.md) and [Local integrations](docs/guide/en/integrations.md) list the removed systems in detail.

## Updating and developing

When updating a checkout, let active work finish and keep the existing data directory. Run `npm ci` if dependencies changed and `npm run build:web` if the web app changed. Restart the same service and refresh the page. Database migrations preserve existing projects and reports. Keep `.data/`, credentials and workspace contents out of Git.

| Path | Contents |
| --- | --- |
| `packages/daisy` | Local service, CLI, agent adapters, orchestrator MCP server and scheduler |
| `packages/contracts` | Shared types, API definitions, capabilities and language packs |
| `packages/ui`, `apps/app` | Chat, orchestration UI and web app |
| `packages/client` | TypeScript client for the local API |
| `packages/dsh-daisy-bridge` | Bridge for DeepSeek Harness sessions |

Run `npm run typecheck` and `npm test` for development checks; `node scripts/ci-test.mjs` runs the CI matrix with per-platform pending markers. Documentation checks: `npm run gen:api -- --check`, `npm run gen:i18n -- --check`, `node scripts/gen-cli-docs.mjs --check`. See [Contributing](CONTRIBUTING.md), [CLI reference](docs/guide/en/commands.md), [OpenAPI](docs/api/openapi.json), [Security model](docs/guide/en/security.md) and [Architecture decisions](docs/adr).

## License

[Apache License 2.0](LICENSE) · [NOTICE](NOTICE)

Copyright The Daisy Authors.
