import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { DaisyClient } from "../packages/client/src/index.ts";

test("a session permission policy overrides the runner launch without changing the identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-session-permission-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const url = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const client = new DaisyClient(url, ctx.issueToken());
    const catalog = await client.catalog();
    const kimi = catalog.profiles.find((p) => p.agent === "kimi")!;
    const session = await client.create({
      agent: "kimi",
      title: "Session policy",
      profileId: kimi.id,
      workspaceId: catalog.workspaces[0]!.id,
    });
    await client.request(`/sessions/${session.id}`, "PATCH", {
      settings: { permissionPolicy: "auto" },
    });
    await client.send(session.id, "Hello", [], "session-policy-1");
    const node = JSON.parse(readFileSync(join(dir, "runner.json"), "utf8"));
    const claimed = await ctx.runnerApi(node.nodeId)("/claim", {});
    assert.equal(claimed.job.profile.permissionMode, "auto");
    assert.equal(
      JSON.parse(
        ctx.store.one("SELECT data FROM profiles WHERE id=?", kimi.id).data,
      ).permissionMode,
      undefined,
    );

    await client.request(`/sessions/${session.id}`, "PATCH", {
      settings: { permissionPolicy: null },
    });
    assert.equal(
      ctx.store.session(session.id)!.settings?.permissionPolicy,
      undefined,
    );

    const opencode = catalog.profiles.find((p) => p.agent === "opencode");
    if (opencode) {
      const other = await client.create({
        agent: "opencode",
        title: "Unsupported policy",
        profileId: opencode.id,
        workspaceId: catalog.workspaces[0]!.id,
      });
      await assert.rejects(
        client.request(`/sessions/${other.id}`, "PATCH", {
          settings: { permissionPolicy: "auto" },
        }),
        /权限模式|permission mode|permission/i,
      );
    }
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
