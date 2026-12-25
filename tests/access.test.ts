/**
 * P1-03 (ADR-110), local-only edition: who gets through, decided in one
 * place from the route table — tested refusals first.
 *
 * The table-driven test tries every route of the table with every kind of
 * caller and compares the guard's decision with 5.11, written out here by
 * hand (EXPECT): the definitions' own `channels` / `scope` / `aiSelf` /
 * `pin` are what is being checked, so they are not used to compute what
 * should happen.
 *
 * Local-only edition: the only callers are this machine's owner (the local
 * web page, the command line) and the AI's per-turn credential. There is no
 * issuer, visitor, contact, paired device or relay caller any more.
 */
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import {
  API_ROUTES,
  fillPath,
  type AnyRoute,
} from "../packages/contracts/src/index.ts";
import { PIN_GRANT_HEADER } from "../packages/daisy/src/access/pin-seam.ts";
import { pinDouble } from "./fixtures/pin-double.ts";
import { createHash } from "node:crypto";
/** The PIN holder of a web session (guard.ts holderOf: `web:<sha-256>`). */
const webHolder = (token: string) => `web:${createHash("sha256").update(token).digest("hex")}`;
import { runnerHeaders, runnerInject } from "./fixtures/runner-calls.ts";

/** The codes only the guard answers with: anything else got past it. */
const GUARD_CODES = new Set([
  "unauthenticated",
  "channel_not_allowed",
  "not_own_session",
  "insufficient_scope",
  "pin_required",
  "pin_unavailable",
  "cross_site",
  "host_not_allowed",
  "route_not_defined",
  "pin_confirm_required",
  "orchestration_role",
]);

// ── 5.11, by hand ────────────────────────────────────────────────────────
type Row =
  | "public" //            no credential needed (health; the session exchange checks its own code)
  | "owner" //             主人本人 ✓  命令行 ✓  AI —
  | "aiRead" //            主人本人 ✓  命令行 ✓  AI 只限自己这个会话（读对话记录）
  | "answer" //            替 AI 点头：主人本人 ✓ 命令行 —  AI —
  | "grant" //             本机访问安全设置：主人本人 ✓ 命令行 ✓  AI —，都要 PIN
  | "webOnly" //           网页会话自己的注销：网页 ✓，命令行和 AI 没有网页会话
  | "socket" //            实时通道：第一帧（主人本人 ✓  命令行 ✓  AI —）
  | "pinGrant" //          输入 PIN 换授权：主人本人 ✓ 命令行 ✓  AI —（AI 不知道 PIN）；本身不要授权
  | "cliOnly" //           在本机重置 PIN：只在本机命令行（5.11 PIN 码）
  | "aiOnly" //            AI 自用的工具：主人本人 —  命令行 —  AI ✓（只限自己这个会话）
  | "managePin" //         设置更新来源（会改变以后运行的代码）：daisy:manage + PIN，主人本人 ✓ 命令行 ✓  AI —
  | "events" //            事件出口（P2-03，daisy:events:read）：主人本人 ✓ 命令行 ✓  AI —
  | "openCode"; //         ADR-163 审查 M-2：本机面的一次性口令只给命令行（daisy open）和主人自己的网页

const AI_READS = [
  "session.show",
  "session.items",
  "session.events",
  "session.recoveries",
  "session.recoveryEvents",
  "session.queue",
  "session.activity",
  "session.scheduleList",
];
const EXPECT: Record<string, Row> = {
  "system.health": "public",
  // P6-20 (ADR-159 §4): the web UI's language pack (interface text only).
  "system.locales": "public",
  "settings.webSession": "public",
  "system.live": "socket",
  "approval.respond": "answer",
  "session.answerApproval": "answer",
  "settings.passcode": "grant",
  "session.orchestrationRpc": "aiOnly",
  "settings.webLogout": "webOnly",
  "settings.pinGrant": "pinGrant",
  "settings.pinReset": "cliOnly",
  "settings.updateSourceSet": "managePin",
  // ADR-163 review M-2: the local face's one-time code — `daisy open` and the
  // owner's own page only.
  "settings.openCode": "openCode",
  "events.list": "events",
  "events.snapshot": "events",
  ...Object.fromEntries(AI_READS.map((id) => [id, "aiRead" as Row])),
};
/** Every other route is the owner's (session, profile, workspace, settings, system). */
const rowOf = (r: AnyRoute): Row => EXPECT[r.id] ?? "owner";

/** Local-only edition: the only callers are this machine's owner (web, CLI) and the AI. */
type Who =
  | "none"
  | "web"
  | "cli"
  | "aiOwn"
  | "aiOther"
  | "webPin"
  | "cliPin"
  | "aiPin";
const WHO: Who[] = [
  "none",
  "web",
  "cli",
  "aiOwn",
  "aiOther",
  "webPin",
  "cliPin",
  "aiPin",
];

function allowed(row: Row, who: Who): boolean {
  if (row === "public") return true;
  if (who === "none") return false;
  const ai = who.startsWith("ai");
  switch (row) {
    case "events":
      return !ai;
    case "owner":
    case "socket":
    case "pinGrant":
      return !ai;
    case "cliOnly":
      return who === "cli" || who === "cliPin";
    case "aiRead":
      return who !== "aiOther";
    case "aiOnly":
      return who === "aiOwn" || who === "aiPin";
    case "answer":
      // 5.11 / 原则 6: the owner in person — the web page only. Never the command line.
      return ["web", "webPin"].includes(who);
    case "webOnly":
      return ["web", "webPin"].includes(who);
    case "openCode":
      return ["web", "webPin", "cli", "cliPin"].includes(who);
    case "grant":
    case "managePin":
      return who === "webPin" || who === "cliPin";
  }
}

async function setup(opts: { pin?: boolean; shared?: boolean; peerIsOwner?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "daisy-access-"));
  const pin = pinDouble();
  const ctx = await createApp({ pinGate: false,
    dataDir: dir,
    workspaceHome: dir,
    workspaceRoots: [dir],
    sharedHost: () => opts.shared ?? false,
    peerIsOwner: () => opts.peerIsOwner ?? true,
    // The stand-in (grants bound to holders, one-use for the command line),
    // or (`pin: false`) no PinService at all.
    pin: opts.pin === false ? null : pin,
  });
  const cli = readFileSync(join(dir, "keys", "cli-credential"), "utf8").trim();
  const inject = runnerInject(ctx.app, ctx.runnerApi);
  return { dir, ctx, pin, cli, inject };
}

/** A session with a running turn, and the AI credential of that turn. */
async function runningTurn(s: Awaited<ReturnType<typeof setup>>) {
  const { ctx, inject, dir } = s;
  const h = { authorization: `Bearer ${ctx.issueToken()}` };
  const cat = (await inject({ url: "/api/catalog", headers: h })).json();
  const mk = async () =>
    (
      await inject({
        method: "POST",
        url: "/api/sessions",
        headers: h,
        payload: {
          agent: "claude",
          workspaceId: cat.workspaces[0].id,
          profileId: cat.profiles.find((p: any) => p.agent === "claude").id,
        },
      })
    ).json();
  const own = await mk(),
    other = await mk();
  await inject({
    method: "POST",
    url: `/api/sessions/${own.id}/messages`,
    headers: h,
    payload: { text: "hi", requestId: "req-access-0001" },
  });
  const nodeId = JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).nodeId;
  const claimed = (
    await inject({ method: "POST", url: "/api/runner/claim", payload: {}, headers: runnerHeaders(nodeId) })
  ).json();
  assert.equal(claimed.job.session.id, own.id);
  const file = claimed.job.aiCredential.file;
  const ai = readFileSync(file, "utf8").trim();
  return { own: own.id, other: other.id, ai, file, job: claimed.job, nodeId };
}

test("every route × every caller: the guard decides as 5.11 says", async () => {
  const s = await setup();
  const { ctx, cli, pin } = s;
  const ROUTES = API_ROUTES;
  try {
    const t = await runningTurn(s);
    // Each caller's grant is bound to its own credential (local-api.md §6.3).
    const grantFor = (token: string | undefined, who: Who) =>
      pin.grant(
        "246810",
        who.startsWith("web") ? webHolder(token!) : who.startsWith("cli") ? "cli" : "ai",
      ).grant;
    const tokenOf = (who: Who) =>
      who === "none"
        ? undefined
        : who.startsWith("web")
          ? ctx.issueToken()
          : who.startsWith("cli")
            ? cli
            : t.ai;
    let tried = 0;
    const bad: string[] = [];
    for (const r of ROUTES) {
      for (const who of WHO) {
        const expected = allowed(rowOf(r), who);
        // Path parameters: the AI's own session where a session goes
        // (another one for aiOther); placeholders elsewhere.
        const sid = who === "aiOther" ? t.other : t.own;
        const params = Object.fromEntries(
          Object.keys(r.params.shape).map((k) => [k, k === "id" && r.path.startsWith("/api/sessions/:id") ? sid : "x-placeholder"]),
        );
        const token = tokenOf(who);
        let got: boolean;
        if (r.auth === "socket-first-frame") {
          const p = token
            ? await ctx.access.guard.socketPrincipal(
                { raw: { socket: {} }, url: r.path, method: "GET" },
                r,
                token,
              )
            : null;
          got = !!p;
        } else {
          const res = await ctx.app.inject({
            method: r.method,
            url: fillPath(r.path, params),
            headers: {
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              ...(who.endsWith("Pin") ? { [PIN_GRANT_HEADER]: grantFor(token, who) } : {}),
            },
            ...(r.method === "GET" ? {} : { payload: {} }),
          });
          let code: string | undefined;
          try {
            code = res.json()?.code;
          } catch {}
          got = !(GUARD_CODES.has(code ?? "") && [401, 403].includes(res.statusCode));
        }
        tried++;
        if (got !== expected)
          bad.push(`${r.id} × ${who}: ${got ? "通过" : "拒绝"}，5.11 要${expected ? "通过" : "拒绝"}`);
      }
    }
    assert.deepEqual(bad, []);
    assert.equal(tried, ROUTES.length * WHO.length);
    // No token that is not one of the three local credentials gets in: a
    // JWT-shaped bearer — even one carrying owner-looking claims — is nobody.
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = `${b64({ alg: "EdDSA", typ: "at+jwt" })}.${b64({ sub: "owner", scope: "daisy:manage daisy:session:read", exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
    for (const url of ["/api/sessions", "/api/me", "/api/access"]) {
      const r = await ctx.app.inject({ url, headers: { authorization: `Bearer ${jwt}` } });
      assert.equal(r.statusCode, 401, url);
      assert.equal(r.json().code, "unauthenticated", url);
    }
    console.log(`  ${API_ROUTES.length} 条接口 × ${WHO.length} 种身份 = ${tried} 次`);
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("local access settings: only the local face exists; PIN-gated changes want the PIN; the one-time link is the owner's", async () => {
  const s = await setup();
  const { ctx, cli } = s;
  try {
    const t = await runningTurn(s);
    const web = ctx.issueToken();
    // Removed remote surfaces are not defined: old endpoints are 404, not handlers.
    for (const [method, url] of [
      ["GET", "/api/access/issuer"],
      ["PUT", "/api/access/issuer"],
      ["PUT", "/api/access/external"],
      ["PUT", "/api/access/ui-origins"],
      ["DELETE", "/api/access/ui-origins"],
      ["POST", "/api/access/device"],
      ["POST", "/api/access/pair"],
      ["PUT", "/api/access/relay"],
      ["GET", "/api/visitors"],
      ["GET", "/api/contacts"],
      ["GET", "/api/a2a"],
      ["GET", "/api/teams"],
    ] as const) {
      const r = await ctx.app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${web}` },
        ...(method === "GET" ? {} : { payload: {} }),
      });
      assert.ok([403, 404].includes(r.statusCode), `${method} ${url} → ${r.statusCode}`);
    }
    // GET /api/access describes the local face only.
    const show = await ctx.app.inject({ url: "/api/access", headers: { authorization: `Bearer ${web}` } });
    assert.equal(show.statusCode, 200);
    const status = show.json();
    assert.deepEqual(Object.keys(status).sort(), ["local", "passcode"]);
    assert.deepEqual(Object.keys(status.local).sort(), ["port", "portSource", "url"]);
    assert.deepEqual(Object.keys(status.passcode).sort(), ["effective", "mode", "sharedHost"]);
    // The passcode changes only with the PIN.
    for (const token of [web, cli]) {
      const no = await ctx.app.inject({ method: "PUT", url: "/api/access/passcode", headers: { authorization: `Bearer ${token}` }, payload: { mode: "on" } });
      assert.equal(no.statusCode, 403);
      assert.equal(no.json().code, "pin_required");
    }
    // The AI never changes access settings: its credential is not an owner channel.
    const aiNo = await ctx.app.inject({ method: "PUT", url: "/api/access/passcode", headers: { authorization: `Bearer ${t.ai}` }, payload: { mode: "on" } });
    assert.equal(aiNo.statusCode, 403);
    assert.equal(aiNo.json().code, "channel_not_allowed");
    const ok = await ctx.app.inject({ method: "PUT", url: "/api/access/passcode", headers: { authorization: `Bearer ${web}`, [PIN_GRANT_HEADER]: s.pin.grant("246810", webHolder(web)).grant }, payload: { mode: "on" } });
    assert.equal(ok.statusCode, 200, ok.body);
    // The one-time link is minted by the owner's page or command line only.
    const aiCode = await ctx.app.inject({ method: "POST", url: "/api/web/open-code", headers: { authorization: `Bearer ${t.ai}` } });
    assert.equal(aiCode.statusCode, 403);
    assert.equal(aiCode.json().code, "channel_not_allowed");
    const code = await ctx.app.inject({ method: "POST", url: "/api/web/open-code", headers: { authorization: `Bearer ${web}` } });
    assert.equal(code.statusCode, 200, code.body);
    // A link opens one local web session and is then used up.
    const m1 = await ctx.app.inject({ method: "POST", url: "/api/web/session", headers: { origin: "http://localhost:80" }, payload: { code: code.json().code } });
    assert.equal(m1.statusCode, 200, m1.body);
    assert.equal(m1.json().face, "local");
    const m2 = await ctx.app.inject({ method: "POST", url: "/api/web/session", headers: { origin: "http://localhost:80" }, payload: { code: code.json().code } });
    assert.equal(m2.statusCode, 401);
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("T-6: the AI's working credential never answers an approval, nor reaches another session", async () => {
  const s = await setup();
  const { ctx } = s;
  try {
    const t = await runningTurn(s);
    const ai = { authorization: `Bearer ${t.ai}` };
    for (const url of [
      `/api/approvals/a1/respond`,
      `/api/sessions/${t.own}/approvals/a1`,
    ]) {
      const r = await ctx.app.inject({ method: "POST", url, headers: ai, payload: { decision: "allow" } });
      assert.equal(r.statusCode, 403, url);
      assert.equal(r.json().code, "channel_not_allowed");
    }
    // Its own session: readable. Another: not. Writing its own: not.
    assert.equal((await ctx.app.inject({ url: `/api/sessions/${t.own}`, headers: ai })).statusCode, 200);
    const other = await ctx.app.inject({ url: `/api/sessions/${t.other}`, headers: ai });
    assert.equal(other.statusCode, 403);
    assert.equal(other.json().code, "not_own_session");
    const send = await ctx.app.inject({
      method: "POST",
      url: `/api/sessions/${t.own}/messages`,
      headers: ai,
      payload: { text: "x", requestId: "req-ai-00001" },
    });
    assert.equal(send.statusCode, 403);
    // The queue read by the AI writes nothing (review of P1-06).
    assert.equal(
      (await ctx.app.inject({ url: `/api/sessions/${t.own}/queue`, headers: ai })).statusCode,
      200,
    );
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("the AI's credential: an opaque per-turn token kept in memory, one turn, one session, at most an hour", async () => {
  const s = await setup();
  const { ctx, dir } = s;
  try {
    const t = await runningTurn(s);
    const get = (token: string) =>
      ctx.app.inject({ url: `/api/sessions/${t.own}`, headers: { authorization: `Bearer ${token}` } });
    assert.equal((await get(t.ai)).statusCode, 200);
    // Opaque: 256 random bits, base64url, not a JWT and not signed with anything.
    assert.match(t.ai, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(t.ai.includes("."), false);
    assert.equal(readFileSync(t.file, "utf8").trim(), t.ai);
    // Nothing is written under keys/ for the AI: no signing key, no identity key.
    assert.deepEqual(readdirSync(join(dir, "keys")).sort(), ["cli-credential", "web-sessions.json"]);
    assert.equal(existsSync(join(dir, "keys", "identity-key.json")), false);
    // The delivery file is run/ai/<session>, not a key store.
    assert.ok(t.file.replace(/\\/g, "/").endsWith(`/run/ai/${t.own}`));
    // A tampered token, an appended one, an unrelated one: refused.
    const flipLast = t.ai.slice(0, -1) + (t.ai.endsWith("A") ? "B" : "A");
    assert.equal((await get(flipLast)).statusCode, 401);
    assert.equal((await get(t.ai + "x")).statusCode, 401);
    assert.equal((await get("A".repeat(43))).statusCode, 401);
    // The claims: this session, this turn, at most an hour.
    const claims = await ctx.access.ai.verify(t.ai);
    assert.ok(claims);
    assert.equal(claims.sessionId, t.own);
    assert.equal(claims.jobId, t.job.id);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(claims.exp - now <= 3600 && claims.exp - now > 3500);
    // TTL is capped at an hour whatever the caller asks for.
    const long = await ctx.access.ai.issue(t.own, t.job.id, 999999);
    const longClaims = await ctx.access.ai.verify(long.token);
    assert.ok(longClaims && longClaims.exp - now <= 3600);
    // An expired credential is refused and dropped.
    const short = await ctx.access.ai.issue(t.own, t.job.id, 1);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(await ctx.access.ai.verify(short.token), null);
    // Another Daisy's in-memory credential is unknown here, and this one there.
    const s2 = await setup();
    try {
      const t2 = await runningTurn(s2);
      assert.equal((await get(t2.ai)).statusCode, 401);
      assert.equal(
        (await s2.ctx.app.inject({ url: `/api/sessions/${t.own}`, headers: { authorization: `Bearer ${t.ai}` } })).statusCode,
        401,
      );
    } finally {
      await s2.ctx.app.close();
      rmSync(s2.dir, { recursive: true, force: true });
    }
    // Not on any outside face (the face test covers the listener itself):
    // the AI's and the command line's credentials are local-only.
    assert.equal(await ctx.access.guard.identify(t.ai, "external" as any), null);
    assert.equal(await ctx.access.guard.identify(s.cli, "external" as any), null);
    assert.ok(await ctx.access.guard.identify(t.ai, "local"));
    // The turn ends: the credential is dead at once and the next sweep removes its file.
    ctx.store.run("UPDATE jobs SET status='completed' WHERE id=?", t.job.id);
    const dead = await get(t.ai);
    assert.equal(dead.statusCode, 401);
    assert.equal(dead.headers["www-authenticate"], 'Bearer error="invalid_token"');
    await ctx.access.ai.sweep(() => false);
    assert.equal(ctx.access.ai.read(t.own), null);
    assert.equal(existsSync(t.file), false);
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("W-1: another web page's request is refused — Origin, Sec-Fetch-Site, Host (DNS rebinding)", async () => {
  const s = await setup();
  const { ctx } = s;
  try {
    const h = { authorization: `Bearer ${ctx.issueToken()}` };
    const go = (extra: Record<string, string>, method = "GET", url = "/api/sessions") =>
      ctx.app.inject({ method: method as any, url, headers: { ...h, ...extra }, ...(method === "GET" ? {} : { payload: {} }) });
    for (const extra of <Record<string, string>[]>[
      { origin: "http://evil.example" },
      { origin: "http://127.0.0.1:1234" }, // another port: another origin (another Daisy, a dev server)
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
    ]) {
      const r = await go(extra);
      assert.equal(r.statusCode, 403, JSON.stringify(extra));
      assert.equal(r.json().code, "cross_site");
      const w = await go(extra, "POST", "/api/sessions");
      assert.equal(w.statusCode, 403);
    }
    // Other spellings of /api are API requests too.
    for (const url of ["/%61pi/sessions", "//api/sessions", "/API/sessions", "/api/sessions/"]) {
      const r = await go({ origin: "http://evil.example" }, "GET", url);
      assert.ok([403, 404].includes(r.statusCode), `${url} → ${r.statusCode}`);
    }
    // DNS rebinding: the page's own Origin, but a foreign Host.
    const rebind = await go({ host: "evil.example:80", origin: "http://evil.example:80" });
    assert.equal(rebind.statusCode, 403);
    assert.equal(rebind.json().code, "host_not_allowed");
    // The session exchange and health too (no other site mints a session).
    const mint = await ctx.app.inject({
      method: "POST",
      url: "/api/web/session",
      headers: { origin: "http://evil.example" },
      payload: {},
    });
    assert.equal(mint.statusCode, 403);
    // Pre-flight from another origin: refused (no CORS for anyone else).
    const pre = await ctx.app.inject({
      method: "OPTIONS",
      url: "/api/sessions",
      headers: { origin: "http://evil.example", "access-control-request-method": "POST" },
    });
    assert.equal(pre.statusCode, 403);
    assert.equal(pre.headers["access-control-allow-origin"], undefined);
    // Its own page: through.
    assert.equal((await go({ origin: "http://localhost:80", "sec-fetch-site": "same-origin" })).statusCode, 200);
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("W-2: on a shared machine another account gets nothing — no passcode, another Daisy's credentials", async () => {
  const mine = await setup({ shared: true });
  const theirs = await setup({ shared: true });
  try {
    const { ctx } = mine;
    const sessions = (token?: string) =>
      ctx.app.inject({
        url: "/api/sessions",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    // Nothing: refused.
    assert.equal((await sessions()).statusCode, 401);
    // A page asking for a session without the one-time code: refused (the
    // passcode is on because the machine is shared).
    const ask = await ctx.app.inject({
      method: "POST",
      url: "/api/web/session",
      headers: { origin: "http://localhost:80", "sec-fetch-site": "same-origin" },
      payload: {},
    });
    assert.equal(ask.statusCode, 401);
    assert.equal(ask.json().code, "passcode_required");
    // The other account's own Daisy's credentials mean nothing here.
    assert.equal((await sessions(theirs.cli)).statusCode, 401);
    assert.equal((await sessions(theirs.ctx.issueToken())).statusCode, 401);
    const code = (
      await theirs.ctx.app.inject({
        method: "POST",
        url: "/api/web/open-code",
        headers: { authorization: `Bearer ${theirs.cli}` },
      })
    ).json().code;
    const wrong = await ctx.app.inject({ method: "POST", url: "/api/web/session", payload: { code } });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().code, "code_invalid");
    // Guessing: refused, and the guesses are audited.
    for (let i = 0; i < 3; i++)
      assert.equal(
        (await ctx.app.inject({ method: "POST", url: "/api/web/session", payload: { code: "A".repeat(22) } })).statusCode,
        401,
      );
    // The owner: `daisy open` (the command-line credential, 0600) → a link → a session.
    const mineCode = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/web/open-code",
        headers: { authorization: `Bearer ${mine.cli}` },
      })
    ).json();
    assert.match(mineCode.url, /\/#code=/);
    const ok = await ctx.app.inject({ method: "POST", url: "/api/web/session", payload: { code: mineCode.code } });
    assert.equal(ok.statusCode, 200);
    assert.equal((await sessions(ok.json().token)).statusCode, 200);
    // Used once.
    assert.equal(
      (await ctx.app.inject({ method: "POST", url: "/api/web/session", payload: { code: mineCode.code } })).statusCode,
      401,
    );
    // A web session is the web channel: /me says so; a CLI one says cli.
    const me = (t: string) =>
      ctx.app.inject({ url: "/api/me", headers: { authorization: `Bearer ${t}` } }).then((r) => r.json());
    assert.equal((await me(ok.json().token)).channel, "web");
    assert.equal((await me(mine.cli)).channel, "cli");
    // Logout ends it.
    await ctx.app.inject({ method: "DELETE", url: "/api/web/session", headers: { authorization: `Bearer ${ok.json().token}` } });
    assert.equal((await sessions(ok.json().token)).statusCode, 401);
  } finally {
    for (const s of [mine, theirs]) {
      await s.ctx.app.close();
      rmSync(s.dir, { recursive: true, force: true });
    }
  }
});

test("passcode off (a personal machine): the page gets a session without a code — only its own page, only locally", async () => {
  const s = await setup({ shared: false });
  const { ctx } = s;
  try {
    const ask = (headers: Record<string, string>) =>
      ctx.app.inject({ method: "POST", url: "/api/web/session", headers, payload: {} });
    // A script with no Origin: refused.
    assert.equal((await ask({})).statusCode, 401);
    const r = await ask({ origin: "http://localhost:80" });
    assert.equal(r.statusCode, 200);
    const token = r.json().token;
    const h = { authorization: `Bearer ${token}` };
    assert.equal((await ctx.app.inject({ url: "/api/sessions", headers: h })).statusCode, 200);
    // The owner turns the passcode on: that code-less session stops counting.
    const g = s.pin.grant("246810", "cli").grant;
    const on = await ctx.app.inject({
      method: "PUT",
      url: "/api/access/passcode",
      headers: { authorization: `Bearer ${s.cli}`, [PIN_GRANT_HEADER]: g },
      payload: { mode: "on" },
    });
    assert.equal(on.statusCode, 200);
    assert.equal(on.json().passcode.effective, true);
    assert.equal((await ctx.app.inject({ url: "/api/sessions", headers: h })).statusCode, 401);
    assert.equal((await ask({ origin: "http://localhost:80" })).statusCode, 401);
    // Without the PIN the setting does not change.
    const noPin = await ctx.app.inject({
      method: "PUT",
      url: "/api/access/passcode",
      headers: { authorization: `Bearer ${s.cli}` },
      payload: { mode: "off" },
    });
    assert.equal(noPin.statusCode, 403);
    assert.equal(noPin.json().code, "pin_required");
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("no PIN service: every 「放别人进来」 route is refused (fails closed)", async () => {
  const s = await setup({ pin: false });
  const { ctx } = s;
  try {
    for (const r of API_ROUTES.filter((x) => x.pin)) {
      const res = await ctx.app.inject({
        method: r.method,
        // P4-01: PIN routes with a path parameter (a contact's id).
        url: fillPath(r.path, Object.fromEntries(Object.keys(r.params.shape).map((k) => [k, "x-placeholder"]))),
        // D-40 ①: a read that wants the PIN on the command line only — asked there.
        headers: { authorization: `Bearer ${r.pinOn ? s.cli : ctx.issueToken()}`, [PIN_GRANT_HEADER]: "anything" },
        payload: r.method === "GET" ? undefined : {},
      });
      assert.equal(res.statusCode, 403, r.id);
      assert.equal(res.json().code, "pin_unavailable", r.id);
    }
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a route outside the table is refused; unknown paths are 404s; the session list needs a credential", async () => {
  const s = await setup();
  const { ctx } = s;
  try {
    // Registered after createApp, under /api, without a definition.
    await ctx.app.close();
  } catch {}
  const dir = mkdtempSync(join(tmpdir(), "daisy-access-undef-"));
  const ctx2 = await createApp({ pinGate: false, dataDir: dir, workspaceHome: dir, sharedHost: () => false });
  try {
    ctx2.app.get("/api/sneaky", async () => ({ secret: true }));
    const r = await ctx2.app.inject({
      url: "/api/sneaky",
      headers: { authorization: `Bearer ${ctx2.issueToken()}` },
    });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().code, "route_not_defined");
    assert.equal((await ctx2.app.inject({ url: "/api/no-such-thing" })).statusCode, 404);
  } finally {
    await ctx2.app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("S-1 / audit: every refusal is recorded (who, face, route, why) and no credential shows up anywhere", async () => {
  const s = await setup();
  const { ctx, cli } = s;
  try {
    const t = await runningTurn(s);
    const web = ctx.issueToken();
    const g = s.pin.grant("246810").grant;
    const replies: string[] = [];
    const go = async (o: any) => {
      const r = await ctx.app.inject(o);
      replies.push(r.body, JSON.stringify(r.headers));
      return r;
    };
    await go({ url: "/api/sessions" });
    await go({ method: "POST", url: "/api/approvals/a/respond", headers: { authorization: `Bearer ${cli}` }, payload: {} });
    await go({ url: `/api/sessions/${t.other}`, headers: { authorization: `Bearer ${t.ai}` } });
    await go({ url: "/api/sessions", headers: { authorization: `Bearer ${web}`, origin: "http://evil.example" } });
    await go({ method: "PUT", url: "/api/access/passcode", headers: { authorization: `Bearer ${web}` }, payload: { mode: "on" } });
    await go({ method: "POST", url: "/api/web/session", payload: { code: "B".repeat(22) } });
    const rows = ctx.store.all("SELECT user_id,action,target FROM audit WHERE action='access.denied'");
    const whys = rows.map((r) => JSON.parse(r.target).why);
    for (const why of ["unauthenticated", "channel_not_allowed", "not_own_session", "cross_site", "pin_required", "code_invalid"])
      assert.ok(whys.includes(why), `没有记下 ${why}`);
    const ai = rows.find((r) => JSON.parse(r.target).why === "not_own_session")!;
    assert.equal(ai.user_id, `ai:${t.own}`);
    assert.deepEqual(
      { ...JSON.parse(ai.target), target: undefined },
      { face: "local", channel: "ai", why: "not_own_session", target: undefined },
    );
    assert.match(JSON.parse(ai.target).target, /^session\.show GET /);
    const cliRow = rows.find((r) => JSON.parse(r.target).why === "channel_not_allowed")!;
    assert.equal(cliRow.user_id, "cli");
    // No credential, grant or code in the audit or in any answer.
    const everything = JSON.stringify(ctx.store.all("SELECT * FROM audit")) + replies.join("\n");
    for (const secret of [cli, web, t.ai, g, "B".repeat(22)])
      assert.ok(!everything.includes(secret), "凭据出现在审计或回答里");
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("S-3: credential files are the owner's only; a loose one refuses start-up", async () => {
  const s = await setup();
  const { ctx, dir } = s;
  try {
    await runningTurn(s);
    const mode = (p: string) => (readFileSync(p) && (require_stat(p) & 0o777));
    const keys = join(dir, "keys");
    if (process.platform !== "win32") assert.equal(require_stat(keys) & 0o777, 0o700);
    assert.deepEqual(require_dir(keys).sort(), ["cli-credential", "web-sessions.json"]);
    assert.equal(existsSync(join(keys, "identity-key.json")), false);
    for (const f of ["cli-credential"])
      if (process.platform !== "win32") assert.equal(mode(join(keys, f)), 0o600, f);
    for (const sid of require_dir(join(dir, "run", "ai")))
      if (process.platform !== "win32") assert.equal(mode(join(dir, "run", "ai", sid)), 0o600);
    if (process.platform !== "win32") assert.equal(require_stat(join(dir, "run", "ai")) & 0o777, 0o700);
  } finally {
    await ctx.app.close();
  }
  // Loosened: POSIX mode bits; Windows (P5-05) its ACL — Users may read.
  if (process.platform === "win32")
    execFileSync("icacls", [join(dir, "keys", "cli-credential"), "/grant", "*S-1-5-32-545:(R)"], { stdio: "ignore" });
  else chmodSync(join(dir, "keys", "cli-credential"), 0o644);
  await assert.rejects(
    createApp({ pinGate: false, dataDir: dir, workspaceHome: dir }),
    process.platform === "win32" ? /访问控制过宽/ : /权限 0644 过宽，须为 600 或更严/,
  );
  // A symbolic link in its place: refused (no following links to elsewhere).
  const real = join(dir, "elsewhere");
  writeFileSync(real, readFileSync(join(dir, "keys", "cli-credential")), { mode: 0o600 });
  rmSync(join(dir, "keys", "cli-credential"));
  // A symlink in its place: refused (no following links to elsewhere). Windows
  // without the symlink privilege (EPERM) cannot create the link at all; the
  // loose-file check above and the ACL check cover that platform.
  let linked = true;
  try {
    symlinkSync(real, join(dir, "keys", "cli-credential"));
  } catch (e: any) {
    if (process.platform === "win32" && (e.code === "EPERM" || e.code === "EACCES")) linked = false;
    else throw e;
  }
  if (linked) {
    await assert.rejects(
      createApp({ pinGate: false, dataDir: dir, workspaceHome: dir }),
      /符号链接/,
    );
    rmSync(join(dir, "keys", "cli-credential"));
  }
  writeFileSync(join(dir, "keys", "cli-credential"), "x", { mode: 0o600 });
  // A credential file replaced with junk: refused, with how to fix it.
  chmodSync(join(dir, "keys", "cli-credential"), 0o600);
  writeFileSync(join(dir, "keys", "cli-credential"), "not-a-credential\n");
  await assert.rejects(
    createApp({ pinGate: false, dataDir: dir, workspaceHome: dir }),
    /删掉它再启动/,
  );
  rmSync(dir, { recursive: true, force: true });
});

import { statSync, readdirSync, symlinkSync, mkdirSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { lsofListedAProcess, peerIsOwner, uidOfLoopbackClient } from "../packages/daisy/src/access/peer.ts";
import { translator as zhTranslator } from "../packages/contracts/src/i18n.ts";
import { shippedPacks as zhPacks } from "../packages/contracts/src/i18n-node.ts";
import { exemptText, routeText } from "../packages/contracts/src/api/route.ts";
/** P6-23a: the route table's text is in the packs; these assertions read the Chinese. */
const zh = zhTranslator(zhPacks(), "zh-CN");
const require_stat = (p: string) => statSync(p).mode;
const require_dir = (p: string) => readdirSync(p);

test("review H-1: a code-less session needs the asking process to be the owner's (a service account gets nothing)", async () => {
  const s = await setup({ shared: false, peerIsOwner: false });
  try {
    const r = await s.ctx.app.inject({
      method: "POST",
      url: "/api/web/session",
      headers: { origin: "http://localhost:80", "sec-fetch-site": "same-origin" },
      payload: {},
    });
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().code, "passcode_required");
    const row = s.ctx.store
      .all("SELECT target FROM audit WHERE action='access.denied'")
      .map((x) => JSON.parse(x.target))
      .find((t) => t.why === "passcode_required");
    assert.ok(row);
  } finally {
    await s.ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("review H-1: who holds the other end — /proc/net/tcp and lsof readings; a real child process of the owner passes", async () => {
  const table = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:7230 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000 100 0 0 10 0",
    "   1: 0100007F:D431 0100007F:7230 01 00000000:00000000 00:00000000 00000000   998        0 2 1 0000000000000000 20 4 30 10 -1",
    "   2: 0100007F:7230 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 3 1 0000000000000000 20 4 30 10 -1",
  ].join("\n");
  // Client port 0xD431 = 54321 → server 0x7230 = 29232: the client end is uid 998.
  assert.equal(uidOfLoopbackClient(table, 54321, 29232), 998);
  assert.equal(uidOfLoopbackClient(table, 54322, 29232), null);
  const t6 = [
    "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid",
    "   0: 0000000000000000FFFF00000100007F:D431 0000000000000000FFFF00000100007F:7230 01 00000000:00000000 00:00000000 00000000  1000 0 9",
  ].join("\n");
  assert.equal(uidOfLoopbackClient(t6, 54321, 29232), 1000);
  assert.equal(lsofListedAProcess("p4242\n"), true);
  assert.equal(lsofListedAProcess(""), false);
  assert.equal(lsofListedAProcess("f12\n"), false);
  // Not a real socket (an in-process request): never the owner.
  assert.equal(peerIsOwner({ raw: { socket: {} } }), false);
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  // The real check: a child process of this account asks over TCP.
  const dir = mkdtempSync(join(tmpdir(), "daisy-peer-"));
  const ctx = await createApp({ pinGate: false, dataDir: dir, workspaceHome: dir, sharedHost: () => false });
  try {
    await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (ctx.app.server.address() as any).port;
    const code = `const r=require("http").request({host:"127.0.0.1",port:${port},path:"/api/web/session",method:"POST",headers:{"content-type":"application/json",origin:"http://127.0.0.1:${port}"}},(s)=>{console.log(s.statusCode);s.resume()});r.end("{}")`;
    // Asynchronously: this process serves the request meanwhile.
    const child = spawn(process.execPath, ["-e", code]);
    let out = "",
      err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    await new Promise((ok) => child.once("exit", ok));
    assert.equal(out.trim(), "200", err);
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review M-3: a PIN grant works only for the credential that took it; the command line's is used up at once", async () => {
  const s = await setup();
  const { ctx, cli, pin } = s;
  try {
    const put = (token: string, grant: string) =>
      ctx.app.inject({
        method: "PUT",
        url: "/api/access/passcode",
        headers: { authorization: `Bearer ${token}`, [PIN_GRANT_HEADER]: grant },
        payload: { mode: "auto" },
      });
    const web = ctx.issueToken(),
      web2 = ctx.issueToken();
    // A web session's grant, used by the command line: refused — and back.
    const wg = pin.grant("246810", webHolder(web)).grant;
    const x1 = await put(cli, wg);
    assert.equal(x1.statusCode, 403);
    assert.equal(x1.json().code, "pin_required");
    const cg = pin.grant("246810", "cli").grant;
    const x2 = await put(web, cg);
    assert.equal(x2.statusCode, 403);
    assert.equal(x2.json().code, "pin_required");
    // Another web session's grant: refused.
    assert.equal((await put(web2, wg)).statusCode, 403);
    // Its own: through; the web session's grant lasts its few minutes.
    assert.equal((await put(web, wg)).statusCode, 200);
    assert.equal((await put(web, wg)).statusCode, 200);
    // The command line's: once.
    assert.equal((await put(cli, cg)).statusCode, 200);
    const again = await put(cli, cg);
    assert.equal(again.statusCode, 403);
    assert.equal(again.json().code, "pin_required");
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
  // A PinService without `consume`: the command line cannot use the PIN at all.
  const dir = mkdtempSync(join(tmpdir(), "daisy-noconsume-"));
  const p = pinDouble();
  delete (p as any).consume;
  const ctx2 = await createApp({ pinGate: false, dataDir: dir, workspaceHome: dir, pin: p, sharedHost: () => false });
  try {
    const cli2 = readFileSync(join(dir, "keys", "cli-credential"), "utf8").trim();
    const r = await ctx2.app.inject({
      method: "PUT",
      url: "/api/access/passcode",
      headers: { authorization: `Bearer ${cli2}`, [PIN_GRANT_HEADER]: p.grant("246810", "cli").grant },
      payload: { mode: "auto" },
    });
    assert.equal(r.statusCode, 403);
    const web = ctx2.issueToken();
    const ok = await ctx2.app.inject({
      method: "PUT",
      url: "/api/access/passcode",
      headers: { authorization: `Bearer ${web}`, [PIN_GRANT_HEADER]: p.grant("246810", webHolder(web)).grant },
      payload: { mode: "auto" },
    });
    assert.equal(ok.statusCode, 200);
  } finally {
    await ctx2.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review M-2: changes that got through are audited with face and channel, never a credential", async () => {
  const s = await setup();
  const { ctx, cli, pin } = s;
  try {
    const web = ctx.issueToken();
    const cat = (await ctx.app.inject({ url: "/api/catalog", headers: { authorization: `Bearer ${web}` } })).json();
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/sessions?note=x",
      headers: { authorization: `Bearer ${cli}` },
      payload: { agent: "claude", workspaceId: cat.workspaces[0].id, profileId: cat.profiles[0].id },
    });
    assert.equal(created.statusCode, 200);
    const g = pin.grant("246810", webHolder(web)).grant;
    await ctx.app.inject({
      method: "PUT",
      url: "/api/access/passcode",
      headers: { authorization: `Bearer ${web}`, [PIN_GRANT_HEADER]: g },
      payload: { mode: "on" },
    });
    const code = (await ctx.app.inject({ method: "POST", url: "/api/web/open-code", headers: { authorization: `Bearer ${cli}` } })).json().code;
    await ctx.app.inject({ method: "POST", url: "/api/web/session", payload: { code } });
    const rows = ctx.store.all("SELECT user_id,action,target FROM audit");
    const create = rows.find((r) => r.action === "api.session.create")!;
    assert.equal(create.user_id, "cli");
    assert.deepEqual(JSON.parse(create.target), { face: "local", channel: "cli", status: 200 });
    const pass = rows.find((r) => r.action === "api.settings.passcode")!;
    assert.deepEqual(JSON.parse(pass.target), { face: "local", channel: "web", status: 200 });
    const setting = rows.find((r) => r.action === "access.passcode")!;
    assert.equal(setting.user_id, "web");
    assert.deepEqual(JSON.parse(setting.target), { face: "local", channel: "web", mode: "on" });
    // The command line trading a code for a web session (5.11 accepts it)
    // leaves both halves: web.code by cli, web.session.open on the web.
    const wc = rows.find((r) => r.action === "web.code")!;
    assert.equal(wc.user_id, "cli");
    assert.equal(JSON.parse(wc.target).channel, "cli");
    assert.equal(JSON.parse(rows.find((r) => r.action === "web.session.open")!.target).channel, "web");
    // Reads are not audited; nothing secret anywhere.
    assert.ok(!rows.some((r) => r.action === "api.workspace.catalog"));
    const all = JSON.stringify(rows);
    for (const secret of [cli, web, g, code, "note=x"]) assert.ok(!all.includes(secret), secret);
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("review L-3 / L-5 / L-7: plugin routes outside the table, stale AI credentials, the session table when full", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-low-"));
  // A stale AI credential from a previous run: gone at start.
  mkdirSync(join(dir, "run", "ai"), { recursive: true });
  writeFileSync(join(dir, "run", "ai", "old-session"), "stale");
  const ctx = await createApp({ pinGate: false, dataDir: dir, workspaceHome: dir, sharedHost: () => false });
  try {
    assert.equal(existsSync(join(dir, "run", "ai", "old-session")), false);
    // A route registered outside the table, not under /api: refused too.
    ctx.app.get("/plugin-thing", async () => ({ secret: true }));
    const r = await ctx.app.inject({ url: "/plugin-thing" });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().code, "route_not_defined");
    // The terminal page's assets stay public (not a secret).
    assert.notEqual((await ctx.app.inject({ url: "/terminal-assets/nothing.js" })).json?.()?.code, "route_not_defined");
    // Full session table: code-less sessions go before ones made with a code.
    const keep = ctx.access.web.open("local", true).token;
    for (let i = 0; i < 250; i++) ctx.access.web.open("local", false);
    assert.ok(ctx.access.web.find(keep), "用口令换的会话被挤掉了");
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review L-7: failed code-less asks never use up the budget of the link `daisy open` printed", async () => {
  const s = await setup({ shared: true });
  const { ctx, cli } = s;
  try {
    const ask = (payload: any) =>
      ctx.app.inject({ method: "POST", url: "/api/web/session", headers: { origin: "http://localhost:80" }, payload });
    for (let i = 0; i < 25; i++) assert.ok([401, 429].includes((await ask({})).statusCode));
    assert.equal((await ask({})).statusCode, 429, "code-less asks are limited");
    const code = (
      await ctx.app.inject({ method: "POST", url: "/api/web/open-code", headers: { authorization: `Bearer ${cli}` } })
    ).json().code;
    assert.equal((await ask({ code })).statusCode, 200);
  } finally {
    await ctx.app.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});
