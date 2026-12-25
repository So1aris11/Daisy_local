import { test } from "node:test";
import assert from "node:assert/strict";
import {
  visibleReportItems,
  reportBadge,
  orchestrationFiles,
  orchestrationProgress,
  reviewReportState,
  reviewToggleCounts,
  orchestrationRole,
  orchestrationRunForSession,
} from "../packages/ui/src/orchestration-view.ts";
import type {
  OrchestrationReport,
  OrchestrationRun,
  OrchestrationTask,
} from "../packages/contracts/src/api/orchestration.ts";
import { uiMessages } from "./ui-pack.ts";

test("one scheduler report with a wake has a single card, but two real verdicts stay separate",()=>{
  const source:any={kind:"report",taskId:"t",attempt:1,runId:"r",senderSessionId:"s",role:"reviewer",status:"blocked",summary:"calendar incomplete"};
  const card=(id:string,meta=source,text="report-83")=>({id,kind:"user",text,origin:{orchestration:meta}} as any);
  const event=card("orchestration-event:report-83"), wake=card("user:wake");
  const other=card("orchestration-event:report-84",source,"report-84");
  const owner={id:"user:mine",kind:"user",text:"report-83"} as any;
  const answer={id:"wake:msg",kind:"assistant",text:"working"} as any;
  assert.deepEqual(visibleReportItems([owner,event,other,wake,answer]),[owner,other,wake,answer]);
  assert.deepEqual(visibleReportItems([event]),[event]);
  assert.equal(visibleReportItems([event,card("user:x",{...source,attempt:2})]).length,2);
  assert.equal(visibleReportItems([event,card("user:y",{...source,reportId:"report-83"},"")]).length,1);
  assert.equal(reportBadge(source),"reviewPending");
  assert.equal(reportBadge({...source,role:"worker"}),"blocked");
  assert.equal(reportBadge({...source,status:"approved"}),"approved");
});

test("failed submissions use assignment identity and are distinct from a review verdict", () => {
  const source = {
    kind: "report", taskId: "t", attempt: 1, runId: "r", senderSessionId: "s",
    role: "reviewer", agent: "codex", status: "failed", summary: "submission error",
    failureReason: "report_rejected", assignmentId: "a2",
  } as const;
  const card = (id: string, assignmentId: string) => ({
    id, kind: "user", text: "same notification", createdAt: 101,
    origin: { orchestration: { ...source, assignmentId } },
  } as any);
  const earlier = card("orchestration-event:a1", "a1");
  const event = card("orchestration-event:a2", "a2");
  const wake = card("user:wake", "a2");
  assert.deepEqual(visibleReportItems([earlier, event, wake]), [earlier, wake]);
  assert.deepEqual(visibleReportItems([event, earlier, wake]), [earlier, wake]);
  assert.equal(reportBadge(source), "reportRejected");
  assert.equal(reportBadge({ ...source, failureReason: "missing_report" }), "missingReport");
  assert.equal(reportBadge({ ...source, status: "rejected" }), "rejected");
  assert.equal(reportBadge({ ...source, failureReason: undefined }), "failed");
});

test("old failures without report ids pair a wake only with its nearest matching event", () => {
  const source = {
    kind: "report", taskId: "t", attempt: 1, runId: "r", senderSessionId: "s",
    role: "reviewer", agent: "codex", status: "failed", summary: "submission error",
  };
  const card = (id: string, createdAt: number) => ({
    id, kind: "user", text: "task t failed", createdAt, origin: { orchestration: source },
  } as any);
  const earlier = card("orchestration-event:review1", 100);
  const event = card("orchestration-event:review2", 120);
  const wake = card("user:wake", 121);
  const owner = { ...wake, origin: undefined, id: "user:owner" };
  assert.deepEqual(visibleReportItems([earlier, owner, event, wake]), [earlier, owner, wake]);
  assert.deepEqual(visibleReportItems([event, owner]), [event, owner]);
  assert.equal(visibleReportItems([event, { ...wake, createdAt: 90000 }]).length, 2);
  assert.equal(visibleReportItems([event, { ...wake, text: "unrelated" }]).length, 2);
  assert.equal(visibleReportItems([event, { ...wake, origin: {
    orchestration: { ...source, assignmentId: "unrelated" },
  } }]).length, 2);
});

const report = (
  id: string,
  actor: string,
  status: OrchestrationReport["status"],
  files: string[],
): OrchestrationReport => ({
  id,
  task_id: "task-1",
  attempt: 1,
  actor_session: actor,
  status,
  summary: id,
  evidence: `${id} evidence`,
  files: JSON.stringify(files),
  created: 1,
});
const task: OrchestrationTask = {
  id: "task-1",
  run_id: "run-1",
  title: "Prove the pipeline",
  prompt: "Write and check a proof",
  acceptance: "The independent reviewer approves it",
  agent: "deepseek",
  profile_id: "deepseek-profile",
  worker_session: "worker-1",
  status: "approved",
  attempt: 1,
  created: 1,
  updated: 2,
  reports: [
    report("ready", "worker-1", "ready", ["a.txt", "b.txt"]),
    report("approved", "reviewer-1", "approved", ["a.txt"]),
  ],
};
const run: OrchestrationRun = {
  id: "run-1",
  main_session: "main-1",
  reviewer_session: "reviewer-1",
  reviewer_profile: "reviewer-profile",
  workspace_id: "workspace-1",
  status: "completed",
  created: 1,
  updated: 2,
  tasks: [task],
};

test("orchestration aside finds every role's run without leaking into ordinary sessions", () => {
  for (const id of ["main-1", "worker-1", "reviewer-1"])
    assert.equal(orchestrationRunForSession([run], id)?.id, run.id);
  assert.equal(
    orchestrationRunForSession([run], "ordinary-session"),
    undefined,
  );
  assert.equal(orchestrationRole(run, task, "main-1"), "main");
  assert.equal(orchestrationRole(run, task, "worker-1"), "worker");
  assert.equal(orchestrationRole(run, task, "reviewer-1"), "reviewer");
  assert.equal(orchestrationRole(run, task, "ordinary-session"), "unknown");
});

test("orchestration progress and files come from the real task reports", () => {
  assert.deepEqual(orchestrationProgress(run), { approved: 1, delivered: 0, total: 1 });
  assert.deepEqual(orchestrationFiles(run), ["a.txt", "b.txt"]);
  assert.deepEqual(
    orchestrationFiles({
      ...run,
      tasks: [{ ...task, reports: [report("bad", "worker-1", "failed", [])] }],
    }),
    [],
  );
  assert.deepEqual(
    orchestrationFiles({
      ...run,
      tasks: [
        {
          ...task,
          reports: [
            {
              ...report("bad-json", "worker-1", "failed", []),
              files: "not-json",
            },
          ],
        },
      ],
    }),
    [],
  );
});

test("direct delivery counts as complete without inventing an approval", () => {
  const direct: OrchestrationTask = {
    ...task,
    id: "d",
    status: "delivered",
    review_enabled: false,
  };
  const unassigned: OrchestrationTask = {
    ...task,
    id: "q",
    status: "queued",
    attempt: 0,
  };
  const assigned: OrchestrationTask = { ...unassigned, id: "a", attempt: 1 };
  const project = { ...run, tasks: [task, direct, unassigned, assigned] };
  assert.deepEqual(orchestrationProgress(project), {
    approved: 1,
    delivered: 1,
    total: 4,
  });
  assert.deepEqual(reviewToggleCounts(project, false), {
    eligible: 1,
    remaining: 2,
  });
  assert.equal(
    reviewReportState(project, direct, direct.reports[0]),
    "delivered",
  );
  assert.equal(
    reviewReportState(
      project,
      { ...direct, status: "ready" },
      direct.reports[0],
    ),
    "settling",
  );
});

test("orchestration UI has every state and role in both shipped languages", () => {
  for (const lang of ["en", "zh-CN"]) {
    const messages = uiMessages(lang);
    for (const reason of [
      "resource",
      "dependency",
      "capacity",
      "original_busy",
      "original_unavailable",
      "capability",
      "profile",
      "worktree",
      "tools",
      "launch_failed",
      "retention",
    ])
      assert.ok(
        messages[`ui-orchestration.wait.${reason}`]?.trim(),
        `${lang}: ${reason}`,
      );
    for (const state of [
      "active",
      "idle",
      "completed",
      "pending",
      "running",
      "ready",
      "reviewing",
      "approved",
      "rejected",
      "blocked",
      "failed",
      "reportRejected",
      "delivered",
      "settling",
      "missingReport",
    ])
      assert.ok(
        messages[`ui-orchestration.state.${state}`]?.trim(),
        `${lang}: ${state}`,
      );
    for (const role of ["main", "worker", "reviewer"])
      assert.ok(
        messages[`ui-orchestration.role.${role}`]?.trim(),
        `${lang}: ${role}`,
      );
    for (const tab of ["tasks", "reports", "files"])
      assert.ok(
        messages[`ui-orchestration.tab.${tab}`]?.trim(),
        `${lang}: ${tab}`,
      );
  }
});
