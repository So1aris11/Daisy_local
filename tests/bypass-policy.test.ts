// bypassPermissions (packages/daisy/src/approvals/bypass-policy.ts), local-only
// edition: nobody else can reach a conversation here — every session is
// local and private — so a private bypass identity is allowed as configured,
// while turns its owner did not start (a Daisy wake) launch without bypass.
// The public-agent/resident and team cases went with those removed systems.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { OWNER_ID } from "../packages/daisy/src/access/owner.ts";
import { ownNode, runnerHeaders, runnerInject } from "./fixtures/runner-calls.ts";

const BYPASS = { permissionMode: "never", sandboxMode: "danger-full-access" };
const options = (dir: string) => ({
  pinGate: false,
  dataDir: dir,
  bootstrap: false,
  workspaceHome: dir,
  workspaceRoots: [dir],
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "daisy-bypass-"));
  const f: any = { dir };
  f.ctx = await createApp(options(dir));
  const uid = OWNER_ID;
  f.uid = uid;
  // Always the current app (restart() swaps it).
  f.call = (method: any, url: string, payload?: any, headers?: any) =>
    runnerInject(f.ctx.app, f.ctx.runnerApi)({
      method,
      url: "/api" + url,
      payload,
      headers: headers ?? {
        authorization: "Bearer " + f.ctx.issueToken(),
      },
    });
  // P1-02: no enrolment — alice's own node goes in directly.
  const node = ownNode(f.ctx.store, uid, "alice", "remote");
  f.nh = runnerHeaders(node.id);
  await f.call("POST", "/runner/sync", { capabilities: {} }, f.nh);
  f.w = (
    await f.call("POST", "/workspaces", {
      nodeId: node.id,
      label: "work",
      path: dir,
    })
  ).json();
  f.profile = async (label: string, agent = "codex") =>
    (
      await f.call("POST", "/profiles", {
        nodeId: node.id,
        agent,
        label,
        authMode: "subscription",
      })
    ).json();
  /** Claude Code offers no bypass in Daisy: a row older code or a hand edit left. */
  f.claudeBypass = (pid: string) =>
    f.ctx.store.run(
      "UPDATE profiles SET data=json_set(data,'$.permissionMode','bypassPermissions') WHERE id=?",
      pid,
    );
  f.create = async (profileId: string, extra: any = {}, agent = "codex") => {
    const r = await f.call("POST", "/sessions", {
      title: "solo",
      agent,
      workspaceId: f.w.id,
      profileId,
      ...extra,
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  /** A resident's record, written directly (no resident routes until stage 4). */
  f.resident = async (profileId: string, agent = "codex") => {
    const s = await f.create(profileId, {}, agent);
    f.ctx.store.save({
      ...f.ctx.store.session(s.id),
      kind: "resident",
      resident: {
        purpose: "盯构建",
        autoCompactTokens: null,
        maxTurnMinutes: null,
        dailyTurns: null,
        scope: { tasks: "bound" },
        createdAt: Date.now(),
      },
    });
    return f.ctx.store.session(s.id);
  };
  f.claim = async () =>
    (await f.call("POST", "/runner/claim", {}, f.nh)).json().job;
  f.finish = (job: any) =>
    f.call(
      "POST",
      `/runner/jobs/${job.id}/complete`,
      { status: "idle" },
      { ...f.nh, "x-lease": job.lease },
    );
  f.send = (sid: string, requestId: string) =>
    f.call("POST", `/sessions/${sid}/messages`, { requestId, text: "go" });
  f.data = (pid: string) =>
    JSON.parse(f.ctx.store.one("SELECT data FROM profiles WHERE id=?", pid).data);
  f.restart = async () => {
    await f.ctx.app.close();
    f.ctx = await createApp(options(dir));
  };
  f.close = async () => {
    await f.ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return f;
}

test("a bypass identity: sessions are local-only (no visibility fields) and their owner's turns run as configured", async () => {
  const f = await fixture();
  try {
    const p = await f.profile("wild");
    const patched = await f.call("PATCH", `/profiles/${p.id}`, BYPASS);
    assert.equal(patched.statusCode, 200, patched.body);
    // Local-only: there is no visibility/public-agent switch any more, and
    // no visibility record is written. A stray visibility field is refused by
    // the session body schema (only the local fields are accepted).
    const s = await f.create(p.id);
    const asked = await f.create(p.id, { requestId: "bypass-public-01" });
    for (const x of [s, asked]) {
      const saved: any = f.ctx.store.session(x.id);
      assert.equal(saved.initialVisibility, undefined);
      assert.equal(saved.visibility, undefined);
      assert.equal(saved.visibleTo, undefined);
    }
    // A legacy client still sending visibility/public: the field is ignored
    // and nothing about visibility is recorded for the new session.
    const stray = await f.call("POST", "/sessions", {
      title: "solo",
      agent: "codex",
      workspaceId: f.w.id,
      profileId: p.id,
      visibility: "public",
      requestId: "bypass-stray-01",
    });
    assert.equal(stray.statusCode, 200, stray.body);
    const straySaved: any = f.ctx.store.session(stray.json().id);
    assert.equal(straySaved.visibility, undefined);
    assert.equal(straySaved.visibleTo, undefined);
    assert.equal(straySaved.initialVisibility, undefined);
    // The same requestId replays the same session.
    const again = await f.call("POST", "/sessions", {
      title: "solo",
      agent: "codex",
      workspaceId: f.w.id,
      profileId: p.id,
      requestId: "bypass-public-01",
    });
    assert.equal(again.json().id, asked.id);
    assert.equal(again.json().duplicate, true);
    await f.send(s.id, "bypass-owner-01");
    const job = await f.claim();
    assert.equal(job.session.id, s.id);
    assert.equal(job.profile.permissionMode, "never");
    assert.equal(job.profile.sandboxMode, "danger-full-access");
    await f.finish(job);
    // Switching a private session to a bypass identity is not refused for it.
    const plainC = await f.profile("plain-c", "claude"),
      wildC = await f.profile("wild-c", "claude");
    f.claudeBypass(wildC.id);
    const s2 = await f.create(plainC.id, {}, "claude");
    const sw = await f.call("POST", `/sessions/${s2.id}/identity`, {
      profileId: wildC.id,
    });
    // Past the bypass check: it stops at the next one (this fake node's
    // Runner did not declare the identity carry).
    assert.doesNotMatch(sw.body, /跳过所有权限确认/);
    assert.equal(sw.json().code, "runner_outdated");
  } finally {
    await f.close();
  }
});

test("a turn its owner did not start (a Daisy wake) launches without bypass", async () => {
  const f = await fixture();
  try {
    const p = await f.profile("wild");
    await f.call("PATCH", `/profiles/${p.id}`, BYPASS);
    const s = await f.create(p.id);
    f.ctx.wakes.queue(s.id, "owner-approval:x:expired", "【事件】过期", null);
    const job = await f.claim();
    assert.equal(job.session.id, s.id);
    assert.equal(job.profile.permissionMode, undefined);
    assert.equal(job.profile.sandboxMode, undefined);
  } finally {
    await f.close();
  }
});
