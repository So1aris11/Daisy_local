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

test("a main agent manages multiple workers concurrently and completes only after independent approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-workers-"));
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
      profileId: catalog.profiles.find((p) => p.agent === "kimi")!.id,
      workspaceId: catalog.workspaces[0]!.id,
      title: "Multiple workers",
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
    const tasks = [1, 2].map((n) =>
      service.call(main.id, "orchestrator_task_create", {
        runId: run.id,
        title: `Worker ${n}`,
        prompt: `Do part ${n}`,
        acceptance: `Part ${n} is verified`,
      }),
    );
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0].status, "running");
    assert.equal(tasks[1].status, "running");
    assert.notEqual(tasks[0].worker_session, tasks[1].worker_session);
    assert.throws(
      () => service.call(main.id, "orchestrator_complete", { runId: run.id }),
      (error: any) => error.code === "orchestration_no_tasks",
    );

    for (const [index, task] of tasks.entries()) {
      service.call(task.worker_session, "orchestrator_report", {
        taskId: task.id,
        status: "ready",
        summary: `Part ${index + 1} ready`,
        evidence: "Verified independently",
      });
      service.call(main.id, "orchestrator_review", {
        runId: run.id,
        taskId: task.id,
      });
      service.call(run.reviewer_session, "orchestrator_report", {
        taskId: task.id,
        status: "approved",
        summary: `Part ${index + 1} approved`,
        evidence: "Inspected the artifact",
      });
    }
    const view = service.call(main.id, "orchestrator_status", {
      runId: run.id,
    });
    assert.deepEqual(
      view.tasks.map((task: any) => task.status),
      ["approved", "approved"],
    );
    assert.equal(
      new Set(view.tasks.map((task: any) => task.worker_session)).size,
      2,
    );
    // Fake Runner facts: a final report does not terminate its harness process.
    for (const sessionId of [run.reviewer_session, ...tasks.map((task: any) => task.worker_session)])
      ctx.store.run("UPDATE jobs SET status='completed' WHERE session_id=?", sessionId);
    assert.equal(
      service.call(main.id, "orchestrator_complete", { runId: run.id }).status,
      "idle",
    );
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
