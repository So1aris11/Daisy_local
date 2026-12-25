import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { DaisyClient } from "../packages/client/src/index.ts";
import type { Workspace } from "../packages/contracts/src/workspace.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function ensureThroughRunner(
  ctx: Awaited<ReturnType<typeof createApp>>,
  client: DaisyClient,
  nodeId: string,
  path: string,
) {
  const runner = ctx.runnerApi(nodeId);
  const pending = client.ensureWorkspace(nodeId, path);
  for (let i = 0; i < 200; i++) {
    const claim = await runner("/filesystem/claim", {});
    if (claim?.request) {
      await runner(
        `/filesystem/${claim.request.id}/complete`,
        { directory: { path, created: true } },
        claim.request.lease,
      );
      return pending;
    }
    await sleep(10);
  }
  throw Error("no filesystem request was claimed");
}

test("projects: validate paths, rename and edit, hide without deleting, restore on add", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-projects-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const node = ctx.store.one("SELECT id FROM nodes ORDER BY rowid LIMIT 1");
    ctx.store.run(
      "UPDATE nodes SET capabilities=?,last_seen=? WHERE id=?",
      JSON.stringify({ filesystem: { roots: [dir] } }),
      Date.now(),
      node.id,
    );
    const url = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const client = new DaisyClient(url, ctx.issueToken());
    const catalog = await client.catalog();
    const profile = catalog.profiles.find((p) => p.agent === "kimi")!;
    const first = join(dir, "first-project");
    mkdirSync(first);
    const made = await client.request<Workspace>("/workspaces", "POST", {
      nodeId: node.id,
      label: "First",
      path: first,
    });
    assert.equal(made.path, first);

    await assert.rejects(
      () =>
        client.request("/workspaces", "POST", {
          nodeId: node.id,
          label: "Relative",
          path: "relative/project",
        }),
      (e: any) => e.status === 400,
    );
    await assert.rejects(
      () =>
        client.request("/workspaces", "POST", {
          nodeId: node.id,
          label: "Outside",
          path: join(dir, "..", "outside-project"),
        }),
      (e: any) => e.status === 400,
    );
    await assert.rejects(
      () => client.request(`/workspaces/${made.id}`, "PATCH", {}),
      (e: any) => e.status === 400,
    );

    const renamed = await client.request<Workspace>(
      `/workspaces/${made.id}`,
      "PATCH",
      { label: "Renamed" },
    );
    assert.equal(renamed.label, "Renamed");
    assert.equal(renamed.path, first);

    const edited = join(dir, "edited-project");
    mkdirSync(edited);
    const moved = await client.request<Workspace>(
      `/workspaces/${made.id}`,
      "PATCH",
      { path: edited + sep },
    );
    assert.equal(moved.path, edited);
    assert.equal(moved.label, "Renamed");

    const session = await client.create({
      agent: profile.agent,
      title: "Project history",
      profileId: profile.id,
      workspaceId: made.id,
    });
    assert.equal(
      (await client.request(`/workspaces/${made.id}`, "DELETE")).ok,
      true,
    );
    assert.ok(existsSync(edited), "the project folder is kept");
    assert.equal(
      ctx.store.one("SELECT hidden_at FROM workspaces WHERE id=?", made.id)
        .hidden_at > 0,
      true,
    );
    assert.ok(
      !(await client.catalog()).workspaces.some((w) => w.id === made.id),
      "a hidden project leaves the catalog",
    );
    assert.equal(
      (await client.snapshot(session.id)).session.id,
      session.id,
      "an existing conversation still opens",
    );
    assert.ok((await client.sessions()).some((s) => s.id === session.id));

    const ensured = await ensureThroughRunner(ctx, client, node.id, edited);
    assert.equal(ensured.id, made.id);
    assert.equal(
      ctx.store.one("SELECT hidden_at FROM workspaces WHERE id=?", made.id)
        .hidden_at,
      null,
    );
    assert.ok(
      (await client.catalog()).workspaces.some((w) => w.id === made.id),
    );
    await client.request(`/workspaces/${made.id}`, "DELETE");

    const restored = await client.request<Workspace>("/workspaces", "POST", {
      nodeId: node.id,
      label: "Restored",
      path: edited,
    });
    assert.equal(restored.id, made.id);
    assert.equal(restored.label, "Restored");
    assert.equal(
      ctx.store.one("SELECT hidden_at FROM workspaces WHERE id=?", made.id)
        .hidden_at,
      null,
    );
    assert.ok(
      (await client.catalog()).workspaces.some((w) => w.id === made.id),
    );
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
