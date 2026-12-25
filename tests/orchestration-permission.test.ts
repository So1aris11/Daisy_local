import { test } from "node:test";
import assert from "node:assert/strict";
import { orchestrationAutoOption } from "../packages/daisy/src/orchestration/permissions.ts";

const options = [
  { optionId: "approve_once", name: "Approve once" },
  { optionId: "approve_always", name: "Approve for this session" },
  { optionId: "reject", name: "Reject" },
];
const job = (
  role: "main" | "worker" | "reviewer",
  permissionPolicy?: "ask" | "auto" | "bypass",
) =>
  ({
    session: {
      orchestration: { runId: "run-1", role },
      settings: permissionPolicy ? { permissionPolicy } : undefined,
    },
  }) as any;
const call = (title: string) => ({ title });

test("review side questions inherit one-shot verification only on a bound independent review", () => {
  const tool = call("mcp__orchestrator__orchestrator_review_clarify");
  const reviewer = job("reviewer");
  const bound = {
    ...reviewer.session.orchestration,
    scheduling: "automatic",
    independentReview: true,
    adaptiveReview: true,
    taskId: "task-1",
    assignmentId: "review-1",
  };
  const session = { ...reviewer.session, orchestration: bound };
  const current = { ...reviewer, session };
  for (const mode of [
    { adaptiveReview: true },
    { adaptiveReview: false, standardReview: true },
  ]) {
    const active = {
      ...current,
      session: { ...session, orchestration: { ...bound, ...mode } },
    };
    for (const optionId of ["approve_once", "allow_once", "accept"])
      assert.equal(
        orchestrationAutoOption(active, tool, [{ optionId }]),
        optionId,
      );
    assert.equal(orchestrationAutoOption(active, tool, [options[1]]), null);
  }
  for (const changed of [
    { role: "main" },
    { role: "worker" },
    { independentReview: false },
    { adaptiveReview: false },
    { taskId: undefined },
    { assignmentId: undefined },
    { scheduling: "manual" },
  ]) {
    const inactive = {
      ...current,
      session: { ...session, orchestration: { ...bound, ...changed } },
    };
    assert.equal(orchestrationAutoOption(inactive, tool, options), null);
  }
  for (const denied of [
    { ...current, session: { ...session, sidecar: {} } },
    {
      ...current,
      session: {
        ...session,
        settings: { permissionPolicy: "bypass", reviewVerification: "strict" },
      },
    },
  ])
    assert.equal(orchestrationAutoOption(denied, tool, options), null);
  for (const title of [
    "mcp__other__orchestrator_review_clarify",
    "mcp__qg__qg_sh",
    "mcp__orchestrator__orchestrator_review_reply",
  ])
    assert.equal(orchestrationAutoOption(current, call(title), options), null);
});

test("only isolated verification tools can use the reviewer's one-shot approval", () => {
  const reviewer = job("reviewer");
  const submit = call("mcp__orchestrator__orchestrator_review_submit");
  assert.equal(orchestrationAutoOption(reviewer, submit, options), null);
  Object.assign(reviewer.session.orchestration, {
    taskId: "task-1",
    assignmentId: "assignment-1",
  });
  for (const name of ["plan", "read", "submit"]) {
    const tool = call(`mcp__orchestrator__orchestrator_review_${name}`);
    for (const id of ["approve_once", "allow_once", "accept"])
      assert.equal(
        orchestrationAutoOption(reviewer, tool, [{ optionId: id }]),
        id,
      );
    const strict = job("reviewer", "bypass");
    strict.session.orchestration = reviewer.session.orchestration;
    strict.session.settings.reviewVerification = "strict";
    for (const denied of [
      job("main", "bypass"),
      job("worker", "auto"),
      strict,
      { ...reviewer, session: { ...reviewer.session, sidecar: {} } },
    ])
      assert.equal(orchestrationAutoOption(denied, tool, options), null);
    assert.equal(orchestrationAutoOption(reviewer, tool, [options[1]]), null);
  }
  for (const name of [
    "mcp__orchestrator__orchestrator_review_exec",
    "mcp__other__orchestrator_review_submit",
    "mcp__qg__qg_sh",
    "mcp__qg__qg_write",
    "Bash",
  ])
    assert.equal(
      orchestrationAutoOption(
        { ...reviewer, workspace: { kind: "local" } },
        call(name),
        options,
      ),
      null,
    );
});

test("orchestration control calls are automatic only for an auto/bypass main session", () => {
  for (const policy of ["auto", "bypass"] as const)
    for (const tool of [
      "run_create",
      "task_create",
      "dispatch",
      "status",
      "review",
      "complete",
    ])
      assert.equal(
        orchestrationAutoOption(
          job("main", policy),
          call(`mcp__orchestrator__orchestrator_${tool}`),
          options,
        ),
        "approve_once",
      );
  assert.equal(
    orchestrationAutoOption(
      job("main"),
      call("mcp__orchestrator__orchestrator_review"),
      options,
    ),
    null,
  );
  assert.equal(
    orchestrationAutoOption(
      job("main", "ask"),
      call("mcp__orchestrator__orchestrator_review"),
      options,
    ),
    null,
  );
  assert.equal(
    orchestrationAutoOption(job("main", "auto"), call("Bash"), options),
    null,
  );
  assert.equal(
    orchestrationAutoOption(
      job("worker", "auto"),
      call("mcp__orchestrator__orchestrator_complete"),
      options,
    ),
    null,
  );
});

test("an auto ACP main can create its first run before the session has a role", () => {
  const prospective = job("main", "auto");
  prospective.session.agent = "kimi";
  delete prospective.session.orchestration;
  for (const tool of ["run_create", "task_create", "review", "complete"])
    assert.equal(
      orchestrationAutoOption(
        prospective,
        call(`mcp__orchestrator__orchestrator_${tool}`),
        options,
      ),
      "approve_once",
    );
  prospective.session.agent = "deepseek";
  assert.equal(
    orchestrationAutoOption(
      prospective,
      call("mcp__orchestrator__orchestrator_run_create"),
      options,
    ),
    "approve_once",
  );
  prospective.session.agent = "codex";
  assert.equal(
    orchestrationAutoOption(
      prospective,
      call("mcp__orchestrator__orchestrator_run_create"),
      options,
    ),
    "approve_once",
  );
  prospective.session.agent = "claude";
  assert.equal(
    orchestrationAutoOption(
      prospective,
      call("mcp__orchestrator__orchestrator_run_create"),
      options,
    ),
    null,
  );
});

test("workers and reviewers can report and read status, but cannot manage the run", () => {
  for (const role of ["worker", "reviewer"] as const) {
    for (const tool of ["report", "status"])
      assert.equal(
        orchestrationAutoOption(
          job(role),
          call(`mcp__orchestrator__orchestrator_${tool}`),
          options,
        ),
        "approve_once",
      );
    assert.equal(
      orchestrationAutoOption(job(role), call("Bash"), options),
      null,
    );
    assert.equal(
      orchestrationAutoOption(
        job(role),
        call("mcp__orchestrator__orchestrator_run_create"),
        options,
      ),
      null,
    );
  }
  assert.equal(
    orchestrationAutoOption(
      job("reviewer"),
      call("mcp__orchestrator__orchestrator_file_check"),
      options,
    ),
    "approve_once",
  );
  const strict = job("reviewer");
  strict.session.settings = { reviewVerification: "strict" };
  assert.equal(
    orchestrationAutoOption(
      strict,
      call("mcp__orchestrator__orchestrator_file_check"),
      options,
    ),
    null,
  );
  assert.equal(
    orchestrationAutoOption(
      job("worker"),
      call("mcp__orchestrator__orchestrator_file_check"),
      options,
    ),
    "approve_once",
  );
  assert.equal(
    orchestrationAutoOption(
      job("reviewer"),
      call("mcp__orchestrator__orchestrator_workers"),
      options,
    ),
    null,
  );
  assert.equal(
    orchestrationAutoOption(
      job("reviewer"),
      call("mcp__orchestrator__orchestrator_message_send"),
      options,
    ),
    null,
  );
  assert.equal(
    orchestrationAutoOption(
      job("reviewer"),
      call("mcp__orchestrator__orchestrator_report"),
      [{ optionId: "reject", name: "Reject" }],
    ),
    null,
  );
});
