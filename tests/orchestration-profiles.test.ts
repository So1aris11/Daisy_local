import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { injectedClient } from "./fixtures/injected-client.ts";
import type { DaisyClient } from "../packages/client/src/index.ts";
import { OrchestrationService } from "../packages/daisy/src/orchestration/service.ts";
import { profileHelpers } from "../packages/daisy/src/app/profiles.ts";
import { sessionHelpers } from "../packages/daisy/src/app/sessions.ts";
import { ownerUser } from "../packages/daisy/src/access/owner.ts";
import { id } from "../packages/daisy/src/store/index.ts";
import { selectableProfiles } from "../packages/contracts/src/profile.ts";

function serviceFor(ctx: Awaited<ReturnType<typeof createApp>>, dir: string) {
  return new OrchestrationService({
    store: ctx.store,
    createSession: sessionHelpers({
      store: ctx.store,
      opts: { dataDir: dir },
      usableNode: () => {},
    } as any).createSession,
    broadcast: (event) => event,
  });
}

async function mainSession(
  client: DaisyClient,
  profileId: string,
  workspaceId: string,
  title: string,
) {
  return client.create({
    agent: "kimi",
    title,
    profileId,
    workspaceId,
  });
}

test("orchestration reviewer clones have their own id and are reused by label", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-profiles-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const client = injectedClient(ctx.app, ctx.issueToken());
    const catalog = await client.catalog();
    const source = catalog.profiles.find((p) => p.agent === "kimi")!;
    const sourceRow = ctx.store.one(
      "SELECT data FROM profiles WHERE id=?",
      source.id,
    );
    const sourceData = JSON.parse(sourceRow.data);
    const label =
      `Orchestration reviewer · ${sourceData.label || source.id}`.slice(0, 100);
    const service = serviceFor(ctx, dir);

    const first = await mainSession(
      client,
      source.id,
      catalog.workspaces[0]!.id,
      "First main",
    );
    const run = service.createRun(
      ownerUser(),
      first.id,
      undefined,
      undefined,
      "manual",
    );
    const reviewer = JSON.parse(
      ctx.store.one(
        "SELECT data FROM profiles WHERE id=?",
        run.reviewer_profile,
      ).data,
    );

    assert.equal(reviewer.id, run.reviewer_profile);
    assert.equal(reviewer.label, label);
    assert.equal(reviewer.labelDefault, false);
    assert.equal(reviewer.kind, "orchestration-reviewer");
    assert.equal(reviewer.permissionMode, "plan");
    assert.equal(reviewer.agent, "kimi");

    const second = await mainSession(
      client,
      source.id,
      catalog.workspaces[0]!.id,
      "Second main",
    );
    const next = service.createRun(
      ownerUser(),
      second.id,
      undefined,
      undefined,
      "manual",
    );
    assert.equal(next.reviewer_profile, run.reviewer_profile);
    assert.notEqual(next.reviewer_session, run.reviewer_session);

    const after = await client.catalog();
    const ids = after.profiles.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length);
    const viewed = after.profiles.filter((p) => p.id === run.reviewer_profile);
    assert.equal(viewed.length, 1);
    assert.equal(viewed[0]!.internal, true);
    assert.equal(viewed[0]!.label, label);
    assert.equal(viewed[0]!.labelDefault, false);
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy reviewer clones keep their row id and are hidden from ordinary identity choices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-legacy-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const client = injectedClient(ctx.app, ctx.issueToken());
    const catalog = await client.catalog();
    const source = catalog.profiles.find((p) => p.agent === "kimi")!;
    const sourceRow = ctx.store.one(
      "SELECT * FROM profiles WHERE id=?",
      source.id,
    );
    const legacyRowId = id();
    ctx.store.run(
      "INSERT INTO profiles(id,owner_id,node_id,data,secret) VALUES(?,?,?,?,?)",
      legacyRowId,
      sourceRow.owner_id,
      sourceRow.node_id,
      JSON.stringify({
        ...JSON.parse(sourceRow.data),
        permissionMode: "plan",
      }),
      sourceRow.secret,
    );

    const row = ctx.store.one("SELECT * FROM profiles WHERE id=?", legacyRowId);
    const view = profileHelpers({ store: ctx.store } as any).profileView(row);
    assert.equal(view.id, legacyRowId);
    assert.equal(view.internal, true);
    assert.equal(JSON.parse(row.data).id, source.id);

    const after = await client.catalog();
    const ids = after.profiles.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length);
    const legacy = after.profiles.find((p) => p.id === legacyRowId)!;
    assert.equal(legacy.internal, true);

    const selectable = selectableProfiles(after.profiles);
    assert.ok(selectable.every((p) => !p.internal));
    assert.ok(!selectable.some((p) => p.id === legacyRowId));
    assert.ok(selectable.some((p) => p.id === source.id));
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
