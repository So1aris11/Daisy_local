# Local integrations: orchestrator MCP, local API and plugins

[中文](../zh-CN/integrations.md)

The local edition is a self-contained workbench on this computer. The ways a program or an AI can work with Daisy are all local: the built-in orchestrator MCP, the local HTTP API, the command line, ACP harness definitions and plugins. Nothing in this edition talks to other Daisies, relays, external issuers or team gateways.

## How an AI gets the orchestrator MCP

Every ordinary AI turn (not a side question) that has a running turn gets one MCP server, named `orchestrator`, started as `node …/packages/daisy/bin/orchestrator-mcp.mjs`. Daisy injects it into the harness itself (ACP `session/new`, Codex `-c mcp_servers.…` arguments, Claude Code's MCP configuration); you do not add it to `runner.json`.

The server is given three environment variables:

| Variable | Meaning |
| --- | --- |
| `DAISY_URL` | This Daisy's local address, `http://127.0.0.1:<port>` |
| `DAISY_AI_CREDENTIAL_FILE` | Path of the turn's working credential, `run/ai/<session>` in the data directory |
| `DAISY_SESSION_ID` | The session the turn belongs to |

For a reviewer or a worker replying to a review, Daisy also sets `DAISY_INDEPENDENT_REVIEW=1` (and `DAISY_STANDARD_REVIEW` or `DAISY_ADAPTIVE_REVIEW` when they apply). The server never receives the token as an environment value; it reads the 0600 file when it starts a request. The credential is an opaque random value kept in Daisy's memory for that turn only: it is not a JWT, nothing is signed, and it dies as soon as the turn ends.

The tools the server offers are the multi-agent protocol: `orchestrator_status`, `orchestrator_report`, `orchestrator_report_read`, `orchestrator_review_plan`, `orchestrator_review_read`, `orchestrator_review_submit`, plus `orchestrator_review_clarify` for adaptive review and `orchestrator_review_reply` for a worker answering a review. They call this Daisy's local API (`POST /api/sessions/<id>/orchestration/rpc`) with the turn's credential. The server checks on every call that the credential belongs to a running turn of that very session; in an independent review it allows only that session's RPC and refuses everything else. What each role may do is described in [Orchestration and host scheduling](orchestration.md).

## The local HTTP API and the command line

The API is defined once under `packages/contracts/src/api/` and served on the local face only. The generated reference is [docs/api/local-api.md](../../api/local-api.md); the command line is generated from the same definitions (`docs/guide/en/commands.md`). Authentication is one of:

- the command-line credential (`keys/cli-credential`), for scripts on this machine;
- a local web session token;
- an AI working credential, only on `session.orchestrationRpc` and its own session.

There are no public routes other than health, the interface language packs and the local web session exchange (which checks its own one-time code). Every other route needs one of those credentials, and routes that change the passcode or the update source also need a fresh PIN grant. A program on this machine that wants to drive Daisy should call the API as the command line does, or simply run `daisy` commands.

## ACP harnesses and plugins

- **ACP harnesses**: point `acpHarnesses` in `runner.json` (or `DAISY_ACP_HARNESSES`) at a JSON file to add a harness. See [Writing an ACP harness config](acp-harness.md).
- **Plugins**: installed next to Daisy and enabled by name in `runner.json` (`plugins`) or `DAISY_PLUGINS`. The plugin seam is generic: it can add prompt sections, notifications, hooks and a plugin's own local tools, but it cannot register remote routes or re-enable remote systems. See [Plugins](plugins.md).
- **Resident prompts and scheduled work** stay local: timers, background commands and the built-in prompts in the data directory are still run by this Daisy's scheduler.

## What is not here any more

The local edition deliberately removes the remote and multi-user systems of upstream Daisy:

- QG remote workspaces and the QG MCP servers (`qg_*` tools, read-only remote review, authorized shared inputs);
- A2A: public agents, contacts, cards, call grants, visitor tokens, `daisy-mcp` and the `a2a-*` packages;
- the relay (`daisy-relay`), the outside face, TLS certificates and external UI origins;
- pairing phones or other computers, device credentials and device sessions;
- Trinity team mode, the team MCP gateway, team conversations and external team enrollment;
- externally signed identity tokens: no identity key, no JWT, no `daisy token`, no external issuer.

Old remote endpoints are not registered and return 404. Old data directories still open: the database schema keeps its historical migrations, and legacy `external` settings in `config.json` are ignored. Only the local web page and the local command line remain as owner entries.
