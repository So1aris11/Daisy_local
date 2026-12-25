# Security model

[中文](../zh-CN/security.md)

This page explains how the local edition of Daisy protects what belongs to its owner, and what it cannot protect. Please do read the last section, "Known limits".

## Basic facts

- **One Daisy, one owner.** Daisy runs under the owner's system account; the owner is that account. There are no other accounts and no administrators.
- **No central server, no remote access.** This is the local-only edition: everything runs on this computer, in one process, and the only listener is on `127.0.0.1`. There is no relay, no TLS listener, no pairing with phones or other computers, no external issuer, no visitor or A2A entry, and no team gateway.
- **The data stays here.** Sessions, settings and local credentials live in the data directory on this computer, readable only by the owner (0700 / 0600; on Windows, only the owner, SYSTEM and administrators). Daisy creates files with mask 077, and on every start it tightens entries in the data directory that the group or other accounts have rights to (without following symbolic links, only entries that belong to you); `daisy doctor` reports any that remain. Programs the AI starts (harnesses, commands, terminals) keep the mask Daisy was started with.
- **The AI runs under the owner's account too.** Processes started by a harness can read everything the owner can read. Much of the design below starts from this, and it is also the biggest limit.
- **Interrupted work is never replayed.** A turn interrupted by stop, restart or update is marked interrupted and does not run again by itself.

## One local connection

Daisy has one face: the **local face**, listening on `127.0.0.1` only, speaking plain HTTP. The web page, the command line and the AI's harness tools all use it. Every accepted connection is tagged as local when it is accepted; an untagged socket is never treated as some other, more privileged face because there is none.

Every request passes one central check, in this order:

1. `Host` must be this face's own name (`127.0.0.1` or `localhost`, with this Daisy's port) — against DNS rebinding.
2. An `/api` request with `Origin` must come from this face's own origin, and `Sec-Fetch-Site` may only be `same-origin` or `none` — against cross-site requests. `DAISY_ORIGINS` only widens which pages may embed Daisy in a frame; it never lets a foreign origin call the API or hand out a credential.
3. Any `/api` route not in the API definition table is refused (403 `route_not_defined`). Removed remote routes are not registered at all: they are plain 404s.
4. Recognize the credential. If none is recognized, 401, without saying which part was wrong. A JWT-shaped bearer is nobody's.
5. Authorize by the definition: the channel (web page, command line, AI), the AI limited to its own session, the scope, and the PIN where the route asks for it. A web session not yet confirmed as the owner in person (see below) may not answer the AI's approvals or change PIN-guarded settings until the PIN is entered in that page once (`pin_confirm_required`).

No request is ever accepted on an external face, because no external face exists. The only way to use Daisy from another machine is to reach it through a network tunnel you control or to run the browser on this computer; no relay or public endpoint is provided.

## Who holds which credential

| Who | Credential | Valid | Notes |
| --- | --- | --- | --- |
| Command line | `keys/cli-credential` (`dcli_…`, 0600) | Always | The command line has to read it, so the file holds the credential itself; local face only |
| The owner's web page | A local web session (`dweb_…`) | 30 days | Exchanged for a one-time code from `daisy open` (valid 10 minutes, once), or issued without a code on a personal machine with the passcode off |
| The AI | One opaque working credential per turn | At most 1 hour; renewed while the turn runs; invalid as soon as the turn ends | Random 256-bit value kept only in this process's memory; delivered to the harness in `run/ai/<session>` (0600); local face only |
| Anyone else | Nothing | — | No visitor tokens, third-party tokens, identity keys or signed tokens exist in this edition |

The server stores only the SHA-256 of each web session, never the session itself. The AI's working credential is never written to a database: only its SHA-256 is in an in-memory map, and the plain value exists only in the turn's `run/ai/<session>` file, which is removed when the turn ends (and at the next start). **No `keys/identity-key.json` is created, nothing is signed, and no JWT is minted anywhere.**

What the AI's credential can do:

- It reaches only routes marked for the AI (`session.orchestrationRpc`). It may read a few endpoints of **its own** session (the session, its items, events, recoveries, queue, activity and schedules) but never another session's.
- In an independent-review or review-reply role it may call only its own orchestration RPC; every other read is refused (`orchestration_role`). That is enforced on the server from the session's own orchestration record, never from a prompt or a header.
- It cannot answer tool permission requests or questions, cannot send messages as the owner, cannot change access settings and cannot do anything that needs the PIN.

**Passcode.** When this machine has only your account, the local web page can open without a passcode (the browser has to be a local page). When the machine has other accounts, the passcode turns on automatically: you always go through the one-time link from `daisy open`. `daisy access passcode on|off|auto` changes this (needs the PIN). A code-less session stops counting as soon as the passcode applies.

**Enter the PIN once before the first approval.** The AI can run the command line, and a local web session can be traded for a one-time code the command line asks for (`daisy open`), or obtained without one while the passcode is off. So the first page that is not known to be you in person must enter the PIN once (or send a PIN grant of that page) before it answers the AI's approvals or changes PIN-guarded settings. Later pages in the same browser keep the confirmation.

## PIN

In the local edition the PIN guards the local access settings that matter:

| Kind | Examples |
| --- | --- |
| Passcode | Turning the local web page's passcode on, off or automatic |
| Updates | Setting the update source (it decides what code runs later) |
| PIN changes | Trading a fresh PIN for a short-lived grant; resetting the PIN on this computer's command line only |

- At least 6 characters; digits only is fine. Only a verifier (scrypt) is stored.
- A correct PIN gives a short-lived grant (5 minutes) bound to the credential that sent the request. On the command line the grant is **used up after one use**: every command-line process (including `daisy` run by the AI through a shell) shares one holder, so the AI cannot borrow the PIN you just typed. A web session's grant is bound to that session's hash.
- A web session may send its own grant to confirm itself once; that confirmation lasts for that session.
- 5 wrong entries in a row lock the PIN for 15 minutes, 5 more for 1 hour, then the lock doubles, up to 24 hours. The lock is stored in the database and survives a restart.
- **Until a PIN is set, Daisy starts no AI turn.** The web page shows when, and through which entry, the PIN was last set or reset.

**Resetting the PIN** (`daisy pin reset --confirm`, only on the local command line) needs you in person; the command line's credential alone is not enough (your AI can read it too). The command first asks for the new PIN twice, then:

- This computer has a desktop and your account is an administrator: the system shows its own password window. It carries a code; enter the computer's password only if the code matches the one in your terminal. With the right password the PIN becomes the new one at once. Cancel, a wrong password or no answer changes nothing.
- The system cannot show a window (a server with no desktop, a non-administrator account): the reset takes effect after 72 hours. Until then a red notice at the top of every page says when; if it was not you, choose "Cancel the reset" or run `daisy pin reset-cancel`. There is no paired device that could confirm it sooner in this edition.

When a reset takes effect, every outstanding PIN grant is cleared, the old verifier is replaced by the new PIN's in the same transaction, and the reset is audited. There is no `daisy pin set` afterwards. Local web sessions and the command-line credential are not revoked; the new PIN is what protects future changes.

## Audit and redaction

- Every change that passed the checks, every refused request and every AI tool call writes an audit entry: who, through which channel, which endpoint, the result, the reason, the trace id. Query strings, request bodies, credentials, the PIN and passcodes are never recorded.
- To look: `daisy audit list` (audit entries), `daisy audit logs` (recent log lines). Reading the audit is itself recorded. The AI cannot read either.
- Redaction: every secret Daisy makes or receives (the command-line credential, web sessions, AI working credentials, PIN grants, harness API keys, login authorization codes) is registered the moment it appears; wherever it shows up in logs, error answers or the audit it is replaced with `[redacted]`. Strings shaped like credentials, tokens, keys or passcodes are also masked. Daisy errs on the side of masking too much.
- Logs go only to `logs/daisy.log` (or journald); the last 1000 lines stay in memory for `daisy audit logs`.

## Known limits

These are not bugs. They are facts known at design time, written down so you know them too.

1. **The AI can read everything the owner can read.** That includes the database, the PIN verifier, the command-line credential and the turn's own `run/ai/<session>` file. An AI set on getting around Daisy can edit the database or code directly, guess the PIN offline (shorter is easier), or call the orchestration RPC outside its role. The narrow credential only blocks the path through the API for an AI that plays by the rules. Give automatic permissions only to harnesses and models you trust, and use a longer PIN.
2. **The narrow permissions given to the AI are only a convention on this machine.** The AI work credential's narrow scope and "tool permission requests are answered only in the web page" cannot stop an AI that does not play by the rules. It can also edit configuration in the data directory (for example the update source in `runner.json`), which takes effect after a restart without the PIN. So: give automatic permissions only to harnesses and models you trust.
3. **The AI can enter wrong PINs on purpose** and lock you out of PIN-guarded settings for a while. That is an inconvenience only; it lets nobody in, and the lock is shown prominently in the web page.
4. **Other accounts on a shared machine can reach `127.0.0.1` too.** They cannot read your data directory (0700 / 0600, and only you, SYSTEM and administrators on Windows), but they can connect to the port. The passcode is then on automatically, and every credential is checked; keep the PIN private and do not disable the passcode on a shared machine.
5. **macOS and Windows have no enforced read-only mode from Daisy itself**, and on Windows Codex's "ask" is only weak read-only. See [Harnesses](harnesses.md).
6. **Harnesses connected through ACP can do less than native ones**; "ask" on Kimi Code and OpenCode is only weak read-only. See [Harnesses](harnesses.md).
7. **A turn's effects are not rolled back.** Stopping a turn, cancelling a review or closing the page does not undo files or commands already written or run; a running turn finishes or is stopped, and its side effects stay.
8. **When the computer is off, its AIs and their history cannot be reached.** Nothing is stored anywhere else.

## Reporting security issues

If you find an exploitable problem, please do not post details in a public issue, discussion or pull request. Report it privately to the owner or maintainer of this repository. What to include, scope and supported versions: [SECURITY.md](../../../SECURITY.md) in the repository root.
