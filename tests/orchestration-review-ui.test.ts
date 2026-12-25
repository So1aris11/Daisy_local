import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { OrchestrationRun, OrchestrationTask } from "@daisy-ai/contracts";
import { api } from "@daisy-ai/contracts";
import {
  orchestrationRole,
  orchestrationRunForSession,
  REVIEW_LEVELS,
  reviewCheckDetails,
  reviewCriteria,
  reviewPolicy,
  reviewMode,
  changeReviewMode,
  reviewCountdown,
  reviewPolicyOwner,
  reviewLoad,
  reviewReportState,
  reviewRetryAction,
  reviewWaitReason,
  reviewStatistics,
  type Review,
} from "../packages/ui/src/orchestration-view.ts";
import { uiMessages } from "./ui-pack.ts";

const review: Review = {
  id: "review-1",
  ready_id: "delivery-1",
  level: "L2",
  attempt: 1,
  status: "blocked",
  criteria: ["Count rows", "Compare totals", "Check missing keys"],
  checks: [
    {
      id: "b",
      criterion: 2,
      kind: "recompute",
      language: "python",
      status: "passed",
      exitCode: 0,
    },
    {
      id: "a",
      criterion: 1,
      kind: "read",
      language: "text",
      status: "passed",
      output: "old",
    },
  ],
  results: [
    { criterion: 2, status: "fail", note: "Totals differ", evidenceIds: ["b"] },
    { criterion: 1, status: "pass", note: "Same count", evidenceIds: ["a"] },
  ],
};

test("project policy is owner-only and the minimum never exceeds the default", () => {
  assert.equal(reviewPolicyOwner("one", { id: "one", channel: "web" }), true);
  assert.equal(
    reviewPolicyOwner("one", { id: "one", channel: "cli" }),
    true,
  );
  assert.equal(reviewPolicyOwner("one", { id: "two", channel: "web" }), false);
  assert.equal(reviewPolicyOwner("", { id: "", channel: "web" }), false);
  assert.deepEqual(reviewPolicy(), {
    reviewLevel: "legacy",
    reviewMinimum: "L1",
    crossReview: false,
  });
  assert.deepEqual(reviewPolicy("legacy", "L3"), reviewPolicy());
  assert.deepEqual(reviewPolicy("L2", "L1"), {
    reviewLevel: "L2",
    reviewMinimum: "L1",
    crossReview: false,
  });
  assert.equal(reviewPolicy("L2", "L3").reviewMinimum, "L2");
  assert.equal(reviewPolicy("L3", "L3").reviewMinimum, "L3");
  assert.equal(reviewPolicy("L3", "L3").crossReview, false);
  assert.equal(reviewPolicy("L2", "L1", true).crossReview, true);
  assert.equal(reviewPolicy("L3", "L2", true).crossReview, true);
  assert.equal(reviewPolicy("legacy", "L1", true).crossReview, false);
});

test("review policy travels through project creation and settings without changing older clients", () => {
  const create = api.orchestration.orchestrationCreate.body;
  const manage = api.orchestration.orchestrationManage.body;
  const base = { mainSessionId: "main" };
  assert.equal(create.parse(base).reviewPolicy, undefined);
  const strict = {
    ...base,
    reviewPolicy: "adaptive",
    reviewLevel: "L3",
    reviewMinimum: "L3",
  };
  assert.deepEqual(create.parse(strict), {
    ...strict,
    scheduling: "automatic",
  });
  for (const invalid of [
    { reviewMinimum: "legacy" },
    { reviewLevel: "legacy" },
    { reviewPolicy: "strict" },
  ])
    assert.equal(create.safeParse({ ...base, ...invalid }).success, false);
  for (const mode of ["adaptive", "classic"] as const) {
    assert.equal(
      create.parse({ ...base, reviewPolicy: mode }).reviewPolicy,
      mode,
    );
    const edit = {
      action: "review_policy",
      ...reviewPolicy("L3", "L2", true, mode),
      reviewParallelism: 3,
    };
    assert.deepEqual(manage.parse(edit), {
      action: "review_policy",
      reviewLevel: "L3",
      reviewMinimum: "L2",
      crossReview: true,
      reviewPolicy: mode,
      reviewParallelism: 3,
    });
  }
  assert.equal(
    reviewPolicy("legacy", "L1", false, "adaptive").reviewPolicy,
    "classic",
  );
  assert.equal(
    create.safeParse({ ...base, reviewPolicy: "skip" }).success,
    false,
  );
  assert.equal(
    manage.safeParse({ action: "review_policy", reviewPolicy: "skip" }).success,
    false,
  );
});

test("strict pins both levels, preserves cross-review and can return to smart defaults", () => {
  const custom = reviewPolicy("L3", "L2", true, "adaptive");
  assert.equal(reviewMode(custom), "adaptive");
  assert.deepEqual(changeReviewMode(custom, "adaptive"), custom);
  const strict = changeReviewMode(custom, "strict");
  assert.equal(reviewMode(strict), "strict");
  assert.deepEqual(strict, reviewPolicy("L3", "L3", true, "adaptive"));
  assert.deepEqual(
    changeReviewMode(strict, "adaptive"),
    reviewPolicy("L2", "L1", true, "adaptive"),
  );
  assert.equal(reviewMode(changeReviewMode(strict, "classic")), "classic");
  const ordinary = changeReviewMode(strict, "standard");
  assert.equal(reviewMode(ordinary), "standard");
  assert.deepEqual(ordinary, reviewPolicy("L2", "L1", false, "standard"));
  assert.equal(reviewMode(reviewPolicy()), undefined);
});

test("a pending review counts only scheduled automatic attempts and never goes negative", () => {
  const paused = {
    status: "review_wait",
    review_retry_at: 5000,
    review_retry_count: 1,
  } as OrchestrationTask;
  assert.deepEqual(reviewCountdown(paused, 1999), { seconds: 4, count: 2 });
  assert.deepEqual(reviewCountdown(paused, 6000), { seconds: 0, count: 2 });
  assert.deepEqual(
    reviewCountdown({ ...paused, review_retry_count: undefined }, 2000),
    { seconds: 3, count: undefined },
  );
  assert.equal(
    reviewCountdown({ ...paused, review_retry_at: null }, 2000),
    null,
  );
  assert.equal(reviewCountdown({ ...paused, status: "approved" }, 2000), null);
});

test("review share actions require either one exact relative file or a named revocation", () => {
  const manage = api.orchestration.orchestrationManage.body;
  const parse = (sharedFile: unknown) =>
    manage.safeParse({ action: "review_share", sharedFile });
  const file = {
    name: "daily",
    workspaceId: "other",
    path: "prices/daily.csv",
  };
  assert.deepEqual(parse(file).data?.sharedFile, file);
  assert.deepEqual(parse({ name: "daily", revoke: true }).data?.sharedFile, {
    name: "daily",
    revoke: true,
  });
  for (const value of [
    undefined,
    { ...file, revoke: true },
    { name: "daily" },
    { ...file, name: "bad/name" },
  ])
    assert.equal(parse(value).success, false);
  for (const path of [
    ".",
    "..",
    "/absolute",
    "dir/../a",
    "./a",
    "dir/",
    "dir//a",
    "dir/*.csv",
    "C:/file.txt",
  ])
    assert.equal(parse({ ...file, path }).success, false);
  assert.equal(
    manage.safeParse({ action: "retry", taskId: "a", sharedFile: file })
      .success,
    false,
  );
});

test("a second reviewer belongs to the same project and does not double-count task outcomes", () => {
  const first = { ...review, level: "L3", round: 1, status: "confirmed" };
  const second = {
    ...review,
    level: "L3",
    id: "review-2",
    round: 2,
    status: "approved",
  };
  const run = {
    id: "run",
    reviewer_session: "first",
    second_reviewer: "second",
    tasks: [
      { status: "approved", attempt: 1, reviews: [first, second] },
      { status: "reviewing", attempt: 1, reviews: [first] },
      {
        status: "failed",
        attempt: 1,
        reviews: [first, { ...second, status: "blocked" }],
      },
      {
        status: "approved",
        attempt: 2,
        reviews: [
          { ...first, status: "rejected" },
          { ...review, attempt: 2, status: "blocked" },
          { ...review, attempt: 2, status: "approved" },
        ],
      },
      { status: "pending", attempt: 0, reviews: [] },
      { status: "approved" },
    ],
  } as OrchestrationRun;
  assert.equal(orchestrationRunForSession([run], "second"), run);
  assert.equal(orchestrationRole(run, undefined, "second"), "reviewer");
  const report = {
    status: "progress",
    actor_session: "first",
    attempt: 1,
  } as const;
  assert.equal(reviewReportState(run, run.tasks[0], report), "confirmed");
  assert.equal(
    reviewReportState(run, run.tasks[0], {
      ...report,
      actor_session: "worker",
    }),
    "progress",
  );
  assert.equal(
    reviewReportState(run, run.tasks[0], { ...report, attempt: 2 }),
    "progress",
  );
  assert.deepEqual(reviewStatistics(run), {
    submitted: 4,
    approved: 2,
    blocked: 1,
    rejections: 1,
    passed: 16,
  });
});

test("review retries stay distinct from repairs and stale deliveries", () => {
  const task = {
    attempt: 1,
    status: "failed",
    reports: [{ attempt: 1, status: "ready" }],
    assignments: [{ role: "reviewer" }],
  } as OrchestrationTask;
  assert.equal(reviewRetryAction(task), "retryReview");
  assert.equal(reviewRetryAction({ ...task, attempt: 2 }), "retry");
  assert.equal(reviewRetryAction({ ...task, status: "rejected" }), "retry");
  assert.equal(
    reviewRetryAction({
      ...task,
      status: "failed",
      wait_reason: "review_blocked",
      assignments: [],
    }),
    "retryReview",
  );
  assert.equal(
    reviewRetryAction({
      ...task,
      status: "blocked",
      wait_reason: "review_blocked",
    }),
    "retry",
  );
  assert.equal(
    reviewRetryAction({ ...task, reports: [], wait_reason: "review_blocked" }),
    "retry",
  );
  assert.equal(
    reviewRetryAction({ ...task, wait_reason: "dependency_stale" }),
    "retryDependency",
  );
  assert.equal(
    reviewRetryAction({ ...task, wait_reason: "snapshot_stale" }),
    null,
  );
  assert.equal(reviewRetryAction({ ...task, status: "approved" }), null);
});

test("paused checks never offer to rerun a completed worker", () => {
  const waiting = {
    status: "review_wait",
    attempt: 1,
    reports: [{ attempt: 1, status: "ready" }],
    reviews: [review],
  } as OrchestrationTask;
  for (const wait_reason of [
    "input_missing",
    "review_blocked",
    "environment_error",
    "requirement_conflict",
    "review_script_error",
    "missing_report",
    "report_rejected",
  ]) {
    assert.equal(reviewRetryAction({ ...waiting, wait_reason }), "retryReview");
  }
  assert.equal(
    reviewRetryAction({ ...waiting, wait_reason: "snapshot_stale" }),
    null,
  );
  assert.equal(reviewRetryAction({ ...waiting, attempt: 2 }), null);
  assert.equal(
    reviewWaitReason({ ...waiting, wait_reason: "missing_report" }),
    "review_missing_report",
  );
  assert.equal(
    reviewWaitReason({
      ...waiting,
      status: "failed",
      wait_reason: "missing_report",
    }),
    "missing_report",
  );
  assert.equal(
    reviewWaitReason({ ...waiting, wait_reason: "report_rejected" }),
    "review_report_rejected",
  );
  assert.equal(
    reviewWaitReason({ ...waiting, wait_reason: "environment_error" }),
    "environment_error",
  );
  const run = { tasks: [waiting] } as OrchestrationRun;
  assert.equal(reviewStatistics(run).blocked, 1);
  assert.equal(reviewLoad(run).waiting, 0);
});

test("criteria use actual reviewer results and map evidence by id, independent of return order", () => {
  const rows = reviewCriteria(review);
  assert.deepEqual(
    rows.map((row) => row.status),
    ["pass", "fail", "unverified"],
  );
  assert.equal(rows[0].references, "#2");
  assert.equal(rows[1].references, "#1");
  assert.equal(rows[1].note, "Totals differ");
  assert.ok(
    reviewCriteria({ ...review, results: undefined }).every(
      (x) => x.status === "unverified",
    ),
  );
});

test("a repeated review for the same worker attempt keeps old and new evidence separate", () => {
  const retry = {
    ...review,
    id: "review-2",
    checks: [{ ...review.checks[1], output: "new" }],
  };
  const run = {
    tasks: [{ id: "one", reviews: [review, retry] }],
  } as OrchestrationRun;
  assert.equal(reviewCheckDetails(run, "one", "review-1", "a")?.output, "old");
  assert.equal(reviewCheckDetails(run, "one", "review-2", "a")?.output, "new");
  assert.equal(reviewCheckDetails(run, "one", "review-2", "b"), undefined);
  assert.equal(reviewCheckDetails(run, "other", "review-2", "a"), undefined);
});

test("both shipped languages provide every dynamic review label", () => {
  const labels = [
    ...REVIEW_LEVELS.flatMap((level) => [
      `review.level.${level}`,
      `review.hint.${level}`,
    ]),
    ...[
      "freezing",
      "planning",
      "checking",
      "verdict",
      "confirmed",
      "validating",
      "approved",
      "rejected",
      "blocked",
      "stale",
      "cancelled",
      "queued",
      "running",
      "passed",
      "failed",
      "pass",
      "fail",
      "unverified",
      "review_wait",
    ].map((state) => `state.${state}`),
    "review.sourceCheck",
    ...["report", "read", "test", "counterexample", "recompute"].map(
      (kind) => `review.kind.${kind}`,
    ),
    ...[
      "freezing",
      "verification",
      "validating",
      "review_blocked",
      "environment_error",
      "input_missing",
      "requirement_conflict",
      "review_script_error",
      "snapshot_stale",
      "dependency_stale",
    ].map((reason) => `wait.${reason}`),
    "retryReview",
    "retryDependency",
    "review.policy.standard",
    "review.policyHint.standard",
    "state.reviewHelp",
    "review.policy.adaptive",
    "review.policy.classic",
    "review.policy.strict",
    "review.policyHint.strict",
    "review.adaptiveHint.L1",
    "review.adaptiveHint.L2",
    "review.adaptiveHint.L3",
    "board.badge.autoReview",
    "board.badge.clarification",
    "wait.clarification",
    "wait.review_report_rejected",
    "wait.review_missing_report",
    "review.requirement.report",
    "review.requirement.read",
    "review.requirement.run",
  ];
  for (const lang of ["en", "zh-CN"]) {
    const messages = uiMessages(lang);
    for (const label of labels)
      assert.ok(
        messages[`ui-orchestration.${label}`]?.trim(),
        `${lang} ${label}`,
      );
  }
});

test("the board puts issues first and keeps actions, evidence and completed tasks folded", async () => {
  const root = resolve(import.meta.dirname, "..");
  const task = {
    id: "task",
    run_id: "project",
    title: "Check",
    attempt: 1,
    agent: "codex",
    status: "failed",
    wait_reason: "review_blocked",
    wait_detail: "isolation_unavailable",
    reports: [
      { id: "ready", status: "ready", attempt: 1, summary: "Ready to verify" },
    ],
    reviews: [
      {
        ...review,
        checks: [
          {
            ...review.checks[0],
            script: "hidden_script",
            output: "hidden_output",
          },
        ],
      },
    ],
  };
  const input = {
    id: "project",
    scheduling: "automatic",
    status: "active",
    main_session: "main",
    reviewer_session: "reviewer",
    second_reviewer: "second",
    tasks: [
      task,
      {
        ...task,
        id: "paused",
        status: "review_wait",
        wait_reason: "input_missing",
        wait_detail: "details-only",
        review_policy: "adaptive",
        review_outputs: ["verified.csv"],
        review_gaps: [
          { path: "missing.csv", reason: "input_missing" },
          {
            path: "prior.csv",
            reason: "input_missing",
            resolvedPath: "renamed.csv",
          },
        ],
        review_clarifications: [
          { question: "Which version?", answer: "May release" },
          { question: "Which source?" },
        ],
        review_retry_count: 2,
      },
      {
        ...task,
        id: "scheduled",
        status: "review_wait",
        wait_reason: "environment_error",
        wait_detail: null,
        review_retry_at: Date.now() + 30000,
        review_retry_count: 1,
      },
      {
        ...task,
        id: "direct",
        status: "delivered",
        review_enabled: false,
        wait_reason: null,
        wait_detail: null,
        reviews: [],
      },
      {
        ...task,
        id: "double",
        status: "reviewing",
        wait_reason: "verification",
        wait_detail: null,
        reviews: [
          { ...review, level: "L3", round: 1, status: "confirmed" },
          {
            ...review,
            id: "review-2",
            level: "L3",
            round: 2,
            status: "checking",
          },
        ],
      },
      {
        ...task,
        id: "stale",
        wait_reason: "snapshot_stale",
        wait_detail: null,
        reviews: [],
      },
    ],
  };
  const { outputFiles } = await createRequire(import.meta.url)("esbuild").build(
    {
      absWorkingDir: root,
      stdin: {
        contents: `
      import React from "react";
      import {renderToStaticMarkup} from "react-dom/server";
      import {DaisyOrchestrationAside} from "./packages/ui/src/orchestration";
      import {ReviewFollowUp} from "./packages/ui/src/orchestration-follow-up";
      import {setUiPack} from "./packages/ui/src/i18n";
      setUiPack("en", ${JSON.stringify(uiMessages("en"))});
      const run = ${JSON.stringify(input)};
      process.stdout.write(JSON.stringify([
        renderToStaticMarkup(<DaisyOrchestrationAside
          run={run} sessionId="main" client={{}} sessions={[]} onNavigate={()=>{}} />),
        renderToStaticMarkup(<ReviewFollowUp task={run.tasks[1]}/>),
        renderToStaticMarkup(<ReviewFollowUp task={{...run.tasks[0],wait_reason:"replan",repair_streak:3}}/>),
        renderToStaticMarkup(<DaisyOrchestrationAside run={{...run,tasks:[
          {...run.tasks[0],status:"accepted",wait_reason:null,wait_detail:null},
          {...run.tasks[1],status:"decision",wait_reason:"main_decision",wait_detail:null},
        ]}} sessionId="main" client={{}} sessions={[]} onNavigate={()=>{}} />),
      ]));
      `,
        resolveDir: root,
        loader: "tsx",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
      alias: {
        "react-native": "react-native-web",
        "@daisy-ai/contracts": join(root, "packages/contracts/src/index.ts"),
        "@daisy-ai/client": join(root, "packages/client/src/index.ts"),
      },
      resolveExtensions: [
        ".web.tsx",
        ".web.ts",
        ".web.js",
        ".tsx",
        ".ts",
        ".js",
      ],
      define: { "process.env.NODE_ENV": '"production"', __DEV__: "false" },
      jsx: "automatic",
      loader: { ".js": "jsx", ".png": "dataurl", ".ttf": "dataurl" },
      logLevel: "error",
    },
  );
  const [html, details, replan, acceptance] = JSON.parse(
    execFileSync(process.execPath, ["-"], {
      input: outputFiles[0].contents,
      maxBuffer: 8 << 20,
    }).toString(),
  );
  assert.match(html, /Auto-retry 2/);
  assert.match(html, /Partially approved/);
  assert.match(html, /missing.csv/);
  assert.doesNotMatch(html, /Which version|renamed.csv/);
  for (const fragment of [
    "verified.csv",
    "missing.csv",
    "prior.csv",
    "renamed.csv",
    "Which version?",
    "May release",
    "Which source?",
    "main agent",
    "2 automatic retries",
  ])
    assert.ok(details.includes(fragment), fragment);
  assert.match(replan, /3 consecutive/);
  assert.match(replan, /replan/);
  assert.doesNotMatch(details + replan, /ui-orchestration\./);
  assert.match(acceptance,/Approved 0 · Accepted by main 1 · Unreviewed 0/);
  assert.match(acceptance,/Awaiting main decision/);
  assert.doesNotMatch(acceptance,/ui-orchestration\./);
  assert.match(html, /Approved 0 · Unreviewed 1/);
  assert.match(html, /Issues 3/);
  assert.match(html, /Waiting for verification/);
  assert.match(html, /Review input is missing/);
  assert.doesNotMatch(html, /details-only/);
  assert.match(html, /Checks needed/);
  assert.match(html, /orchestration-group-active/);
  assert.match(html, /orchestration-group-waiting/);
  assert.match(html, /orchestration-group-done/);
  assert.match(html, /orchestration-task-stale.*orchestration-task-double/s);
  assert.match(html, /Second reviewer/);
  assert.match(html, /cannot provide an isolated verification environment/);
  // scripts/e2e-orchestration-board.ts opens the rows and checks retry and evidence controls.
  assert.doesNotMatch(
    html,
    /hidden_script|hidden_output|orchestration-retry-|orchestration-task-direct|orchestration-details-|ui-orchestration\./,
  );
});

test("pool members share project navigation and the board separates checks from model jobs", () => {
  const run = {
    id: "project",
    main_session: "main",
    reviewer_session: "first",
    review_pool: ["extra"],
    tasks: [
      { status: "reviewing", reviews: [{ ...review, status: "checking" }] },
      {
        status: "ready",
        reviews: [{ ...review, status: "verdict", updated: 1000 }],
      },
      {
        status: "reviewing",
        assignments: [
          { role: "reviewer", actor_session: "extra", status: "running" },
        ],
      },
    ],
  } as unknown as OrchestrationRun;
  assert.equal(orchestrationRunForSession([run], "extra"), run);
  assert.equal(orchestrationRole(run, undefined, "extra"), "reviewer");
  assert.deepEqual(reviewLoad(run, 41000), {
    busy: 1,
    waiting: 1,
    scripts: 1,
    seconds: 40,
  });
  assert.equal(
    reviewReportState(run, run.tasks[2], {
      actor_session: "extra",
      status: "blocked",
      attempt: 1,
    }),
    "reviewPending",
  );
  const ordinary = {
    ...run.tasks[2],
    review_policy: "standard" as const,
    status: "review_wait" as const,
    wait_reason: "review_blocked",
  };
  assert.equal(
    reviewReportState(run, ordinary, {
      actor_session: "extra",
      status: "blocked",
      attempt: 1,
    }),
    "reviewHelp",
  );
  assert.equal(reviewWaitReason(ordinary), "reviewHelp");
  assert.equal(
    reviewWaitReason({ ...ordinary, wait_reason: "clarification" }),
    "clarification",
  );
});
