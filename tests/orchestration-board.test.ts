import { test } from "node:test";
import assert from "node:assert/strict";
import type { OrchestrationRun, OrchestrationTask } from "@daisy-ai/contracts";
import {
  orchestrationBoard,
  readBoardSections,
  type BoardItem,
} from "../packages/ui/src/orchestration-board.ts";
import { orchestrationProgress } from "../packages/ui/src/orchestration-view.ts";

let n = 0;
function task(
  id: string,
  status: OrchestrationTask["status"],
  fields: Partial<OrchestrationTask> = {},
) {
  return {
    id,
    title: id,
    status,
    attempt: 0,
    created: ++n,
    updated: n,
    reports: [],
    ...fields,
  } as OrchestrationTask;
}
function board(...tasks: OrchestrationTask[]) {
  return orchestrationBoard({ tasks } as OrchestrationRun);
}
const ids = (rows: BoardItem[]) => rows.map((row) => row.task.id);
const assigned = [
  { status: "queued", role: "worker", attempt: 1 },
] as OrchestrationTask["assignments"];

test("quiet and offline assignments stay active with a visible advisory", () => {
  for (const wait_reason of ["runner_offline", "activity_quiet"]) {
    const b = board(
      task("job", "running", {
        wait_reason,
        assignments: assigned,
        attempt: 1,
      }),
    );
    assert.equal(b.active[0].badge, "attention");
    assert.equal(b.done.length, 0);
  }
});

test("every lifecycle state has one home, with retired records outside progress", () => {
  const tasks = [
    task("approved", "approved"),
    task("pending", "pending"),
    task("failed", "failed"),
    task("reviewing", "reviewing"),
    task("worker", "running"),
    task("returned", "rejected"),
    task("direct", "delivered", { review_enabled: false }),
    task("old", "superseded"),
    task("blocked", "blocked"),
    task("cancel", "cancelled"),
    task("waiting", "queued"),
    task("sent", "queued", { attempt: 1, assignments: assigned }),
    task("review", "ready"),
    task("closing", "ready", { review_enabled: false }),
  ];
  const b = board(...tasks);
  assert.deepEqual(ids(b.active), [
    "failed",
    "blocked",
    "returned",
    "worker",
    "sent",
    "reviewing",
    "review",
    "closing",
  ]);
  assert.deepEqual(ids(b.waiting), ["pending", "waiting"]);
  assert.deepEqual(ids(b.done), ["direct", "approved"]);
  assert.deepEqual(ids(b.history), ["cancel", "old"]);
  assert.equal(b.issues, 2);
  assert.equal(b.active.at(-1)?.badge, "settling");
  assert.equal(b.active[4].badge, "assigned");
  assert.equal(
    orchestrationProgress({ tasks } as OrchestrationRun).total,
    b.active.length + b.waiting.length + b.done.length,
  );
});

test("waiting for review is visible as a review issue, not a repair or a satisfied prerequisite", () => {
  const b = board(
    task("upstream", "review_wait", {
      wait_reason: "input_missing",
      attempt: 1,
      repair_count: 1,
    }),
    task("dependent", "queued", { depends_on: '["upstream"]' }),
    task("explore", "queued", { reference_tasks: '["upstream"]' }),
  );
  assert.deepEqual(ids(b.active), ["upstream"]);
  assert.equal(b.active[0].badge, "review_wait");
  assert.equal(b.issues, 1);
  assert.deepEqual(ids(b.waiting), ["explore", "dependent"]);
  assert.equal(b.waiting[0].references[0]?.id, "upstream");
  assert.equal(b.waiting[0].dependencies.length, 0);
  assert.equal(b.waiting[1].satisfied, 0);
  assert.equal(b.done.length, 0);
});

test("automatic review recovery stays active without asking for intervention", () => {
  const b = board(
    task("recovering", "review_wait", {
      review_retry_at: 2000,
      wait_reason: "environment_error",
      attempt: 1,
    }),
  );
  assert.equal(b.issues, 0);
  assert.equal(b.active[0].badge, "autoReview");
  assert.equal(b.waiting.length, 0);
});

test("waiting for a direct clarification is a review in progress", () => {
  const b = board(
    task("clarifying", "review_wait", {
      wait_reason: "clarification",
      review_clarifications: [{ question: "Which version?" }],
    }),
  );
  assert.equal(b.active[0].badge, "clarification");
  assert.equal(b.issues, 0);
});

test("only named and released outputs satisfy partial dependencies, including replacements", () => {
  const parent = task("source", "review_wait", {
    review_outputs: ["data.csv"],
  });
  const child = task("consume", "queued", {
    depends_on: '["source"]',
    output_dependencies: { source: ["data.csv"] },
  });
  const whole = task("finish", "queued", { depends_on: '["source"]' });
  const b = board(parent, child, whole);
  assert.equal(b.done.length, 0);
  assert.equal(b.waiting.find((row) => row.task === child)?.satisfied, 1);
  assert.equal(b.waiting.find((row) => row.task === whole)?.satisfied, 0);
  for (const status of [
    "running",
    "cancelled",
    "delivered",
    "reviewing",
  ] as const)
    assert.equal(board({ ...parent, status }, child).waiting[0].satisfied, 0);
  assert.equal(
    board({ ...parent, wait_reason: "snapshot_stale" }, child).waiting[0]
      .satisfied,
    0,
  );
  const replaces = task("source", "superseded", { superseded_by: "new" });
  const next = task("new", "approved", { review_outputs: ["wrong.csv"] });
  // Only the host can compare a fully approved manifest or a revoked grant.
  assert.equal(
    board(replaces, next, {
      ...child,
      satisfied_output_dependencies: ["source"],
    }).waiting[0].satisfied,
    1,
  );
  assert.equal(
    board(parent, { ...child, satisfied_output_dependencies: [] }).waiting[0]
      .satisfied,
    0,
  );
  assert.equal(board(replaces, next, child).waiting[0].satisfied, 0);
  assert.equal(
    board(replaces, { ...next, review_outputs: ["data.csv"] }, child).waiting[0]
      .satisfied,
    1,
  );
  assert.equal(
    board(parent, {
      ...child,
      output_dependencies: { source: ["data.csv", "log.txt"] },
    }).waiting[0].satisfied,
    0,
  );
});

test("repairs, retry queues and host decisions are not fresh work", () => {
  const b = board(
    task("repairing", "running", { attempt: 2, repair_count: 1 }),
    task("old-review", "queued", {
      attempt: 1,
      wait_reason: "original_busy",
      reports: [{ status: "rejected" }] as OrchestrationTask["reports"],
    }),
    task("retry", "queued", {
      attempt: 1,
      assignments: [{ status: "ended" }] as OrchestrationTask["assignments"],
    }),
    task("evidence", "failed", { wait_reason: "review_blocked" }),
    task("configuration", "queued", { wait_reason: "profile" }),
    task("reserved", "queued", { wait_reason: "runner" }),
    task("capacity", "queued", { wait_reason: "capacity" }),
  );
  assert.deepEqual(ids(b.waiting), ["capacity"]);
  assert.deepEqual(
    b.active.map((x) => x.badge),
    [
      "needsVerification",
      "attention",
      "repairing",
      "repair",
      "retrying",
      "assigned",
    ],
  );
  assert.equal(b.issues, 2);
});

test("waiting work follows readiness and priority. Resolve replacement dependencies without loops", () => {
  const deps = ["a", "b", "old", "missing", "loop"];
  const b = board(
    task("old", "superseded", { superseded_by: "new" }),
    task("loop", "superseded", { superseded_by: "loop" }),
    task("new", "approved"),
    task("a", "approved"),
    task("b", "delivered", { review_enabled: false }),
    task("later", "queued", {
      depends_on: JSON.stringify(deps),
      priority: 100,
    }),
    task("locked", "queued", { wait_reason: "resource" }),
    task("normal", "queued", { depends_on: "bad-json" }),
    task("first", "pending", { priority: 1 }),
  );
  assert.deepEqual(ids(b.waiting), ["first", "normal", "later", "locked"]);
  assert.deepEqual(
    b.waiting[2].dependencies.map((d) => d?.id),
    ["a", "b", "new", undefined, undefined],
  );
  assert.equal(b.waiting[2].satisfied, 3);
  assert.equal(b.waiting[2].badge, "dependency");
  assert.deepEqual(b.waiting[1].dependencies, []);
});

test("exhausted repairs and current submission errors stay visible, old errors do not", () => {
  const stale = {
    attempt: 1,
    status: "ended",
    report_error: "orchestration_stale",
  };
  const b = board(
    task("retry", "running", {
      attempt: 2,
      assignments: [stale] as OrchestrationTask["assignments"],
    }),
    task("stopped", "rejected", { wait_reason: "replan", repair_count: 3 }),
    task("submit", "reviewing", {
      attempt: 1,
      assignments: [
        { ...stale, status: "running" },
      ] as OrchestrationTask["assignments"],
    }),
    task("resolved", "approved", {
      attempt: 1,
      assignments: [stale] as OrchestrationTask["assignments"],
    }),
  );
  assert.equal(b.issues, 2);
  assert.deepEqual(
    b.active.map((i) => i.badge),
    ["replan", "reportRejected", "running"],
  );
  assert.deepEqual(ids(b.done), ["resolved"]);
});

test("refresh timestamps do not reorder live tasks. Most recent completions come first", () => {
  const tasks = [
    task("a", "running"),
    task("b", "running"),
    task("done-1", "approved"),
    task("done-2", "approved"),
  ];
  const b = board(...tasks);
  tasks[0].updated += 10;
  tasks[2].updated += 10;
  const next = board(...tasks.slice().reverse());
  assert.deepEqual(ids(next.active), ids(b.active));
  assert.deepEqual(ids(next.done), ["done-1", "done-2"]);
  assert.deepEqual(
    tasks.map((t) => t.id),
    ["a", "b", "done-1", "done-2"],
  );
});

test("bad or unavailable browser storage preserves sensible defaults and accepts booleans only", () => {
  const defaults = { active: true, waiting: true, done: false, workers: false };
  assert.deepEqual(
    readBoardSections("x", {
      getItem: () => {
        throw Error();
      },
    }),
    defaults,
  );
  assert.deepEqual(readBoardSections("x", { getItem: () => "{bad" }), defaults);
  assert.deepEqual(
    readBoardSections("x", {
      getItem: (key) =>
        key === "x"
          ? '{"done":true,"active":false,"workers":"false","other":1}'
          : null,
    }),
    { ...defaults, done: true, active: false },
  );
});
