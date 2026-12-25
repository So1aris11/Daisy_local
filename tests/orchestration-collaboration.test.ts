import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { injectedClient } from "./fixtures/injected-client.ts";
import { OrchestrationService } from "../packages/daisy/src/orchestration/service.ts";
import { sessionHelpers } from "../packages/daisy/src/app/sessions.ts";
import { ownerUser } from "../packages/daisy/src/access/owner.ts";

test("named workers persist across tasks and exchange asynchronous messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-collaboration-"));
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
      title: "Persistent team",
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
    const builder = service.call(main.id, "orchestrator_worker_ensure", {
      runId: run.id,
      name: "builder",
      instructions: "Implement focused changes",
    });
    assert.equal(builder.name, "builder");
    assert.equal(builder.instructions, "Implement focused changes");
    assert.equal(
      service.call(main.id, "orchestrator_worker_ensure", {
        runId: run.id,
        name: "builder",
      }).session_id,
      builder.session_id,
    );

    const first = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "First small task",
      prompt: "Implement the first part",
      acceptance: "First part verified",
      workerName: "builder",
      dispatch: false,
    });
    const second = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "Second small task",
      prompt: "Implement the next part",
      acceptance: "Second part verified",
      workerName: "builder",
    });
    assert.equal(first.worker_session, builder.session_id);
    assert.equal(second.worker_session, builder.session_id);
    assert.equal(second.worker_name, "builder");
    assert.equal(first.status, "pending");
    assert.equal(second.status, "running");

    service.call(main.id, "orchestrator_worker_ensure", {
      runId: run.id,
      name: "tester",
    });
    const toMain = service.call(
      builder.session_id,
      "orchestrator_message_send",
      {
        runId: run.id,
        to: "main",
        body: "The first part is ready for clarification",
      },
    );
    const toTester = service.call(
      builder.session_id,
      "orchestrator_message_send",
      {
        runId: run.id,
        to: "tester",
        body: "Please review the shared parser next",
      },
    );
    assert.equal(toMain.recipient_session, main.id);
    assert.equal(toTester.sender_session, builder.session_id);

    const mainJob = ctx.store.one(
      "SELECT text FROM jobs WHERE session_id=? AND request_id=?",
      main.id,
      `orchestration-message:${toMain.id}`,
    );
    assert.match(mainJob.text, /builder/);
    assert.match(mainJob.text, /ready for clarification/);
    const roster = service.call(builder.session_id, "orchestrator_workers", {
      runId: run.id,
    });
    assert.deepEqual(
      roster.map((worker: any) => worker.name),
      ["builder", "tester"],
    );
    const status = service.call(builder.session_id, "orchestrator_status", {
      runId: run.id,
    });
    assert.equal(status.workers.length, 2);
    assert.equal(status.messages.length, 2);

    const legacy = service.call(main.id, "orchestrator_task_create", {
      runId: run.id,
      title: "Legacy one-off task",
      prompt: "Keep the original isolated behavior",
      acceptance: "Original behavior preserved",
    });
    const legacyMessage = service.call(
      legacy.worker_session,
      "orchestrator_message_send",
      { runId: run.id, to: "main", body: "Legacy workers can coordinate too" },
    );
    assert.equal(legacyMessage.recipient_session, main.id);
    assert.equal(
      service.call(legacy.worker_session, "orchestrator_status", {
        runId: run.id,
      }).messages.length,
      3,
    );
    writeFileSync(join(dir, "review-proof.txt"), "proof");
    const checked = service.call(
      run.reviewer_session,
      "orchestrator_file_check",
      {
        runId: run.id,
        path: "review-proof.txt",
        expectedText: "proof",
      },
    );
    assert.equal(checked.matches, true);
    assert.equal(checked.trailingNewline, false);
    assert.equal(
      service.call(run.reviewer_session, "orchestrator_status", {
        runId: run.id,
      }).messages.length,
      3,
    );
    assert.throws(
      () =>
        service.call(run.reviewer_session, "orchestrator_message_send", {
          runId: run.id,
          to: "builder",
          body: "Join the implementation discussion",
        }),
      /not allowed|没有权限/,
    );
    assert.throws(
      () =>
        service.call(builder.session_id, "orchestrator_worker_ensure", {
          runId: run.id,
          name: "intruder",
        }),
      /not allowed|没有权限/,
    );
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
