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

test("orchestration enforces worker ready, independent review, retry and role boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const client = injectedClient(ctx.app, ctx.issueToken());
    const catalog = await client.catalog();
    const main = await client.create({
      agent: "kimi",
      title: "Main",
      profileId: catalog.profiles.find((p) => p.agent === "kimi")!.id,
      workspaceId: catalog.workspaces[0]!.id,
    });
    const service = new OrchestrationService({
      store: ctx.store,
      createSession: sessionHelpers({
        store: ctx.store,
        opts: { dataDir: dir },
        usableNode: () => {},
      } as any).createSession,
      broadcast: (event) => event,
    });
    const run = service.createRun(
      ownerUser(),
      main.id,
      undefined,
      undefined,
      "manual",
    );
    assert.equal(run.main_session, main.id);
    assert.notEqual(run.reviewer_session, main.id);
    assert.equal(ctx.store.session(run.reviewer_session)!.agent, "kimi");
    assert.equal(
      JSON.parse(
        ctx.store.one(
          "SELECT data FROM profiles WHERE id=?",
          run.reviewer_profile,
        ).data,
      ).permissionMode,
      "plan",
    );
    assert.equal(
      ctx.store.session(main.id)!.settings?.permissionPolicy,
      "auto",
    );
    assert.equal(ctx.store.session(main.id)!.orchestration?.role, "main");
    assert.equal(
      ctx.store.session(run.reviewer_session)!.orchestration?.role,
      "reviewer",
    );

    const task = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "Implement a safe change",
      prompt: "Make the change and run its tests",
      acceptance: "The focused tests pass",
    });
    assert.equal(task.status, "running");
    assert.equal(task.attempt, 1);
    assert.equal(ctx.store.session(task.worker_session)!.agent, "deepseek");
    assert.notEqual(task.worker_session, run.reviewer_session);
    assert.equal(
      ctx.store.session(task.worker_session)!.settings?.permissionPolicy,
      "auto",
    );
    assert.equal(
      ctx.store.session(task.worker_session)!.orchestration?.role,
      "worker",
    );

    service.call(task.worker_session, "orchestrator_report", {
      taskId: task.id,
      status: "ready",
      summary: "Change and tests are ready",
      evidence: "npm test -- --runInBand",
      files: ["src/example.ts"],
    });
    assert.equal(service.view(run.id).tasks[0]!.status, "ready");
    assert.throws(
      () => service.call(main.id, "orchestrator_complete", { runId: run.id }),
      (error: any) => error.code === "orchestration_no_tasks",
    );

    service.call(main.id, "orchestrator_review", {
      runId: run.id,
      taskId: task.id,
    });
    assert.equal(service.view(run.id).tasks[0]!.status, "reviewing");
    assert.throws(
      () =>
        service.call(task.worker_session, "orchestrator_report", {
          taskId: task.id,
          status: "approved",
          summary: "self approve",
        }),
      /not in a valid state|状态不允许/,
    );

    service.call(run.reviewer_session, "orchestrator_report", {
      taskId: task.id,
      status: "rejected",
      summary: "Missing negative case",
      evidence: "The invalid input branch is untested",
      files: ["src/example.ts"],
    });
    assert.equal(service.view(run.id).tasks[0]!.status, "rejected");
    service.call(main.id, "orchestrator_dispatch", {
      runId: run.id,
      taskId: task.id,
    });
    assert.equal(service.view(run.id).tasks[0]!.attempt, 2);

    service.call(task.worker_session, "orchestrator_report", {
      taskId: task.id,
      status: "ready",
      summary: "Negative case added",
      evidence: "Both focused tests pass",
      files: ["src/example.ts", "tests/example.test.ts"],
    });
    service.call(main.id, "orchestrator_review", {
      runId: run.id,
      taskId: task.id,
    });
    service.call(run.reviewer_session, "orchestrator_report", {
      taskId: task.id,
      status: "approved",
      summary: "All acceptance criteria are covered",
      evidence: "Inspected both files and the two test results",
      files: ["src/example.ts", "tests/example.test.ts"],
    });
    // Fake Runner completion: reports do not themselves terminate a harness job.
    ctx.store.run("UPDATE jobs SET status='completed' WHERE session_id IN (?,?)",
      task.worker_session, run.reviewer_session);
    assert.equal(
      service.call(main.id, "orchestrator_complete", { runId: run.id }).status,
      "idle",
    );
    assert.throws(
      () =>
        service.call("another-session", "orchestrator_status", {
          runId: run.id,
        }),
      /not allowed|没有权限/,
    );

    const listed = await client.request("/orchestration/runs");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.status, "idle");
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
