import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { sessionHelpers } from "../packages/daisy/src/app/sessions.ts";
import { OrchestrationService } from "../packages/daisy/src/orchestration/service.ts";
import { ownerUser } from "../packages/daisy/src/access/owner.ts";
import { mergeKind } from "../packages/daisy/src/sessions/queue-merge.ts";
import { notOwnersTurn } from "../packages/daisy/src/sessions/queue-jump.ts";

test("reports retain authenticated agent identity and full evidence instead of impersonating the owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-report-origin-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const helpers = sessionHelpers({
      store: ctx.store,
      opts: { dataDir: dir },
      usableNode: () => {},
    } as any);
    const service = new OrchestrationService({
      store: ctx.store,
      createSession: helpers.createSession,
      broadcast: (event) => event,
    });
    const profile = ctx.store.one(
      "SELECT id FROM profiles WHERE json_extract(data,'$.agent')='codex' LIMIT 1",
    );
    const workspace = ctx.store.one("SELECT id FROM workspaces LIMIT 1");
    const main = helpers.createSession(ownerUser(), {
      agent: "codex",
      profileId: profile.id,
      workspaceId: workspace.id,
      workspaceMode: "shared",
      title: "Main",
    });
    const run = service.createRun(
      ownerUser(),
      main.id,
      profile.id,
      profile.id,
      "manual",
    );
    const worker = service.call(main.id, "orchestrator_worker_ensure", {
      name: "ui-worker",
      responsibilities: "Front-end implementation",
    });
    service.call(worker.session_id, "orchestrator_message_send", {
      to: "main",
      body: "Implementation started",
    });
    const task = service.call(main.id, "orchestrator_task_create", {
      title: "Report UI",
      prompt: "Build the report card",
      acceptance: "Three disclosure states",
      workerName: "ui-worker",
    });
    const assignment = ctx.store
      .snapshot(worker.session_id)
      .items.find((entry) => entry.origin?.orchestration?.kind === "task");
    assert.equal(assignment?.origin?.orchestration?.senderSessionId, main.id);
    const message = ctx.store
      .snapshot(main.id)
      .items.find((entry) => entry.origin?.orchestration?.kind === "message");
    assert.equal(message?.origin?.senderName, "ui-worker");
    const beforeReport = ctx.store.snapshot(main.id).cursor!;
    const evidence = "Full evidence\n".repeat(100).trim();
    service.call(worker.session_id, "orchestrator_report", {
      taskId: task.id,
      status: "ready",
      summary: "The card is ready",
      evidence,
      files: ["chat.tsx"],
      senderName: "Spoofed owner",
    });
    const job = ctx.store.one(
      "SELECT * FROM jobs WHERE session_id=? AND request_id LIKE 'orchestration-report:%'",
      main.id,
    );
    const item = ctx.store
      .snapshot(main.id)
      .items.find((item) => item.id === `user:${job.id}`)!;
    const source = (item.origin as any)?.orchestration;
    assert.equal(item.origin?.senderKind, "agent");
    assert.equal(item.origin?.senderName, "ui-worker");
    assert.equal(source.senderSessionId, worker.session_id);
    assert.equal(source.role, "worker");
    assert.equal(source.agent, "codex");
    assert.equal(source.status, "ready");
    assert.equal(source.summary, "The card is ready");
    assert.equal(source.evidence, evidence);
    assert.deepEqual(source.files, ["chat.tsx"]);
    assert.match(job.text, /Full evidence/);
    assert.equal(
      mergeKind(ctx.store, job),
      null,
      "agent reports cannot merge into the owner's own words",
    );
    const queue = await ctx.app.inject({
      method: "GET",
      url: `/api/sessions/${main.id}/queue`,
      headers: { authorization: `Bearer ${ctx.issueToken()}` },
    });
    assert.equal(queue.statusCode, 200);
    const queued = queue.json().find((row: any) => row.id === job.id);
    assert.equal(
      queued.origin.orchestration.senderSessionId,
      worker.session_id,
    );
    assert.notEqual(queued.steerable, true);
    ctx.store.run(
      "UPDATE items SET data=json_remove(data,'$.origin') WHERE session_id=? AND id=?",
      main.id,
      item.id,
    );
    const legacy = ctx.store
      .snapshot(main.id)
      .items.find((entry) => entry.id === item.id)!;
    assert.equal((legacy.origin as any)?.orchestration.evidence, evidence);
    assert.equal(
      ctx.store.one(
        "SELECT count(*) AS n FROM orchestration_reports WHERE task_id=?",
        task.id,
      ).n,
      1,
    );
    const raw = JSON.parse(
      ctx.store.one(
        "SELECT data FROM items WHERE session_id=? AND id=?",
        main.id,
        item.id,
      ).data,
    );
    assert.equal(raw.origin, undefined);
    assert.equal(mergeKind(ctx.store, job), null);
    assert.ok(notOwnersTurn(ctx.store, job));
    assert.equal(
      ctx.store
        .delta(main.id, beforeReport)
        ?.items.find((entry) => entry.id === item.id)?.origin?.orchestration
        ?.summary,
      "The card is ready",
    );
    const events = ctx.store.events(main.id, beforeReport);
    assert.equal(
      events.find((entry) => entry.type === "item" && entry.data.id === item.id)
        ?.data.origin.orchestration.senderSessionId,
      worker.session_id,
    );
    service.call(main.id, "orchestrator_review", { taskId: task.id });
    service.call(run.reviewer_session, "orchestrator_report", {
      taskId: task.id,
      status: "approved",
      summary: "Independently verified",
      evidence: "All checks passed",
    });
    const approved = ctx.store
      .snapshot(main.id)
      .items.find(
        (entry) => entry.origin?.orchestration?.status === "approved",
      )!;
    assert.equal(approved.origin?.orchestration?.role, "reviewer");
    assert.equal(
      approved.origin?.orchestration?.senderSessionId,
      run.reviewer_session,
    );
    assert.equal(
      ctx.store
        .olderItems(main.id, approved.id, 20)
        ?.items.find((entry) => entry.id === item.id)?.origin?.orchestration
        ?.evidence,
      evidence,
    );
    // A genuine user message that happens to look like a report stays a user message.
    const own = {
      id: "user:human",
      kind: "user" as const,
      text: "orchestration-report: ui-worker is ready",
      createdAt: Date.now(),
    };
    ctx.store.append(main.id, "item", own);
    assert.equal(
      ctx.store.snapshot(main.id).items.find((entry) => entry.id === own.id)
        ?.origin,
      undefined,
    );
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
