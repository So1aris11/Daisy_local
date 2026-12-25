/**
 * Local-only edition: the guarantees that make this tree the local full
 * version rather than upstream Daisy.
 *
 * 1. The route table and the command line expose nothing for the removed
 *    remote systems (QG, A2A, relay, relay/device pairing, contacts, public
 *    agents, external issuers, visitor/identity tokens, Trinity team mode).
 * 2. Start-up creates no identity key, no TLS material and no JWT; the only
 *    files under keys/ are the local command-line credential and the web
 *    session hashes.
 * 3. The AI's per-turn working credential is an opaque in-memory secret that
 *    authenticates the local orchestrator RPC for its own running turn only,
 *    and the real orchestrator MCP server reads it from the 0600 file.
 * 4. The credential's TTL, renewal and sweep behave as the local design says.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  API_GROUPS,
  API_ROUTES,
  LOCAL_COMMANDS,
  cliCommands,
  cliTree,
} from "../packages/contracts/src/index.ts";
import { AiCredentials, AI_TTL_S } from "../packages/daisy/src/access/ai-credential.ts";
import { serveOrchestratorMcp } from "../packages/daisy/src/harness/orchestrator-mcp.ts";
import { daisy, runningTurn } from "./fixtures/local-daisy.ts";

test("local edition: the API table has only local groups and none of the removed remote routes", () => {
  assert.deepEqual(
    API_GROUPS.map((g) => g.id as string).sort(),
    ["approval", "attachment", "events", "profile", "session", "settings", "system", "workspace"],
  );
  assert.ok(API_ROUTES.length >= 100 && API_ROUTES.length < 140, `unexpected route count ${API_ROUTES.length}`);
  // Removed remote-only groups and routes are absent from the table.
  const groupIds = new Set<string>(API_GROUPS.map((g) => g.id as string));
  for (const gone of ["a2a", "grant", "team"]) assert.ok(!groupIds.has(gone), `group ${gone} is back`);
  const ids = new Set(API_ROUTES.map((r) => r.id));
  for (const gone of [
    "session.teamCreate",
    "session.teamOptions",
    "session.aiToken",
    "session.publicShow",
    "session.outgoingList",
    "grant.contactImport",
    "grant.requestDecide",
    "grant.tokenIssue",
    "grant.agentList",
    "grant.residentCreate",
    "grant.publicSet",
    "settings.pair",
    "settings.pairRedeem",
    "settings.deviceList",
    "settings.deviceRevoke",
    "settings.deviceSession",
    "settings.browserRequest",
    "settings.browserApprove",
    "settings.deviceForget",
    "settings.relaySet",
    "settings.relayOff",
    "settings.issuerSet",
    "settings.teamJoin",
    "settings.teamAllow",
    "settings.externalOn",
    "settings.externalOff",
    "settings.uiOriginsSet",
    "settings.uiOriginsClear",
    "settings.openCodeExternal",
    "settings.pinResetConfirm",
    "system.tlsBinding",
    "events.visitorList",
  ])
    assert.ok(!ids.has(gone), `${gone} is back in the route table`);
  // Every path is under /api; no remote entry points or legacy well-known
  // paths remain, and no route carries visitor/external/letsIn permissions.
  for (const r of API_ROUTES) {
    assert.match(r.path, /^\/api\//, r.id);
    for (const seg of ["/a2a", "/relay", "/device", "/pair", "/issuer", "/visitor", "/contact", "/team", "/tls", "/ui-origin", "/grants", "/visitor-tokens", "/.well-known", "/ai-token", "/calls", "/agents"])
      assert.ok(!r.path.includes(seg), `${r.id}: path still contains removed segment ${seg}`);
    assert.equal((r as any).visitors, undefined, r.id);
    assert.equal((r as any).external, undefined, r.id);
    assert.equal((r as any).letsIn, undefined, r.id);
    assert.equal((r as any).notLetIn, undefined, r.id);
    assert.ok(["one-time-code", "socket-first-frame", undefined].includes(r.auth as any), `${r.id}: unexpected auth ${r.auth}`);
  }
  // The only AI channel is the own-session orchestrator RPC; the event
  // outlet needs daisy:events:read and the owner's local channels.
  assert.deepEqual(
    API_ROUTES.filter((r) => r.channels.includes("ai")).map((r) => r.id).sort(),
    [
      "session.activity",
      "session.events",
      "session.items",
      "session.orchestrationRpc",
      "session.queue",
      "session.recoveries",
      "session.recoveryEvents",
      "session.scheduleList",
      "session.show",
    ],
  );
  for (const r of API_ROUTES.filter((r) => r.group === "events")) {
    assert.equal(r.scope, "daisy:events:read");
    assert.deepEqual(r.channels, ["web", "cli"]);
  }
  // No route advertises a removed remote scheme or a default remote channel.
  for (const r of API_ROUTES)
    for (const ch of r.channels) assert.ok(["web", "cli", "ai"].includes(ch), `${r.id}: channel ${ch}`);
});

test("local edition: the command line exposes no removed remote commands", () => {
  assert.deepEqual(LOCAL_COMMANDS, ["setup", "start", "stop", "status", "open", "update", "doctor", "uninstall", "autostart", "watch"]);
  const top = cliTree(API_ROUTES).children.map((c) => c.name);
  for (const gone of ["relay", "pair", "device", "contact", "token", "team", "agent", "request", "grant", "a2a"])
    assert.ok(!top.includes(gone), `daisy ${gone} is back`);
  assert.ok(!(LOCAL_COMMANDS as readonly string[]).includes("relay"));
  // No generated command or option is named for a removed system.
  for (const c of cliCommands(API_ROUTES)) {
    const text = [c.path.join(" "), ...c.options.map((o) => o.flag)].join(" ");
    assert.doesNotMatch(text, /\b(qg|a2a|relay|trinity|visitor|issuer)\b/i, `${c.route}: ${text}`);
    assert.doesNotMatch(c.path.join(" "), /\b(pair|device)\b/i, `${c.route}: ${c.path.join(" ")}`);
    assert.doesNotMatch(c.route, /^(grant|a2a)\.|\.(team|pair|device|relay|issuer|visitor|token)/i, c.route);
  }
});

test("local-only credentials: start-up writes no identity key, TLS material or JWT; the opaque per-turn token drives its own orchestrator RPC", async () => {
  const s = await daisy();
  try {
    const t = await runningTurn(s);
    // keys/ holds only the local command-line credential and web session hashes.
    assert.deepEqual(readdirSync(join(s.dir, "keys")).sort(), ["cli-credential", "web-sessions.json"]);
    for (const gone of ["identity-key.json", "tls-cert.pem", "tls-key.pem"])
      assert.equal(existsSync(join(s.dir, "keys", gone)), false, `${gone} was created`);
    // The AI's credential is opaque: 256 random bits in base64url, no JWT dots.
    assert.match(t.ai, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(t.ai.includes("."), false);
    assert.equal(readFileSync(join(s.dir, "run", "ai", t.own), "utf8").trim(), t.ai);
    // It reads its own session and not another one.
    const own = await s.ctx.app.inject({ url: `/api/sessions/${t.own}`, headers: { authorization: `Bearer ${t.ai}` } });
    assert.equal(own.statusCode, 200, own.body);
    const other = await s.ctx.app.inject({ url: `/api/sessions/${t.other}`, headers: { authorization: `Bearer ${t.ai}` } });
    assert.equal(other.statusCode, 403);
    assert.equal(other.json().code, "not_own_session");
    const otherRpc = await s.ctx.app.inject({
      method: "POST",
      url: `/api/sessions/${t.other}/orchestration/rpc`,
      headers: { authorization: `Bearer ${t.ai}` },
      payload: { tool: "orchestrator_status", args: {} },
    });
    assert.equal(otherRpc.statusCode, 403);
    assert.equal(otherRpc.json().code, "not_own_session");
    // It cannot use the owner's list route or answer approvals.
    for (const [method, url, payload] of [
      ["GET", "/api/sessions", undefined],
      ["GET", "/api/catalog", undefined],
      ["PUT", "/api/access/passcode", { mode: "off" }],
      ["POST", "/api/approvals/a1/respond", { decision: "allow" }],
      ["POST", `/api/sessions/${t.own}/messages`, { text: "x", requestId: "req-ai-00001" }],
    ] as const) {
      const r = await s.ctx.app.inject({ method, url, headers: { authorization: `Bearer ${t.ai}` }, ...(payload ? { payload } : {}) });
      assert.equal(r.statusCode, 403, `${method} ${url}: ${r.body}`);
      assert.equal(r.json().code, "channel_not_allowed", `${method} ${url}`);
    }
    // Its own orchestration RPC authenticates and reaches the handler: a
    // business answer, not a guard refusal.
    const rpc = await s.ctx.app.inject({
      method: "POST",
      url: `/api/sessions/${t.own}/orchestration/rpc`,
      headers: { authorization: `Bearer ${t.ai}`, "content-type": "application/json" },
      payload: { tool: "orchestrator_status", args: {} },
    });
    assert.ok(![401, 403].includes(rpc.statusCode), `RPC refused by the guard: ${rpc.statusCode} ${rpc.body}`);
    assert.equal(rpc.headers["www-authenticate"], undefined);
    // A tampered opaque token is refused before the handler.
    const tampered = t.ai.slice(0, -1) + (t.ai.endsWith("A") ? "B" : "A");
    const bad = await s.ctx.app.inject({
      method: "POST",
      url: `/api/sessions/${t.own}/orchestration/rpc`,
      headers: { authorization: `Bearer ${tampered}` },
      payload: { tool: "orchestrator_status", args: {} },
    });
    assert.equal(bad.statusCode, 401);
    // A JWT-shaped bearer with owner-looking claims is nobody here.
    const forged = s.forgedOwnerToken();
    for (const url of ["/api/sessions", "/api/me", `/api/sessions/${t.own}`]) {
      const r = await s.ctx.app.inject({ url, headers: { authorization: `Bearer ${forged}` } });
      assert.equal(r.statusCode, 401, url);
    }
    // The real orchestrator MCP server reads the token from the 0600 file
    // and sends exactly it to the local RPC endpoint (same body as the RPC
    // that just authenticated above).
    const seen: { url: string; auth?: string; body: any }[] = [];
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.on("data", (c) => (text += c));
    const env = {
      DAISY_URL: "http://127.0.0.1:29341",
      DAISY_SESSION_ID: t.own,
      DAISY_AI_CREDENTIAL_FILE: join(s.dir, "run", "ai", t.own),
    };
    const done = serveOrchestratorMcp(env, input, output, async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url: String(url), auth: headers.authorization, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    for (const message of [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "orchestrator_status", arguments: {} } },
    ])
      input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    input.end();
    await done;
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, `http://127.0.0.1:29341/api/sessions/${t.own}/orchestration/rpc`);
    assert.equal(seen[0]!.auth, `Bearer ${t.ai}`);
    assert.deepEqual(seen[0]!.body, { tool: "orchestrator_status", args: {} });
    const replies = text.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(replies.at(-1).id, 2);
    assert.ok(replies.at(-1).result);
    // No JWT ever left the process: nothing in the data directory looks like one.
    for (const d of ["keys", "run", "run/ai"]) {
      const dir = join(s.dir, d);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (!statSync(p).isFile()) continue;
        assert.doesNotMatch(readFileSync(p, "utf8"), /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/, p);
      }
    }
  } finally {
    await s.close();
  }
});

test("AI working credential: at most an hour, renewed in place while running, removed when the turn ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-aicred-"));
  try {
    const ai = await AiCredentials.open(dir);
    const now = Math.floor(Date.now() / 1000);
    // TTL is capped at an hour whatever is asked for.
    const issued = await ai.issue("sess-1", "job-1", 999999);
    assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/);
    const claims = await ai.verify(issued.token);
    assert.ok(claims);
    assert.equal(claims.sessionId, "sess-1");
    assert.equal(claims.jobId, "job-1");
    assert.ok(claims.exp - now <= AI_TTL_S && claims.exp - now > AI_TTL_S - 10);
    // A turn's credential is delivered in run/ai/<session>, owner-only on POSIX.
    const file = await ai.startTurn("sess-1", "job-1");
    const t0 = readFileSync(file, "utf8").trim();
    assert.match(t0, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(ai.read("sess-1"), t0);
    assert.ok(await ai.verify(t0));
    if (process.platform !== "win32") {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, "run", "ai")).mode & 0o777, 0o700);
    }
    // Near expiry and still running: sweep issues a fresh one in the same
    // file and drops the old token immediately.
    const live = (ai as any).live.get("sess-1");
    assert.ok(live, "the running-turn record exists");
    live.exp = Math.floor(Date.now() / 1000) + 10;
    const liveOld = live.hash;
    await ai.sweep((sid, job) => sid === "sess-1" && job === "job-1");
    const t1 = readFileSync(file, "utf8").trim();
    assert.notEqual(t1, t0);
    assert.match(t1, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await ai.verify(t0), null, "the old token is dropped at renewal");
    assert.ok(await ai.verify(t1), "the renewed token is valid");
    assert.ok(live.exp - Math.floor(Date.now() / 1000) > AI_TTL_S - 10);
    assert.ok(!liveOld || live.hash !== liveOld);
    // Turn ended: sweep drops the token and deletes the file.
    await ai.sweep(() => false);
    assert.equal(await ai.verify(t1), null);
    assert.equal(ai.read("sess-1"), null);
    assert.equal(existsSync(file), false);
    // A credential for an expired turn is refused even before sweep.
    const short = await ai.issue("sess-2", "job-2", 1);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(await ai.verify(short.token), null);
    // Files a crashed process left behind are gone at the next start.
    mkdirSync(join(dir, "run", "ai"), { recursive: true });
    writeFileSync(join(dir, "run", "ai", "stale-session"), "stale");
    await AiCredentials.open(dir);
    assert.equal(existsSync(join(dir, "run", "ai", "stale-session")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
