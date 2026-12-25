import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { injectedClient } from "./fixtures/injected-client.ts";
import { OrchestrationService } from "../packages/daisy/src/orchestration/service.ts";
import { sessionHelpers } from "../packages/daisy/src/app/sessions.ts";
import { ownerUser } from "../packages/daisy/src/access/owner.ts";

test("orchestration roles accept supported ACP profiles without sharing sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-roles-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const client = injectedClient(ctx.app, ctx.issueToken());
    const catalog = await client.catalog();
    const profiles = catalog.profiles;
    const workspaceId = catalog.workspaces[0]!.id;
    const kimi = profiles.find((p) => p.agent === "kimi")!;
    const deepseek = profiles.find((p) => p.agent === "deepseek")!;
    const claude = profiles.find((p) => p.agent === "claude")!;
    const service = new OrchestrationService({
      store: ctx.store,
      createSession: sessionHelpers({
        store: ctx.store,
        opts: { dataDir: dir },
        usableNode: () => {},
      } as any).createSession,
      broadcast: (event) => event,
    });
    const create = (agent: any, profileId: string, title: string) =>
      client.create({ agent, profileId, workspaceId, title });

    const main = await create("kimi", kimi.id, "Kimi main");
    const run = service.createRun(
      ownerUser(),
      main.id,
      deepseek.id,
      undefined,
      "manual",
    );
    const reviewer = ctx.store.session(run.reviewer_session)!;
    assert.equal(reviewer.agent, "deepseek");
    assert.notEqual(reviewer.id, main.id);
    assert.equal(
      JSON.parse(
        ctx.store.one(
          "SELECT data FROM profiles WHERE id=?",
          run.reviewer_profile,
        ).data,
      ).permissionMode,
      "read-only",
    );

    const task = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "Kimi worker",
      prompt: "Do a scoped task",
      acceptance: "The reviewer can inspect it",
      agent: "kimi",
      profileId: kimi.id,
      dispatch: false,
    });
    assert.equal(task.agent, "kimi");
    assert.equal(task.profile_id, kimi.id);

    const dshMain = await create("deepseek", deepseek.id, "DSH main");
    const dshRun = service.createRun(
      ownerUser(),
      dshMain.id,
      kimi.id,
      kimi.id,
      "manual",
    );
    assert.equal(ctx.store.session(dshRun.reviewer_session)!.agent, "kimi");
    assert.equal(
      ctx.store.session(dshMain.id)!.settings?.orchestrationWorkerProfileId,
      kimi.id,
    );
    const dispatched = service.call(dshMain.id, "orchestrator_task_create", {
      runId: dshRun.id,
      title: "Kimi execution",
      prompt: "Perform the task",
      acceptance: "Independent approval",
    });
    const worker = ctx.store.session(dispatched.worker_session)!;
    assert.equal(worker.agent, "kimi");
    assert.notEqual(worker.id, dshRun.main_session);
    assert.throws(
      () => service.call(worker.id, "orchestrator_run_create", {}),
      /not allowed|没有权限/,
    );

    const native = await create("claude", claude.id, "Native main");
    assert.throws(
      () =>
        service.createRun(
          ownerUser(),
          native.id,
          undefined,
          undefined,
          "manual",
        ),
      /not allowed|没有权限/,
    );
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
