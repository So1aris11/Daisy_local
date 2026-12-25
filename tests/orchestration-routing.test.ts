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

test("role metadata guides explicit reuse, new roles, worktree checks and true parallelism", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-routing-"));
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
      title: "Role routing",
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
    const transport = service.call(main.id, "orchestrator_worker_ensure", {
      runId: run.id,
      name: "qg-transport",
      responsibilities: "Broker, SSH and remote paths",
      capabilities: ["broker", "ssh"],
      worktreePath: dir,
      instructions: "Keep transport context",
    });
    const same = service.call(main.id, "orchestrator_worker_ensure", {
      runId: run.id,
      name: "qg-transport",
      responsibilities: "Broker, SSH, QG MCP and remote paths",
    });
    assert.equal(same.session_id, transport.session_id);
    assert.deepEqual(same.capabilities, ["broker", "ssh"]);

    const first = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "Transport part one",
      prompt: "Implement the transport adapter",
      acceptance: "Adapter verified",
      routingMode: "reuse",
      workerName: "qg-transport",
      routingReason: "Same transport module",
      worktreePath: dir,
      dispatch: false,
    });
    const second = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "Transport part two",
      prompt: "Continue the same adapter",
      acceptance: "Continuation verified",
      routingMode: "reuse",
      workerName: "qg-transport",
      routingReason: "Reuse existing transport knowledge",
      worktreePath: dir,
      executionMode: "queue",
    });
    assert.equal(first.worker_session, second.worker_session);
    assert.equal(first.routing_mode, "reuse");
    assert.equal(second.execution_mode, "queue");
    assert.throws(
      () =>
        service.call(main.id, "orchestrator_task_create", {
          runId: run.id,
          title: "Conflicting parallel transport",
          prompt: "Modify the same adapter",
          acceptance: "Parallel verified",
          routingMode: "reuse",
          workerName: "qg-transport",
          executionMode: "parallel",
        }),
      /not in a valid state|状态不允许/,
    );
    assert.throws(
      () =>
        service.call(main.id, "orchestrator_task_create", {
          runId: run.id,
          title: "Wrong worktree",
          prompt: "Work in another tree",
          acceptance: "Mismatch rejected",
          routingMode: "reuse",
          workerName: "qg-transport",
          worktreePath: join(dir, "other"),
        }),
      /not in a valid state|状态不允许/,
    );

    const other = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "Independent UI task",
      prompt: "Build the workspace picker",
      acceptance: "UI verified",
      routingMode: "new",
      workerName: "qg-ui",
      routingReason: "Different responsibility and parallel work",
      executionMode: "parallel",
    });
    assert.notEqual(other.worker_session, transport.session_id);
    assert.equal(other.routing_mode, "new");

    service.call(transport.session_id, "orchestrator_report", {
      taskId: second.id,
      status: "ready",
      summary: "Transport adapter completed",
      evidence: "Focused tests pass",
      files: ["qg/transport.ts"],
    });
    const roster = service.call(main.id, "orchestrator_workers", {
      runId: run.id,
    });
    const transportView = roster.find(
      (worker: any) => worker.name === "qg-transport",
    );
    assert.equal(transportView.context_summary, "Transport adapter completed");
    assert.equal(transportView.currentTask.id, second.id);
    assert.equal(transportView.queuedTasks, 1);
    assert.equal(transportView.recentTasks.at(-1).files[0], "qg/transport.ts");
    assert.equal(
      roster.find((worker: any) => worker.name === "qg-ui").availability,
      "running",
    );

    service.call(main.id, "orchestrator_worker_ensure", {
      runId: run.id,
      name: "qg-transport",
      retired: true,
    });
    assert.throws(
      () =>
        service.call(main.id, "orchestrator_task_create", {
          runId: run.id,
          title: "Retired worker task",
          prompt: "Must not dispatch",
          acceptance: "Retirement enforced",
          routingMode: "reuse",
          workerName: "qg-transport",
        }),
      /not in a valid state|状态不允许/,
    );
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
