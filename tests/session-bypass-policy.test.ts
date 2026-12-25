import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { OWNER_ID } from "../packages/daisy/src/access/owner.ts";
import { permissionPolicyTarget } from "../packages/contracts/src/permission-policy.ts";
import { ownNode, runnerHeaders, runnerInject } from "./fixtures/runner-calls.ts";

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "daisy-session-bypass-"));
  const ctx = await createApp({
    pinGate: false, bootstrap: false, dataDir: dir,
    workspaceHome: dir, workspaceRoots: [dir],
  });
  const headers: Record<string, string> = { authorization: `Bearer ${ctx.issueToken()}` };
  const inject = runnerInject(ctx.app, ctx.runnerApi);
  const call = (method: any, path: string, payload?: any, auth = headers) =>
    inject({ method, url: `/api${path}`, payload, headers: auth });
  const node = ownNode(ctx.store, OWNER_ID, "test", "remote");
  const nh = runnerHeaders(node.id);
  await call("POST", "/runner/sync", { capabilities: {} }, nh);
  const workspace = (await call("POST", "/workspaces", {
    nodeId: node.id, label: "work", path: dir,
  })).json();
  const create = async (agent = "deepseek") => {
    const profile = (await call("POST", "/profiles", {
      nodeId: node.id, agent, label: agent, authMode: "subscription",
    })).json();
    const r = await call("POST", "/sessions", {
      agent, title: "Private worker", workspaceId: workspace.id, profileId: profile.id,
    });
    assert.equal(r.statusCode, 200, r.body);
    return { session: r.json(), profile };
  };
  return {
    ctx, call, create, nh,
    close: async () => {
      await ctx.app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("private session bypass survives save/read and reaches the runner without changing its identity", async () => {
  const f = await fixture();
  try {
    for (const agent of ["deepseek", "codex", "claude", "kimi"]) {
      const { session, profile } = await f.create(agent);
      const original = f.ctx.store.one("SELECT data FROM profiles WHERE id=?", profile.id).data;
      const saved = await f.call("PATCH", `/sessions/${session.id}`, {
        settings: { permissionPolicy: "bypass" },
      });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(saved.json().settings.permissionPolicy, "bypass");
      const read = await f.call("GET", `/sessions/${session.id}`);
      assert.equal(read.statusCode, 200, read.body);
      assert.equal(read.json().session.settings.permissionPolicy, "bypass");
      assert.equal(JSON.parse(f.ctx.store.one("SELECT data FROM sessions WHERE id=?", session.id).data).settings.permissionPolicy, "bypass");
      assert.equal(f.ctx.store.one("SELECT data FROM profiles WHERE id=?", profile.id).data, original);
      await f.call("POST", `/sessions/${session.id}/messages`, { text: "go", requestId: `bypass-${agent}` });
      const claimed = (await f.call("POST", "/runner/claim", {}, f.nh)).json().job;
      assert.equal(claimed.session.id, session.id);
      const target = permissionPolicyTarget(agent, "bypass")!;
      assert.equal(claimed.profile.permissionMode, target.permissionMode);
      if (target.sandboxMode) assert.equal(claimed.profile.sandboxMode, target.sandboxMode);
      await f.call("POST", `/runner/jobs/${claimed.id}/complete`, { status: "idle" }, {
        ...f.nh, "x-lease": claimed.lease,
      });
    }
  } finally { await f.close(); }
});

test("an unconfirmed page session cannot loosen a session's permission policy", async () => {
  const f = await fixture();
  try {
    const { session } = await f.create();
    const unconfirmed = f.ctx.access.web.open("local", true, { confirmed: false }).token;
    const r = await f.call("PATCH", `/sessions/${session.id}`, { settings: { permissionPolicy: "bypass" } }, {
      authorization: `Bearer ${unconfirmed}`,
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().code, "pin_confirm_required");
    // A confirmed owner page may: every conversation here is local and private.
    const ok = await f.call("PATCH", `/sessions/${session.id}`, { settings: { permissionPolicy: "bypass" } });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(f.ctx.store.session(session.id)!.settings?.permissionPolicy, "bypass");
  } finally { await f.close(); }
});
