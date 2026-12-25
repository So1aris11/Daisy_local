/**
 * ADR-164 §1 (audit D-RK-A01, D-RK-D02): resetting the PIN needs the owner
 * in person — the command line's credential (which the owner's AI reads)
 * and a `{confirm:true}` body are not enough.
 *
 *   1. This computer's own password window (asked by Daisy's process, not
 *      by the command) — yes: the reset and the new PIN take effect in one
 *      step; no / no answer: nothing changes.
 *   2. Where the system can ask nobody: the reset waits 72 hours, every
 *      page says so (`pinStatus.reset`), and any of the owner's local entries
 *      can cancel it. Local-only edition: there is no paired device and no
 *      confirm route, so nothing can make it take effect sooner.
 *   3. When it takes effect every running and waiting turn stops, and what
 *      a reset has always taken back is taken back.
 *
 * Each refusal below failed before the fix (the reset went through on the
 * command line's credential alone, and the next `pin set` was anyone's).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { PIN_GRANT_HEADER } from "../packages/daisy/src/access/pin-seam.ts";
import { PIN_LIMITS } from "../packages/contracts/src/limits.ts";
import { systemOwnerPresence, type RunResult } from "../packages/daisy/src/access/owner-presence.ts";
import { presenceDouble } from "./fixtures/owner-presence.ts";
import { runnerHeaders, runnerInject } from "./fixtures/runner-calls.ts";

const PIN = "246810";
/** The PIN whoever asks for the reset wants in force (the AI's, in the attack). */
const THEIRS = "135790";
const PAGE = "http://localhost:7541";

async function setup(first: Parameters<typeof presenceDouble>[0] = "denied") {
  const dir = mkdtempSync(join(tmpdir(), "daisy-pin-reset-"));
  const presence = presenceDouble(first);
  const ctx = await createApp({
    pinGate: false,
    dataDir: dir,
    workspaceHome: dir,
    workspaceRoots: [dir],
    sharedHost: () => false,
    peerIsOwner: () => true,
    ownerPresence: presence,
  });
  const cli = { authorization: `Bearer ${readFileSync(join(dir, "keys", "cli-credential"), "utf8").trim()}` };
  const webToken = ctx.issueToken();
  const web = { authorization: `Bearer ${webToken}` };
  const call = (method: string, url: string, headers: Record<string, string>, payload?: unknown) =>
    ctx.app.inject({ method: method as any, url, headers, ...(payload !== undefined ? { payload: payload as any } : {}) });
  assert.equal((await call("POST", "/api/pin", web, { pin: PIN })).statusCode, 200);
  /** Is `pin` the PIN in force? (A wrong try counts toward the lock: few per test.) */
  const works = async (pin: string) => (await call("POST", "/api/pin/grant", web, { pin })).statusCode === 200;
  const grant = async (headers: Record<string, string>, pin = PIN) => {
    const r = await call("POST", "/api/pin/grant", headers, { pin });
    assert.equal(r.statusCode, 200, r.body);
    return { ...headers, [PIN_GRANT_HEADER]: r.json().grant as string };
  };
  const status = async () => (await call("GET", "/api/pin", web)).json();
  const audit = (like: string) => (ctx.store.all("SELECT action,target FROM audit WHERE action LIKE ? ORDER BY created, rowid", like) as any[]).map((r) => r.action);
  const close = async () => {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, ctx, presence, cli, web, webToken, call, works, grant, status, audit, close };
}

test("D-RK-A01: the command line's credential and {confirm:true} reset nothing — the person at this computer is asked, and without their yes the PIN, the grants and everything else stay", async () => {
  const s = await setup("denied");
  try {
    // Something a reset would take back: a PIN grant of the owner's web page.
    const before = await s.grant(s.web);
    const changed = await s.call("PUT", "/api/access/passcode", before, { mode: "auto" });
    assert.equal(changed.statusCode, 200, changed.body);
    // The old request (no new PIN) is no longer a reset at all.
    const old = await s.call("POST", "/api/pin/reset", s.cli, { confirm: true });
    assert.equal(old.statusCode, 400, old.body);
    // The attack: the AI, with the command line's credential, asks for a reset to a PIN it knows.
    const r = await s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: THEIRS, code: "4821" });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().code, "pin_reset_denied");
    // The person was asked by Daisy's own process — with the code, and what it is about.
    assert.equal(s.presence.asked.length, 1);
    assert.match(s.presence.asked[0]!.prompt, /4821/);
    assert.match(s.presence.asked[0]!.prompt, /PIN/);
    assert.equal(s.presence.asked[0]!.timeoutMs, PIN_LIMITS.resetCheckTimeoutMs);
    // Nothing changed.
    const st = await s.status();
    assert.equal(st.set, true);
    assert.equal(st.resetAt, null);
    assert.equal(st.reset, null);
    assert.equal(await s.works(PIN), true, "the owner's PIN is still the PIN");
    assert.equal(await s.works(THEIRS), false, "the asker's PIN never came into force");
    assert.equal(
      (await s.call("PUT", "/api/access/passcode", before, { mode: "auto" })).statusCode,
      200,
      "the web page's grant was not taken back",
    );
    assert.deepEqual(s.audit("pin.reset%"), ["pin.reset.request", "pin.reset.denied"]);
    assert.ok(!JSON.stringify(s.ctx.store.all("SELECT * FROM audit")).includes(THEIRS), "the audit never holds a PIN");
    assert.equal(s.ctx.store.one("SELECT verifier FROM pin_reset_requests").verifier, "", "the refused PIN's check value is not kept");
    // Asking again at once is held off (no stream of windows at the owner).
    const again = await s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: THEIRS });
    assert.equal(again.statusCode, 429, again.body);
    assert.equal(again.json().code, "pin_reset_cooldown");
    assert.equal(s.presence.asked.length, 1);
    // Only the command line on this machine may even ask.
    const fromWeb = await s.call("POST", "/api/pin/reset", s.web, { confirm: true, pin: THEIRS });
    assert.equal(fromWeb.json().code, "channel_not_allowed");
  } finally {
    await s.close();
  }
});

test("D-RK-A01: with the person's yes the reset and the new PIN take effect in one step — never a moment with no PIN for someone else to set theirs; running turns stop", async () => {
  const s = await setup("verified");
  try {
    // A turn is running, another message waits behind it.
    const inject = runnerInject(s.ctx.app, s.ctx.runnerApi);
    const cat = (await s.call("GET", "/api/catalog", s.web)).json();
    const made = await s.call("POST", "/api/sessions", s.web, { agent: "claude", workspaceId: cat.workspaces[0].id, profileId: cat.profiles.find((p: any) => p.agent === "claude").id });
    const sid = made.json().id as string;
    await s.call("POST", `/api/sessions/${sid}/messages`, s.web, { text: "先跑着", requestId: "req-reset-0001" });
    const nodeId = JSON.parse(readFileSync(join(s.dir, "runner.json"), "utf8")).nodeId;
    const claimed = (await inject({ method: "POST", url: "/api/runner/claim", payload: {}, headers: runnerHeaders(nodeId) })).json();
    assert.equal(claimed.job.session.id, sid);
    const queued = await s.call("POST", `/api/sessions/${sid}/messages`, s.web, { text: "排在后面", requestId: "req-reset-0002", delivery: "queue" });
    assert.equal(queued.statusCode, 200, queued.body);
    const before = await s.grant(s.web);

    const r = await s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: THEIRS, code: "1234" });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json(), { ok: true, state: "done", check: "system", effectiveAt: null });
    const st = await s.status();
    assert.equal(st.set, true, "a PIN is in force the whole time");
    assert.equal(st.resetVia, "cli");
    assert.equal(st.reset, null);
    assert.equal(await s.works(THEIRS), true);
    assert.equal(await s.works(PIN), false);
    // Nobody can "set the first PIN" after it: there is one.
    const set = await s.call("POST", "/api/pin", s.cli, { pin: "999999" });
    assert.equal(set.json().code, "pin_old_required");
    // A grant bought under the old PIN is gone: PIN-guarded changes ask again.
    const stale = await s.call("PUT", "/api/access/passcode", before, { mode: "auto" });
    assert.equal(stale.statusCode, 403, stale.body);
    assert.equal(stale.json().code, "pin_required");
    // The running turn is flagged to stop, the waiting one is withdrawn.
    const jobs = s.ctx.store.all("SELECT status,cancel FROM jobs WHERE session_id=? ORDER BY created", sid) as any[];
    assert.equal(jobs[0].cancel, 1, "the running turn is told to stop");
    assert.equal(jobs[1].status, "interrupted", "the waiting one does not start");
    // What a reset has always taken back was taken back, and it is all on record.
    const actions = s.audit("pin.reset%");
    for (const a of ["pin.reset.request", "pin.reset.revoke", "pin.reset", "pin.reset.confirmed"]) assert.ok(actions.includes(a), `audit has ${a}: ${actions}`);
    assert.match(s.ctx.store.one("SELECT target FROM audit WHERE action='pin.reset.confirmed'").target, /"by":"system"/);
  } finally {
    await s.close();
  }
});

test("D-RK-A01: where the system can ask nobody, a reset waits 72 hours — the pages say so, the owner cancels it from any entry, and only then-due resets take effect", async () => {
  const s = await setup();
  try {
    s.presence.none = true;
    assert.equal((await s.status()).resetCheck, "wait");
    const r = await s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: THEIRS });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().state, "waiting");
    const wait = r.json().effectiveAt - Date.now();
    assert.ok(wait > PIN_LIMITS.resetDelayMs - 60_000 && wait <= PIN_LIMITS.resetDelayMs, `72 hours, not ${wait}`);
    assert.equal(PIN_LIMITS.resetDelayMs, 72 * 3600_000);
    // Nothing changed yet; every page is told (the banner reads this).
    assert.equal(await s.works(PIN), true);
    const st = await s.status();
    assert.equal(st.reset.check, "wait");
    assert.equal(st.reset.via, "cli");
    assert.equal(st.reset.effectiveAt, r.json().effectiveAt);
    // One at a time: a second ask does not move the date or replace the PIN.
    const second = await s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: "777777" });
    assert.equal(second.statusCode, 409, second.body);
    assert.equal(second.json().code, "pin_reset_pending");
    // Local-only: there is no confirm route (a paired device used to hurry a
    // waiting reset). Neither local entry can confirm it; the command line
    // and the web page can only cancel.
    for (const h of [s.cli, s.web]) {
      const c = await s.call("POST", "/api/pin/reset/confirm", h);
      assert.equal(c.statusCode, 404, c.body);
    }
    // Not due: reading the status does not apply it.
    assert.equal((await s.status()).reset.check, "wait");
    assert.equal(await s.works(THEIRS), false);
    // The owner cancels (the web page here; the command line may too).
    const cancel = await s.call("POST", "/api/pin/reset/cancel", s.web);
    assert.deepEqual(cancel.json(), { ok: true, cancelled: true });
    assert.equal((await s.status()).reset, null);
    assert.deepEqual((await s.call("POST", "/api/pin/reset/cancel", s.cli)).json(), { ok: true, cancelled: false });
    // Even made due by hand afterwards, a cancelled request never applies.
    s.ctx.store.run("UPDATE pin_reset_requests SET effective_at=1");
    assert.equal((await s.status()).reset, null);
    assert.equal(await s.works(PIN), true);
    assert.deepEqual(s.audit("pin.reset%"), ["pin.reset.request", "pin.reset.refused", "pin.reset.cancel"]);

    // A request nobody cancelled takes effect when its time has come.
    assert.equal((await s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: THEIRS })).statusCode, 200);
    s.ctx.store.run("UPDATE pin_reset_requests SET effective_at=? WHERE state='pending'", Date.now() - 1);
    const after = await s.status();
    assert.equal(after.reset, null);
    assert.equal(after.resetVia, "cli");
    assert.equal(await s.works(THEIRS), true);
    assert.match(s.ctx.store.one("SELECT target FROM audit WHERE action='pin.reset.confirmed'").target, /"by":"wait"/);
  } finally {
    await s.close();
  }
});

test("D-RK-A01: cancelling while this computer's password window is up closes it — and nothing is reset even if the answer then comes", async () => {
  const s = await setup("verified");
  try {
    s.presence.holdNext();
    const pending = s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: THEIRS });
    for (let i = 0; i < 100 && !s.presence.asked.length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await s.status()).reset.check, "system", "the pages say a window is up");
    assert.deepEqual((await s.call("POST", "/api/pin/reset/cancel", s.web)).json(), { ok: true, cancelled: true });
    const r = await pending;
    assert.notEqual(r.statusCode, 200, r.body);
    assert.equal(await s.works(PIN), true);
    assert.equal(await s.works(THEIRS), false);
    // Ask / cancel / ask again does not put window after window in front of the person.
    const again = await s.call("POST", "/api/pin/reset", s.cli, { confirm: true, pin: THEIRS });
    assert.equal(again.json().code, "pin_reset_cooldown", again.body);
    assert.equal(s.presence.asked.length, 1);
  } finally {
    await s.close();
  }
});

// ── the system's own check (access/owner-presence.ts), with a fake helper ──

const ended = (o: Partial<RunResult>): RunResult => ({ code: null, stderr: "", spawnError: false, killed: false, ...o });

function mac(result: RunResult, o: { ms?: number; session?: string; groups?: string[] } = {}) {
  const calls: { file: string; args: string[] }[] = [];
  let t = 1_000_000;
  const p = systemOwnerPresence({
    platform: "darwin",
    env: {},
    allowInTests: true,
    exists: () => true,
    sessionType: async () => o.session ?? "Aqua",
    groups: async () => o.groups ?? ["staff", "admin"],
    now: () => t,
    run: async (file, args) => {
      calls.push({ file, args });
      t += o.ms ?? 5000;
      return result;
    },
  });
  return { p, calls };
}

test("the system's check (macOS): only the system's own yes, given no faster than a person types, counts; a no, a timeout or a killed helper is no; only \"cannot ask anyone\" falls back to the wait", async () => {
  const ask = (p: ReturnType<typeof mac>["p"]) => p.verify({ prompt: 'He said "reset" \\ now', timeoutMs: 1000 });
  const yes = mac(ended({ code: 0 }));
  assert.equal(await ask(yes.p), "verified");
  assert.equal(yes.p.kind(), "macos");
  // The helper is the system's, by absolute path; the prompt is an argument, never script text.
  assert.equal(yes.calls[0]!.file, "/usr/bin/osascript");
  assert.equal(yes.calls[0]!.args.at(-1), 'He said "reset" \\ now');
  assert.ok(!yes.calls[0]!.args.slice(0, -1).join(" ").includes("He said"));
  assert.ok(yes.calls[0]!.args.join(" ").includes("with administrator privileges"));
  // A yes faster than anyone types: nobody was asked (a cached or password-less right).
  assert.equal(await ask(mac(ended({ code: 0 }), { ms: 50 }).p), "unavailable");
  // The person cancelled / the password was refused / the window timed out / the helper was killed.
  assert.equal(await ask(mac(ended({ code: 1, stderr: "execution error: User canceled. (-128)" })).p), "denied");
  assert.equal(await ask(mac(ended({ code: 1, stderr: "execution error: … (-60005)" })).p), "denied");
  assert.equal(await ask(mac(ended({ killed: true })).p), "denied");
  assert.equal(await ask(mac(ended({ code: 1, stderr: "something nobody expected" })).p), "denied");
  // The system itself says it cannot show a window.
  assert.equal(await ask(mac(ended({ code: 1, stderr: "execution error: No user interaction allowed. (-1713)" })).p), "unavailable");
  assert.equal(await ask(mac(ended({ spawnError: true })).p), "unavailable");
  // No desktop session, or not an administrator: there is no check here (and the helper is never run).
  for (const o of [{ session: "Background" }, { groups: ["staff"] }]) {
    const none = mac(ended({ code: 0 }), o);
    await none.p.ready;
    assert.equal(none.p.kind(), "none");
    assert.equal(await ask(none.p), "unavailable");
    assert.equal(none.calls.length, 0);
  }
});

test("the system's check (Linux, a desktop with a polkit agent): pkexec's own codes; no display or not an administrator → none; under `node --test` the real system is never asked", async () => {
  const linux = (result: RunResult, env: Record<string, string> = { DISPLAY: ":0" }, groups = ["me", "sudo"]) => {
    const calls: { file: string; args: string[] }[] = [];
    let t = 0;
    const p = systemOwnerPresence({
      platform: "linux",
      env,
      allowInTests: true,
      exists: (f) => f.startsWith("/usr/bin/"),
      groups: async () => groups,
      now: () => t,
      run: async (file, args) => {
        calls.push({ file, args });
        t += 4000;
        return result;
      },
    });
    return { p, calls };
  };
  const ask = (p: ReturnType<typeof linux>["p"]) => p.verify({ prompt: "x", timeoutMs: 1000 });
  const yes = linux(ended({ code: 0 }));
  assert.equal(await ask(yes.p), "verified");
  assert.deepEqual(yes.calls[0], { file: "/usr/bin/pkexec", args: ["--disable-internal-agent", "/usr/bin/true"] });
  assert.equal(await ask(linux(ended({ code: 126 })).p), "denied");
  assert.equal(await ask(linux(ended({ code: 127 })).p), "unavailable");
  for (const none of [linux(ended({ code: 0 }), {}), linux(ended({ code: 0 }), { DISPLAY: ":0" }, ["me"])]) {
    await none.p.ready;
    assert.equal(none.p.kind(), "none");
    assert.equal(none.calls.length, 0);
  }
  // This very test process: whatever the machine, nothing real is asked.
  const real = systemOwnerPresence({ run: async () => assert.fail("the real system must not be asked under node --test") });
  await real.ready;
  assert.equal(real.kind(), "none");
  assert.equal(await real.verify({ prompt: "x", timeoutMs: 10 }), "unavailable");
});
