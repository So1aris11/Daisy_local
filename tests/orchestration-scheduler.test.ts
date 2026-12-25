import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { preparePrompt } from "../packages/daisy/src/harness/shared.ts";
import { jobPayloadHelpers } from "../packages/daisy/src/app/job-payload.ts";
import { profileHelpers } from "../packages/daisy/src/app/profiles.ts";
import { sessionHelpers } from "../packages/daisy/src/app/sessions.ts";
import { ownerUser } from "../packages/daisy/src/access/owner.ts";
import { ownNode } from "./fixtures/runner-calls.ts";
import { OrchestrationService } from "../packages/daisy/src/orchestration/service.ts";
import {
  verificationBackend,
  type VerificationRequest,
} from "../packages/daisy/src/orchestration/verification-backend.ts";
import { visibleReportItems } from "../packages/ui/src/orchestration-view.ts";
import {
  registerSecret,
  redact,
  sensitiveScript,
} from "../packages/daisy/src/observe/redact.ts";
import { MIGRATIONS } from "../packages/daisy/src/store/schema.ts";

async function world(
  workerAgent = "deepseek",
  scheduling: "automatic" | "manual" = "automatic",
  reviewLevel: "legacy" | "L1" | "L2" | "L3" | "default" = "legacy",
  policy: "adaptive" | "classic" | "default" = "classic",
  reviewSide?: import("../packages/daisy/src/orchestration/review-side.ts").ReviewSide,
) {
  const dir = mkdtempSync(join(tmpdir(), "daisy-host-scheduler-"));
  const ctx = await createApp({
    dataDir: dir,
    workspaceHome: dir,
    workspaceRoots: [dir],
    pinGate: false,
    bootstrap: false,
  });
  const node = ownNode(ctx.store, ownerUser().id, "test", "remote");
  ctx.store.run(
    "UPDATE nodes SET capabilities=? WHERE id=?",
    JSON.stringify({
      [workerAgent]: { installed: true },
      daisyTools: { version: 2 },
    }),
    node.id,
  );
  const headers = { authorization: `Bearer ${ctx.issueToken()}` };
  const post = async (path: string, payload: any) => {
    const r = await ctx.app.inject({
      method: "POST",
      url: `/api${path}`,
      headers,
      payload,
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const workspace = await post("/workspaces", {
    nodeId: node.id,
    label: "test",
    path: dir,
  });
  const mainProfile = await post("/profiles", {
    nodeId: node.id,
    agent: "codex",
    label: "main",
    authMode: "subscription",
  });
  const workerProfile = await post("/profiles", {
    nodeId: node.id,
    agent: workerAgent,
    label: "worker",
    authMode: "subscription",
  });
  const createSession = sessionHelpers({
    store: ctx.store,
    opts: { dataDir: dir },
    usableNode: () => {},
  } as any).createSession;
  const main = createSession(ownerUser(), {
    agent: "codex",
    title: "Main",
    workspaceId: workspace.id,
    profileId: mainProfile.id,
    workspaceMode: "shared",
  });
  const events: string[] = [];
  const service = new OrchestrationService({
    reviewSide,
    store: ctx.store,
    createSession,
    broadcast: (event) => {
      if (event) events.push(event.sessionId);
      return event;
    },
  });
  const run = service.createRun(
    ownerUser(),
    main.id,
    undefined,
    workerProfile.id,
    scheduling,
    reviewLevel === "default" ? undefined : reviewLevel,
    true,
    policy === "default" ? undefined : policy,
  );
  const call = (tool: string, args: any = {}, actor = main.id) =>
    service.call(actor, `orchestrator_${tool}`, { runId: run.id, ...args });
  const task = (args: any = {}) =>
    call("task_create", {
      title: "Task",
      prompt: "Implement",
      acceptance: "Verified",
      ...args,
    });
  const read = (id: string) =>
    service.view(run.id).tasks.find((t: any) => t.id === id)!;
  const assignment = (id: string, role = "worker") =>
    read(id)
      .assignments!.filter((a: any) => a.role === role)
      .at(-1)!;
  // Fake Runner facts only: no harness process, network, account or quota.
  const start = (id: string, role = "worker") => {
    const a = assignment(id, role);
    ctx.store.run("UPDATE jobs SET status='running' WHERE id=?", a.job_id);
    service.tick();
    return a;
  };
  const report = (
    id: string,
    status: string,
    role = "worker",
    extra: any = {},
  ) => {
    const a = assignment(id, role);
    const result = call(
      "report",
      {
        taskId: id,
        assignmentId: a.id,
        status,
        summary: status,
        evidence: "Evidence",
        ...extra,
      },
      a.actor_session,
    );
    ctx.store.run("UPDATE jobs SET status='completed' WHERE id=?", a.job_id);
    service.tick();
    return result;
  };
  return {
    events,
    dir,
    ctx,
    service,
    main,
    run,
    call,
    task,
    read,
    assignment,
    start,
    report,
    node,
    headers,
    close: async () => {
      await ctx.app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("local Python token assignments never exempt registered credentials or non-Python code", () => {
  const code = "token=labels[0]+'!local_suffix'";
  assert.notEqual(redact(code), code);
  assert.equal(sensitiveScript(code, "python"), false);
  assert.equal(sensitiveScript(code, "sh"), true);
  registerSecret("labels[0]");
  assert.equal(sensitiveScript(code, "python"), true);
});

test("scoped exploration keeps business criteria once, isolates operator hints and diagnoses submissions", async () => {
  const w = await world("deepseek", "automatic", "default");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "input.csv"), "A");
    assert.throws(() => w.task({ phase: "fastest" }));
    const task = w.task({
      phase: "explore",
      reviewBrief: "cutoff at noon",
      optionalChecks: "later sensitivity",
      prompt: "worker-only staging recipe",
      acceptance: "unique-target",
      reviewCriteria: ["unique-target"],
      reviewPaths: ["input.csv"],
    });
    assert.equal(task.phase, "explore");
    assert.equal(task.review_level, "L2");
    const text = (job: string) =>
      s.one("SELECT text FROM jobs WHERE id=?", job).text as string;
    const workerText = text(w.start(task.id).job_id);
    assert.equal(workerText.split("unique-target").length, 2);
    assert.match(workerText, /later sensitivity/);
    w.report(task.id, "ready");
    await w.service.pumpReviews();
    const r = w.start(task.id, "reviewer");
    const prompt = text(r.job_id);
    assert.equal(prompt.split("unique-target").length, 2);
    assert.match(prompt, /cutoff at noon/);
    assert.doesNotMatch(prompt, /worker-only staging recipe|later sensitivity/);
    const call = (name: string, args: any) =>
      w.call(
        name,
        { taskId: task.id, assignmentId: r.id, ...args },
        r.actor_session,
      );
    const c = {
      criterion: 1,
      kind: "test",
      language: "python",
      script: "assert True",
    };
    const check = (fields: any) =>
      call("review_submit", { checks: [c, { ...c, ...fields }] });
    assert.throws(() => check({}), /submit_plan_before_checks/);
    call("review_plan", { plan: "Verify label isolation" });
    assert.throws(() => check({ timeoutSec: 999 }), /checks\[2\].timeoutSec/);
    assert.throws(
      () => check({ script: "测".repeat(4097) }),
      /checks\[2\].script.*12288/,
    );
    assert.throws(() => check({ criterion: 2 }), /checks\[2\].criterion/);
    for (const script of [
      "token='private-example'",
      "token=abcd",
      "api_token=data[0]",
      "token=rows[0]+'sk-0123456789abcdef'",
      "token=rows[0]\npassword='private-example'",
      "token=rows[0]\n# token=private-example",
    ]) {
      assert.throws(
        () => check({ script }),
        (err: any) =>
          /checks\[2\].script.*sensitive/i.test(err.message) &&
          !err.message.includes("private-example"),
      );
    }
    assert.equal(
      check({
        script:
          "token=statuses[0]+'!review_future_only';assert token not in statuses",
      }).submitted,
      true,
    );
  } finally {
    await w.close();
  }
});

test("a single correction retains successful evidence and cannot replace a failed business assertion", async () => {
  const w = await world("deepseek", "automatic", "L3");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "v.txt"), "yes");
    const t = w.task({
      reviewCriteria: ["original", "not empty"],
      reviewPaths: ["v.txt"],
    });
    w.start(t.id);
    w.report(t.id, "ready");
    await w.service.pumpReviews();
    let r = w.start(t.id, "reviewer");
    const rpc = (tool: string, payload: any) =>
      w.call(
        tool,
        { taskId: t.id, assignmentId: r.id, ...payload },
        r.actor_session,
      );
    const finish = async () => {
      s.run("UPDATE jobs SET status='completed' WHERE id=?", r.job_id);
      w.service.tick();
      await w.service.pumpReviews();
      await w.service.pumpReviews();
      r = w.start(t.id, "reviewer");
    };
    const { snapshotId } = rpc("review_plan", {
      plan: "Read frozen bytes and check nonempty",
    });
    const first = {
      criterion: 1,
      kind: "recompute",
      language: "sql",
      script: "SELECT content='yes' FROM files",
    };
    const second = {
      ...first,
      criterion: 2,
      kind: "counterexample",
      script: "SELECT missing_column FROM files",
    };
    const { checks } = rpc("review_submit", { checks: [first, second] });
    await finish();
    const repair = {
      ...second,
      script: "SELECT length(content)>0 FROM files",
      replacesCheckId: checks[1].id,
    };
    const submit = (patch: any) =>
      rpc("review_submit", {
        snapshotId,
        repairReason: "Correct invalid SQL column name",
        checks: [repair],
        ...patch,
      });
    assert.throws(() => submit({ snapshotId: "0".repeat(64) }));
    assert.throws(() => submit({ repairReason: "" }));
    assert.throws(() =>
      submit({ checks: [{ ...first, replacesCheckId: checks[0].id }] }),
    );
    assert.throws(() => submit({ checks: [{ ...repair, kind: "test" }] }));
    assert.throws(() => submit({ checks: [{ ...repair, criterion: 1 }] }));
    assert.throws(() => submit({ checks: [repair, repair] }));
    assert.throws(() =>
      submit({ checks: [{ ...repair, replacesCheckId: "unknown" }] }),
    );
    const ok = submit({});
    assert.equal(submit({}).duplicate, true);
    await finish();
    const history = w.read(t.id).reviews[0].checks;
    assert.deepEqual(
      history.map((v: any) => v.status),
      ["passed", "blocked", "passed"],
    );
    assert.equal(history[2].replacesCheckId, checks[1].id);
    assert.ok(history[2].repairReason);
    const results = (id: string) => [
      {
        criterion: 1,
        status: "pass",
        note: "as expected",
        evidenceIds: [checks[0].id],
      },
      { criterion: 2, status: "pass", note: "not empty", evidenceIds: [id] },
    ];
    assert.throws(() =>
      w.report(t.id, "approved", "reviewer", {
        snapshotId,
        results: results(checks[1].id),
      }),
    );
    w.report(t.id, "approved", "reviewer", {
      snapshotId,
      results: results(ok.checks.at(-1).id),
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).status, "approved");
    assert.equal(w.read(t.id).attempt, 1);
    assert.equal(w.read(t.id).reviews.length, 1);
  } finally {
    await w.close();
  }
});

test("inherited input paths share reads but keep writers, workspace and exclusive devices out", async () => {
  const w = await world("deepseek", "automatic", "default");
  try {
    await toggleReview(w, false);
    const input = w.task({ resources: ["path:data/labels"] });
    w.start(input.id);
    w.report(input.id, "ready");
    const child = (name: string) =>
      w.task({
        dependsOn: [input.id],
        resources: ["path:outputs/" + name, "read:snapshot:set1"],
      });
    const a = child("a"),
      b = child("b");
    assert.equal(a.wait_reason, "runner");
    assert.equal(b.wait_reason, "runner");
    assert.notEqual(a.worker_session, b.worker_session);
    for (const r of [
      "path:outputs/a/sub",
      "path:data",
      "path:data/labels/sub",
      "workspace",
    ])
      assert.equal(w.task({ resources: [r] }).wait_reason, "resource");
    const dev = w.task({ resources: ["gpu:1"] });
    w.start(dev.id);
    w.report(dev.id, "ready");
    const gpu = (name: string) =>
      w.task({ dependsOn: [dev.id], resources: ["path:" + name] });
    assert.equal(gpu("x").wait_reason, "runner");
    assert.equal(gpu("y").wait_reason, "resource");
  } finally {
    await w.close();
  }
});

test("advisory waits signal offline and quiet assignments once, recover on activity and never redispatch", async () => {
  const w = await world();
  try {
    const t = w.task(),
      a = w.start(t.id),
      s = w.ctx.store;
    const past = Date.now() - 21 * 60000;
    s.run(
      "UPDATE orchestration_assignments SET started=?,created=? WHERE id=?",
      past,
      past,
      a.id,
    );
    s.run("UPDATE nodes SET last_seen=? WHERE id=?", past, w.node.id);
    w.service.tick();
    assert.equal(w.read(t.id).wait_reason, "runner_offline");
    const wake = () =>
      s.all(
        "SELECT * FROM jobs WHERE session_id=? AND request_id LIKE 'orchestration-update:%'",
        w.main.id,
      );
    assert.equal(wake().length, 1);
    s.run("UPDATE jobs SET status='completed' WHERE id=?", wake()[0].id);
    w.service.tick();
    assert.equal(wake().length, 1);
    s.run("UPDATE nodes SET last_seen=? WHERE id=?", Date.now(), w.node.id);
    s.run(
      "UPDATE events SET created=? WHERE session_id=?",
      past,
      a.actor_session,
    );
    w.service.tick();
    assert.equal(w.read(t.id).wait_reason, "activity_quiet");
    s.append(a.actor_session, "item", {
      kind: "agent",
      id: "progress",
      text: "working",
      createdAt: Date.now(),
    } as any);
    w.service.tick();
    assert.equal(w.read(t.id).wait_reason, null);
    assert.equal(w.read(t.id).status, "running");
    assert.equal(w.read(t.id).assignments.length, 1);
  } finally {
    await w.close();
  }
});

test("an exploratory result wakes the coordinator even while a separate order runs", async () => {
  const w = await world("deepseek", "automatic", "default");
  try {
    await toggleReview(w, false);
    const a = w.task({ resources: ["path:one"], phase: "explore" });
    const b = w.task({ resources: ["path:two"] });
    w.start(a.id);
    w.report(a.id, "ready");
    assert.equal(w.read(b.id).wait_reason, "runner");
    assert.equal(w.read(a.id).status, "delivered");
    assert.equal(
      w.ctx.store.all(
        "SELECT id FROM jobs WHERE session_id=? AND request_id LIKE 'orchestration-update:%'",
        w.main.id,
      ).length,
      1,
    );
  } finally {
    await w.close();
  }
});

test("the reviewer can fix Python harness errors twice, but cannot mask an assertion or escape the snapshot", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "a.txt"), "yes");
    const task = w.task({
      reviewPaths: ["a.txt"],
      phase: "validate",
      reviewLevel: "L3",
      prompt: "Original business constraint",
    });
    assert.equal(task.review_level, "L3");
    w.start(task.id);
    w.report(task.id, "ready");
    await w.service.pumpReviews();
    let r = w.start(task.id, "reviewer");
    const prompt = () =>
      s.one("SELECT text FROM jobs WHERE id=?", r.job_id).text;
    assert.match(prompt(), /Original business constraint/);
    const call = (tool: string, args: any) =>
      w.call(
        tool,
        { taskId: task.id, assignmentId: r.id, ...args },
        r.actor_session,
      );
    const { snapshotId } = call("review_plan", {
      plan: "Check the delivered value",
    });
    const c = {
      criterion: 1,
      language: "python",
      kind: "counterexample",
      script: "assert expected != 0",
    };
    const { checks } = call("review_submit", {
      checks: [
        c,
        { ...c, script: "assert value == 1" },
        { ...c, script: "import product; assert product.run()" },
      ],
    });
    // Synthetic Linux receipts, no real process or model.
    const settle = async () => {
      s.run("UPDATE jobs SET status='completed' WHERE id=?", r.job_id);
      w.service.tick();
      await w.service.pumpReviews();
      r = w.start(task.id, "reviewer");
    };
    const fail = (id: string, output: string) =>
      s.run(
        "UPDATE orchestration_checks SET status='failed',exit_code=1,output=? WHERE id=?",
        output,
        id,
      );
    fail(checks[0].id, "NameError: name 'expected' is not defined");
    fail(checks[1].id, "AssertionError: wrong value");
    fail(
      checks[2].id,
      'File "<check>", line 1\nFile "/input/product.py", line 2\nNameError: internal is not defined',
    );
    await settle();
    assert.match(prompt(), /"repairable":true/);
    const repair = (
      id: string,
      script = "expected = value; assert expected != 0",
    ) =>
      call("review_submit", {
        snapshotId,
        repairReason: "Define missing variable before assertion",
        checks: [
          {
            ...c,
            script,
            replacesCheckId: id,
          },
        ],
      });
    assert.throws(() => repair(checks[1].id));
    assert.throws(() =>
      repair(checks[2].id, "import product; assert product.run() # other"),
    );
    assert.throws(() =>
      repair(checks[0].id, "expected = value; assert expected != 0 or True"),
    );
    const fixed = repair(checks[0].id).checks.at(-1);
    fail(fixed.id, "NameError: name 'value' is not defined");
    await settle();
    assert.match(prompt(), /"repairable":true/);
    const again = repair(
      fixed.id,
      "expected = other; assert expected != 0",
    ).checks.at(-1);
    fail(again.id, "NameError: name 'other' is not defined");
    await settle();
    assert.doesNotMatch(prompt(), /"repairable":true/);
    assert.throws(() => repair(again.id), /repair_limit_reached/);
    assert.equal(w.read(task.id).attempt, 1);
  } finally {
    await w.close();
  }
});

test("a negative assertion cannot be waived as a review script error", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "v.txt"), "no");
    const t = w.task({ reviewPaths: ["v.txt"] });
    w.start(t.id);
    w.report(t.id, "ready");
    await w.service.pumpReviews();
    let r = w.start(t.id, "reviewer");
    const rpc = (tool: string, payload: any) =>
      w.call(
        tool,
        { taskId: t.id, assignmentId: r.id, ...payload },
        r.actor_session,
      );
    const { snapshotId } = rpc("review_plan", {
      plan: "Read frozen bytes and check answer",
    });
    const check = {
      criterion: 1,
      kind: "test",
      language: "sql",
      script: "SELECT content='yes' FROM files",
    };
    const { checks } = rpc("review_submit", { checks: [check] });
    s.run("UPDATE jobs SET status='completed' WHERE id=?", r.job_id);
    w.service.tick();
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    r = w.start(t.id, "reviewer");
    assert.throws(() =>
      rpc("review_submit", {
        snapshotId,
        repairReason: "Try to change the expected answer",
        checks: [
          {
            ...check,
            script: "SELECT content='no' FROM files",
            replacesCheckId: checks[0].id,
          },
        ],
      }),
    );
    assert.equal(w.read(t.id).reviews[0].checks[0].status, "failed");
  } finally {
    await w.close();
  }
});

test("new automatic projects default to L2 and a new scheduler can resume a queued check without redispatching its worker", async () => {
  const w = await world("deepseek", "automatic", "default");
  try {
    assert.equal(w.run.review_level, "L2");
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "v.txt"), "yes");
    const a = w.task();
    assert.equal(w.read(a.id).review_level, "L2");
    w.start(a.id);
    w.report(a.id, "ready", "worker", { files: ["v.txt"] });
    await w.service.pumpReviews();
    const reviewer = w.start(a.id, "reviewer");
    const args = { taskId: a.id, assignmentId: reviewer.id };
    w.call(
      "review_plan",
      { ...args, plan: "Check exact file contents" },
      reviewer.actor_session,
    );
    const submitted = w.call(
      "review_submit",
      {
        ...args,
        checks: [
          {
            criterion: 1,
            kind: "test",
            language: "sql",
            script: "SELECT content='yes' FROM files WHERE path='v.txt'",
          },
        ],
      },
      reviewer.actor_session,
    );
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE id=?",
      reviewer.job_id,
    );
    w.service.tick();
    const other = w.task();
    assert.equal(w.assignment(other.id).role, "worker");
    const recovered = new OrchestrationService({
      store: w.ctx.store,
      createSession: () => {
        throw new Error("unexpected new session");
      },
      broadcast: (event) => event,
    });
    await recovered.pumpReviews();
    await recovered.pumpReviews();
    const task = w.read(a.id);
    assert.equal(task.attempt, 1);
    assert.deepEqual(
      task.assignments.map((r: any) => r.role),
      ["worker", "reviewer", "reviewer"],
    );
    assert.equal(task.reviews.length, 1);
    assert.deepEqual(
      task.reviews[0].checks.map((c: any) => [c.id, c.status]),
      [[submitted.checks[0].id, "passed"]],
    );
  } finally {
    await w.close();
  }
});

test("independent review seals the original, requires evidence, yields the reviewer and validates dependencies", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const path = join(w.dir, "value.json");
    writeFileSync(path, '{"value":42}');
    const a = w.task({
      reviewCriteria: ["correct value"],
      reviewPaths: ["value.json"],
    });
    const b = w.task({ dependsOn: [a.id] });
    w.start(a.id);
    w.report(a.id, "ready", "worker", { summary: "Worker secret conclusion" });
    assert.equal(w.read(a.id).wait_reason, "freezing");
    await w.service.pumpReviews();
    const first = w.start(a.id, "reviewer");
    const job = w.ctx.store.one(
      "SELECT text FROM jobs WHERE id=?",
      first.job_id,
    );
    assert.doesNotMatch(job.text, /Worker secret conclusion/);
    const args = { taskId: a.id, assignmentId: first.id };
    const call = (tool: string, data: any) =>
      w.call(tool, { ...args, ...data }, first.actor_session);
    assert.throws(() =>
      w.call("review_plan", { ...args, plan: "check JSON value" }),
    );
    assert.throws(() =>
      call("report", { status: "approved", summary: "looks good" }),
    );
    const plan = call("review_plan", { plan: "check JSON value" });
    assert.equal(plan.worker.summary, "Worker secret conclusion");
    await assert.rejects(
      call("review_read", {
        criterion: 1,
        path: "value.json",
        action: "inspect",
      }),
    );
    const read = await call("review_read", {
      criterion: 1,
      path: "value.json",
    });
    assert.equal(read.text, '{"value":42}');
    const check = {
      criterion: 1,
      kind: "test",
      language: "sql",
      script: "SELECT json_extract(content,'$.value')=42 FROM files",
    };
    call("review_submit", { checks: [check] });
    assert.equal(call("review_submit", { checks: [check] }).duplicate, true);
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE id=?",
      first.job_id,
    );
    await w.service.pumpReviews();
    const second = w.start(a.id, "reviewer");
    assert.notEqual(first.id, second.id);
    const rev = w.read(a.id).reviews.at(-1);
    const evidence = rev.checks.find((c: any) => c.kind === "test");
    assert.equal(evidence.status, "passed", JSON.stringify(rev));
    const verdict = {
      taskId: a.id,
      assignmentId: second.id,
      status: "approved",
      summary: "Checked",
      snapshotId: rev.digest,
    };
    assert.throws(() =>
      call("report", {
        ...verdict,
        results: [
          {
            criterion: 1,
            status: "pass",
            note: "wrong evidence",
            evidenceIds: [read.evidenceId],
          },
        ],
      }),
    );
    const results = [
      {
        criterion: 1,
        status: "pass",
        note: "value matches",
        evidenceIds: [evidence.id],
      },
    ];
    assert.throws(() =>
      call("report", { ...verdict, snapshotId: "a".repeat(64), results }),
    );
    call("report", { ...verdict, results });
    assert.equal(call("report", { ...verdict, results }).duplicate, true);
    assert.notEqual(w.read(a.id).status, "approved");
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE id=?",
      second.job_id,
    );
    await w.service.pumpReviews();
    assert.equal(w.read(a.id).status, "approved");
    writeFileSync(path, '{"value":43}');
    await w.service.pumpReviews();
    assert.equal(w.read(b.id).wait_reason, "dependency_stale");
    assert.equal(w.read(b.id).attempt, 0);
  } finally {
    await w.close();
  }
});

test("review RPC binds current to the authenticated job, rejects wrong IDs and keeps receipts", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const store = w.ctx.store;
    store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "a.txt"), "original");
    const task = w.task({ reviewPaths: ["a.txt"] });
    w.start(task.id);
    w.report(task.id, "ready");
    await w.service.pumpReviews();
    const first = w.start(task.id, "reviewer");
    const rpc = async (a: typeof first, tool: string, extra: object) => {
      const credential = await w.ctx.access.ai.issue(a.actor_session, a.job_id);
      return w.ctx.app.inject({
        method: "POST",
        url: `/api/sessions/${a.actor_session}/orchestration/rpc`,
        headers: { authorization: `Bearer ${credential.token}` },
        payload: {
          tool: "orchestrator_" + tool,
          args: { taskId: task.id, assignmentId: "current", ...extra },
        },
      });
    };
    const plan = { plan: "Compare original contents" };
    assert.equal(
      (await rpc(first, "review_plan", { ...plan, taskId: "other" }))
        .statusCode,
      409,
    );
    assert.throws(() =>
      w.call(
        "review_plan",
        {
          ...plan,
          taskId: task.id,
          assignmentId: "current",
          jobId: first.job_id,
        },
        first.actor_session,
      ),
    );
    const planned = await rpc(first, "review_plan", plan);
    assert.equal(planned.statusCode, 200, planned.body);
    const read = { criterion: 1, path: "a.txt" };
    const wrong = await rpc(first, "review_read", {
      ...read,
      assignmentId: first.id + "x",
    });
    assert.equal(wrong.statusCode, 409);
    assert.equal(wrong.json().code, "orchestration_assignment_mismatch");
    assert.equal(
      (await rpc(first, "review_read", read)).json().text,
      "original",
    );
    const checks = [
      {
        criterion: 1,
        language: "sql",
        kind: "test",
        script: "SELECT content='original' FROM files",
      },
    ];
    const submitted = await rpc(first, "review_submit", { checks });
    assert.equal(submitted.statusCode, 200, submitted.body);
    assert.equal(
      (await rpc(first, "review_submit", { checks })).json().duplicate,
      true,
    );
    store.run("UPDATE jobs SET status='completed' WHERE id=?", first.job_id);
    await w.service.pumpReviews();
    const next = w.start(task.id, "reviewer");
    assert.notEqual(first.id, next.id);
    const verdict = { status: "blocked", summary: "Evidence incomplete" };
    assert.notEqual((await rpc(first, "report", verdict)).statusCode, 200);
    assert.equal(
      (await rpc(next, "report", { ...verdict, assignmentId: first.id }))
        .statusCode,
      409,
    );
    assert.equal(
      w.assignment(task.id, "reviewer").report_error,
      "orchestration_assignment_mismatch",
    );
    const result = await rpc(next, "report", verdict);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal((await rpc(next, "report", verdict)).json().duplicate, true);
    assert.equal(w.assignment(task.id, "reviewer").report_error, null);
    assert.equal(
      w.read(task.id).reports.filter((r: any) => r.status === "blocked").length,
      1,
    );
  } finally {
    await w.close();
  }
});

test("L3 requires a counterexample and review failures retry without worker effects", async () => {
  const w = await world("deepseek", "automatic", "L3");
  try {
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "a.txt"), "original");
    const a = w.task();
    w.start(a.id);
    assert.throws(() => w.report(a.id, "ready"));
    w.report(a.id, "ready", "worker", { files: ["a.txt"] });
    await w.service.pumpReviews();
    const r = w.start(a.id, "reviewer");
    const review = (tool: string, data: any) =>
      w.call(
        tool,
        { taskId: a.id, assignmentId: r.id, ...data },
        r.actor_session,
      );
    assert.throws(() =>
      review("review_plan", { plan: "Verify original", level: "L1" }),
    );
    review("review_plan", { plan: "Verify original version" });
    assert.throws(() =>
      review("review_submit", {
        checks: [
          { kind: "test", criterion: 1, language: "sql", script: "SELECT 1" },
        ],
      }),
    );
    w.report(a.id, "blocked", "reviewer", { summary: "no environment" });
    assert.equal(w.read(a.id).wait_reason, "review_blocked");
    const store = w.ctx.store;
    const main = store.session(w.main.id)!;
    const wake = store.one(
      "SELECT * FROM jobs WHERE session_id=? AND request_id LIKE 'orchestration-update:%' ORDER BY created DESC LIMIT 1",
      main.id,
    );
    assert.ok(wake);
    const reports = store
      .snapshot(main.id)
      .items.filter((i) => i.origin?.orchestration?.status === "blocked");
    assert.equal(reports.length, 2);
    assert.equal(visibleReportItems(reports).length, 1);
    assert.equal(visibleReportItems(reports)[0].id, "user:" + wake.id);
    // A later assignment on the original worker must not postpone a retry
    // that already has an immutable copy of this delivery.
    const other = w.task({ workerName: w.read(a.id).worker_name });
    const next = w.start(other.id);
    assert.equal(next.actor_session, w.assignment(a.id).actor_session);
    w.call("dispatch", { taskId: a.id });
    await w.service.pumpReviews();
    assert.equal(w.read(other.id).status, "running");
    assert.notEqual(w.read(a.id).wait_reason, "worker_end");
    assert.equal(w.read(a.id).attempt, 1);
    assert.notEqual(w.assignment(a.id, "reviewer").id, r.id);
    assert.equal(w.read(a.id).reviews.length, 2);
    assert.equal(
      w.read(a.id).reviews[0].digest,
      w.read(a.id).reviews[1].digest,
    );
  } finally {
    await w.close();
  }
});

async function toggleReview(
  w: Awaited<ReturnType<typeof world>>,
  reviewEnabled: boolean,
  applyToUnstarted = false,
) {
  const response = await w.ctx.app.inject({
    method: "POST",
    url: `/api/orchestration/runs/${w.run.id}/actions`,
    headers: w.headers,
    payload: { action: "review_toggle", reviewEnabled, applyToUnstarted },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().review_enabled, reviewEnabled);
  return response.json();
}

test("owner can create a direct project, reuse it and re-enable its original reviewer", async () => {
  const w = await world();
  try {
    const catalog = await w.ctx.app.inject({
      method: "GET",
      url: "/api/catalog",
      headers: w.headers,
    });
    assert.equal(catalog.json().canToggleReview, true);
    const main = await w.ctx.app.inject({
      method: "POST",
      url: "/api/sessions",
      headers: w.headers,
      payload: {
        title: "Fast",
        agent: "codex",
        workspaceId: w.main.workspaceId,
        profileId: w.main.profileId,
      },
    });
    assert.equal(main.statusCode, 200, main.body);
    const mainSessionId = main.json().id;
    const create = async (reviewEnabled: boolean) =>
      w.ctx.app.inject({
        method: "POST",
        url: "/api/orchestration/runs",
        headers: w.headers,
        payload: { mainSessionId, reviewEnabled },
      });
    const response = await create(false);
    assert.equal(response.statusCode, 200, response.body);
    const run = response.json();
    assert.equal(run.review_enabled, false);
    assert.ok(run.reviewer_session);
    assert.equal((await create(true)).json().review_enabled, false);
    const restored = w.service.setReviewEnabled(run.id, true);
    assert.equal(restored.reviewer_session, run.reviewer_session);
    assert.equal(restored.review_level, "L2");
    assert.equal(
      w.ctx.store.one(
        "SELECT count(*) n FROM jobs WHERE session_id=?",
        run.reviewer_session,
      ).n,
      0,
    );
  } finally {
    await w.close();
  }
});

test("review toggle snapshots only new orders and optionally never-assigned orders", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    assert.equal(w.service.view(w.run.id).review_enabled, true);
    const active = w.task({ reviewEnabled: false });
    const current = w.start(active.id);
    const queued = w.task({ dependsOn: [active.id] });
    const pending = w.task({ dispatch: false });
    const credential = await w.ctx.access.ai.issue(
      current.actor_session,
      current.job_id,
    );
    const denied = await w.ctx.app.inject({
      method: "POST",
      url: `/api/orchestration/runs/${w.run.id}/actions`,
      headers: { authorization: `Bearer ${credential.token}` },
      payload: {
        action: "review_toggle",
        reviewEnabled: false,
        applyToUnstarted: true,
      },
    });
    assert.equal(denied.statusCode, 403);
    await toggleReview(w, false);
    assert.equal(w.read(active.id).review_enabled, true);
    assert.equal(w.read(queued.id).review_enabled, true);
    assert.equal(w.call("status", { self: true }).review_enabled, false);
    assert.equal(
      w.call("status", { self: true }, current.actor_session).review_enabled,
      true,
    );
    const direct = w.task({ dispatch: false, reviewLevel: "L3" });
    assert.equal(w.read(direct.id).review_enabled, false);
    await toggleReview(w, true);
    assert.equal(w.read(direct.id).review_enabled, false);
    await toggleReview(w, false, true);
    assert.equal(w.read(pending.id).review_enabled, false);
    assert.equal(w.read(queued.id).review_enabled, false);
    assert.equal(w.read(active.id).review_enabled, true);
    w.report(active.id, "ready", "worker", { files: ["data.csv"] });
    assert.equal(w.read(active.id).wait_reason, "freezing");
    await toggleReview(w, true, true);
    assert.equal(w.read(direct.id).review_enabled, true);
    assert.equal(w.read(direct.id).review_level, "L3");
    assert.equal(w.read(queued.id).review_enabled, true);
  } finally {
    await w.close();
  }
});

test("direct delivery waits for worker exit, preserves report identity, wakes once and releases dependencies", async () => {
  const w = await world("deepseek", "automatic", "L3");
  try {
    const s = w.ctx.store;
    await toggleReview(w, false);
    const a = w.task();
    const worker = w.start(a.id);
    const b = w.task({ dependsOn: [a.id] });
    await toggleReview(w, true);
    assert.equal(
      w.call("status", { self: true }, worker.actor_session).review_enabled,
      false,
    );
    const ready = {
      taskId: a.id,
      assignmentId: worker.id,
      status: "ready",
      summary: "Self checked",
      evidence: "ok",
    };
    assert.throws(() =>
      w.call("report", { ...ready, status: "delivered" }, worker.actor_session),
    );
    w.call("report", ready, worker.actor_session);
    assert.equal(w.call("report", ready, worker.actor_session).duplicate, true);
    assert.throws(() => w.call("review", { taskId: a.id }));
    assert.equal(w.read(a.id).status, "ready");
    assert.equal(w.read(b.id).attempt, 0);
    assert.equal(w.read(a.id).reviews?.length || 0, 0);
    assert.ok(
      !s
        .snapshot(w.main.id)
        .items.some((i) => i.origin?.orchestration?.taskId === a.id),
    );
    s.run("UPDATE jobs SET status='completed' WHERE id=?", worker.job_id);
    s.run(
      "INSERT INTO live_sessions(session_id,node_id,data,updated,stop) VALUES(?,?,?,?,0)",
      worker.actor_session,
      w.node.id,
      JSON.stringify({ busy: false, pending: [{ id: "bg" }] }),
      Date.now(),
    );
    w.service.tick();
    assert.equal(w.read(a.id).status, "ready");
    assert.equal(w.read(b.id).attempt, 0);
    s.run("DELETE FROM live_sessions WHERE session_id=?", worker.actor_session);
    new OrchestrationService({
      store: s,
      createSession: () => {
        throw Error("unexpected duplicate worker");
      },
      broadcast: (event) => event,
    }).tick();
    assert.equal(w.read(a.id).status, "delivered");
    assert.equal(w.read(a.id).assignments!.length, 1);
    assert.equal(w.read(b.id).attempt, 1);
    assert.equal(w.read(b.id).review_enabled, false);
    const next = w.start(b.id);
    w.report(b.id, "ready");
    w.service.tick();
    await w.service.pumpReviews();
    assert.equal(w.read(b.id).status, "delivered");
    assert.equal(w.call("complete").status, "idle");
    assert.equal(w.read(b.id).reports[0].status, "ready");
    assert.equal(s.one("SELECT count(*) n FROM orchestration_reviews").n, 0);
    const main = s.session(w.main.id)!;
    const wakes = s.all(
      "SELECT * FROM jobs WHERE session_id=? AND request_id LIKE 'orchestration-update:%'",
      main.id,
    );
    assert.equal(wakes.length, 1);
    const items = visibleReportItems(s.snapshot(main.id).items).filter(
      (i) => i.origin?.orchestration?.status === "delivered",
    );
    assert.equal(items.length, 2);
    const source = items.at(-1)!.origin!.orchestration!;
    assert.equal(source.reportId, w.read(b.id).reports[0].id);
    assert.equal(source.senderSessionId, next.actor_session);
    const reviewed = w.task({ dependsOn: [b.id], reviewPaths: ["result.txt"] });
    assert.equal(w.read(reviewed.id).review_enabled, true);
    assert.equal(w.read(reviewed.id).attempt, 1);
    const r = w.start(reviewed.id);
    assert.ok(
      s.one("SELECT text FROM jobs WHERE id=?", r.job_id).text.includes(b.id),
    );
    w.report(reviewed.id, "ready");
    assert.equal(w.read(reviewed.id).wait_reason, "freezing");
  } finally {
    await w.close();
  }
});

test("mixed prerequisites retain approved snapshot validation and disclose unreviewed inputs", async () => {
  const w = await world("deepseek", "automatic", "L1");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "source.txt"), "original");
    const checked = w.task({
      reviewPaths: ["source.txt"],
      resources: ["path:source.txt"],
    });
    w.start(checked.id);
    w.report(checked.id, "ready");
    await w.service.pumpReviews();
    const reviewer = w.start(checked.id, "reviewer");
    const args = { taskId: checked.id, assignmentId: reviewer.id };
    const plan = w.call(
      "review_plan",
      { ...args, plan: "Check original value" },
      reviewer.actor_session,
    );
    const read = await w.call(
      "review_read",
      { ...args, criterion: 1, path: "source.txt" },
      reviewer.actor_session,
    );
    await toggleReview(w, false, true);
    w.report(checked.id, "approved", "reviewer", {
      snapshotId: plan.snapshotId,
      results: [
        {
          criterion: 1,
          status: "pass",
          evidenceIds: [read.evidenceId],
          note: "original is present",
        },
      ],
    });
    await w.service.pumpReviews();
    assert.equal(w.read(checked.id).status, "approved");
    const direct = w.task({ resources: ["path:raw"] });
    w.start(direct.id);
    w.report(direct.id, "ready");
    await toggleReview(w, true);
    const next = w.task({
      resources: ["path:results/a"],
      dependsOn: [checked.id, direct.id],
      reviewPaths: ["source.txt"],
    });
    const peer = w.task({
      resources: ["path:results/b"],
      dependsOn: [checked.id, direct.id],
    });
    assert.equal(w.read(next.id).wait_reason, "validating");
    assert.equal(w.read(peer.id).wait_reason, "validating");
    await w.service.pumpReviews();
    assert.equal(w.read(peer.id).wait_reason, "runner");
    assert.notEqual(
      w.assignment(next.id).actor_session,
      w.assignment(peer.id).actor_session,
    );
    for (const path of ["path:source.txt", "path:raw/chunk"]) {
      const writer = w.task({ resources: [path] });
      assert.equal(writer.wait_reason, "resource");
      w.call("task_cancel", { taskId: writer.id, reason: "probe complete" });
    }
    w.call("task_cancel", { taskId: peer.id, reason: "probe complete" });
    w.start(next.id);
    w.report(next.id, "ready");
    await w.service.pumpReviews();
    const review = w.assignment(next.id, "reviewer");
    const prompt = s.one(
      "SELECT text FROM jobs WHERE id=?",
      review.job_id,
    ).text;
    assert.ok(prompt.includes(direct.id));
    assert.equal(w.read(direct.id).status, "delivered");
    assert.equal(w.read(direct.id).reviews?.length || 0, 0);
    w.call("task_cancel", { taskId: next.id, reason: "finish test" });
    writeFileSync(join(w.dir, "source.txt"), "modified");
    await toggleReview(w, false);
    const stale = w.task({ dependsOn: [checked.id, direct.id] });
    await w.service.pumpReviews();
    assert.equal(w.read(stale.id).wait_reason, "dependency_stale");
    assert.equal(w.read(stale.id).attempt, 0);
  } finally {
    await w.close();
  }
});

test("direct delivery cannot turn an interrupted or unreported job into success or replay it", async () => {
  const w = await world();
  try {
    await toggleReview(w, false);
    const task = w.task();
    await toggleReview(w, true, true);
    assert.equal(w.read(task.id).review_enabled, false);
    const worker = w.start(task.id);
    w.call(
      "report",
      {
        taskId: task.id,
        assignmentId: worker.id,
        status: "ready",
        summary: "done",
      },
      worker.actor_session,
    );
    w.ctx.store.run(
      "UPDATE jobs SET status='interrupted' WHERE id=?",
      worker.job_id,
    );
    w.service.tick();
    assert.equal(w.read(task.id).wait_reason, "delivery_interrupted");
    assert.equal(w.read(task.id).status, "failed");
    const child = w.task({ dependsOn: [task.id] });
    assert.equal(w.read(child.id).attempt, 0);
    w.call("dispatch", { taskId: task.id });
    const attempt = w.start(task.id);
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE id=?",
      attempt.job_id,
    );
    w.service.tick();
    w.service.tick();
    assert.equal(w.read(task.id).wait_reason, "missing_report");
    assert.equal(w.read(task.id).attempt, 2);
    assert.equal(w.read(child.id).attempt, 0);
    assert.throws(() => w.call("complete"));
  } finally {
    await w.close();
  }
});

test("new project policy and cross-review bind two independent L3 reports to a single delivery", async () => {
  const w = await world();
  try {
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const old = w.task({ dispatch: false });
    const res = await w.ctx.app.inject({
      method: "POST",
      url: `/api/orchestration/runs/${w.run.id}/actions`,
      headers: w.headers,
      payload: {
        action: "review_policy",
        reviewLevel: "L3",
        reviewMinimum: "L2",
        crossReview: true,
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const run = res.json();
    assert.ok(run.cross_review);
    assert.ok(
      run.second_reviewer && run.second_reviewer !== run.reviewer_session,
    );
    assert.equal(w.read(old.id).review_level, "legacy");
    assert.throws(() => w.task({ reviewLevel: "L1" }));
    writeFileSync(join(w.dir, "quantity.csv"), "n\n2\n");
    const t = w.task({ reviewPaths: ["quantity.csv"] });
    w.start(t.id);
    w.report(t.id, "ready");
    const seen: string[] = [];
    for (const reviewer of [run.reviewer_session, run.second_reviewer]) {
      await w.service.pumpReviews();
      const r = w.start(t.id, "reviewer");
      assert.equal(r.actor_session, reviewer);
      const args = { taskId: t.id, assignmentId: r.id };
      const invoke = (name: string, values: any) =>
        w.call(name, { ...args, ...values }, reviewer);
      assert.throws(() => invoke("status", {}));
      assert.throws(() =>
        invoke("report_read", { reportId: w.read(t.id).reports[0].id }),
      );
      const plan = invoke("review_plan", {
        plan: "Independently test for negative quantity",
      });
      seen.push(plan.snapshotId);
      invoke("review_submit", {
        checks: [
          {
            criterion: 1,
            kind: "counterexample",
            language: "sql",
            script:
              "SELECT count(*)=0 FROM csv_rows WHERE row_num>1 AND CAST(json_extract(fields,'$[0]') AS INT)<0",
          },
        ],
      });
      w.ctx.store.run(
        "UPDATE jobs SET status='completed' WHERE id=?",
        r.job_id,
      );
      await w.service.pumpReviews();
      w.start(t.id, "reviewer");
      const v = w.read(t.id).reviews.at(-1);
      assert.equal(v.checks[0].status, "passed", JSON.stringify(v));
      w.report(t.id, "approved", "reviewer", {
        snapshotId: v.digest,
        results: [
          {
            criterion: 1,
            status: "pass",
            evidenceIds: [v.checks[0].id],
            note: "No negatives",
          },
        ],
      });
      await w.service.pumpReviews();
      if (seen.length === 1) {
        assert.equal(w.read(t.id).reviews[0].status, "confirmed");
        assert.notEqual(w.read(t.id).status, "approved");
      }
    }
    assert.equal(w.read(t.id).status, "approved");
    assert.equal(seen[0], seen[1]);
    assert.equal(
      w.read(t.id).reports.filter((r: any) => r.status === "approved").length,
      1,
    );
    assert.equal(w.read(t.id).attempt, 1);
    assert.equal(
      w.service.list()[0].tasks.find((r: any) => r.id === t.id).reviews[0]
        .checks[0].script,
      undefined,
    );
  } finally {
    await w.close();
  }
});

test("a stale source can neither pass nor send an unrelated version back to the worker", async () => {
  const w = await world("deepseek", "automatic", "L1");
  try {
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const path = join(w.dir, "data.txt");
    writeFileSync(path, "original");
    const t = w.task();
    w.start(t.id);
    w.report(t.id, "ready", "worker", { files: ["data.txt"] });
    await w.service.pumpReviews();
    const a = w.start(t.id, "reviewer");
    const call = (name: string, values: any) =>
      w.call(
        name,
        { taskId: t.id, assignmentId: a.id, ...values },
        a.actor_session,
      );
    const p = call("review_plan", { plan: "Check original text exactly" });
    writeFileSync(path, "changed");
    const e = await call("review_read", { path: "data.txt", criterion: 1 });
    assert.equal(e.text, "original");
    w.report(t.id, "approved", "reviewer", {
      snapshotId: p.snapshotId,
      results: [
        {
          criterion: 1,
          status: "pass",
          note: "original",
          evidenceIds: [e.evidenceId],
        },
      ],
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).wait_reason, "snapshot_stale");
    assert.throws(() => w.call("dispatch", { taskId: t.id }));
    assert.equal(w.read(t.id).reports.length, 1);
    assert.equal(w.read(t.id).repair_count, 0);
  } finally {
    await w.close();
  }
});

test("only confirmed defects enter repair and cancelled checks never start", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const path = join(w.dir, "v.txt");
    writeFileSync(path, "no");
    const t = w.task({ reviewPaths: ["v.txt"] });
    const first = w.start(t.id);
    w.report(t.id, "ready");
    await w.service.pumpReviews();
    const a = w.start(t.id, "reviewer");
    const invoke = (name: string, values: any) =>
      w.call(
        name,
        { taskId: t.id, assignmentId: a.id, ...values },
        a.actor_session,
      );
    const p = invoke("review_plan", { plan: "Compare literal answer" });
    const e = await invoke("review_read", { path: "v.txt", criterion: 1 });
    w.report(t.id, "rejected", "reviewer", {
      snapshotId: p.snapshotId,
      results: [
        {
          criterion: 1,
          status: "fail",
          note: "Expected yes",
          evidenceIds: [e.evidenceId],
        },
      ],
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).repair_count, 1);
    const second = w.start(t.id);
    assert.equal(first.actor_session, second.actor_session);
    assert.notEqual(first.id, second.id);
    writeFileSync(path, "yes");
    w.report(t.id, "ready");
    await w.service.pumpReviews();
    const b = w.start(t.id, "reviewer");
    assert.throws(() => invoke("review_plan", { plan: "Previous submission" }));
    const later = (name: string, values: any) =>
      w.call(
        name,
        { taskId: t.id, assignmentId: b.id, ...values },
        b.actor_session,
      );
    const p2 = later("review_plan", {
      plan: "Compare literal answer and regressions",
    });
    assert.notEqual(p2.snapshotId, p.snapshotId);
    later("review_submit", {
      checks: [
        {
          criterion: 1,
          kind: "test",
          language: "sql",
          script: "SELECT content='yes' FROM files",
        },
      ],
    });
    w.call("task_cancel", { taskId: t.id, reason: "user cancelled" });
    await w.service.pumpReviews();
    const last = w.read(t.id).reviews.at(-1);
    assert.equal(last.status, "cancelled");
    assert.equal(last.checks[0].status, "cancelled");
    assert.equal(last.checks[0].started, null);
  } finally {
    await w.close();
  }
});

test("a persistent GPT coordinator keeps its team and history while accepting work after becoming idle", async () => {
  const w = await world();
  try {
    assert.equal(w.service.view(w.run.id).status, "idle");
    assert.equal(w.call("complete").status, "idle");
    const first = w.task({ workerName: "implementer", routingMode: "new" });
    w.start(first.id);
    w.report(first.id, "ready");
    w.start(first.id, "reviewer");
    w.report(first.id, "approved", "reviewer");
    assert.equal(w.service.view(w.run.id).status, "idle");
    const before = w.service.view(w.run.id);
    assert.equal(w.call("complete").status, "idle");
    const reused = w.call("run_create", {});
    assert.equal(reused.id, w.run.id);
    assert.equal(reused.reviewer_session, before.reviewer_session);
    const second = w.task({ workerName: "implementer" });
    assert.equal(w.assignment(second.id).actor_session, first.worker_session);
    assert.equal(w.service.view(w.run.id).status, "active");
    assert.equal(w.read(first.id).status, "approved");
    assert.deepEqual(w.read(first.id).reports, before.tasks[0].reports);
    assert.equal(w.ctx.store.session(w.main.id)!.orchestration?.role, "main");
    w.start(second.id);
    w.report(second.id, "ready");
    w.start(second.id, "reviewer");
    w.report(second.id, "approved", "reviewer");
    assert.equal(w.call("complete").status, "idle");
    assert.equal(w.service.list().length, 1);
  } finally {
    await w.close();
  }
});

test("legacy completed manual runs can admit new work and explicitly enable host scheduling without replaying history", async () => {
  const w = await world("deepseek", "manual");
  try {
    const first = w.task({ dispatch: false });
    w.ctx.store.run(
      "UPDATE orchestration_tasks SET status='approved' WHERE id=?",
      first.id,
    );
    w.ctx.store.run(
      "UPDATE orchestration_runs SET status='completed' WHERE id=?",
      w.run.id,
    );
    const reused = w.call("run_create");
    assert.equal(reused.id, w.run.id);
    assert.equal(reused.status, "idle");
    assert.equal(reused.scheduling, "manual");
    assert.equal(w.read(first.id).attempt, 0);
    w.call("scheduler_enable");
    const second = w.task();
    assert.equal(w.read(first.id).status, "approved");
    assert.equal(w.read(first.id).assignments!.length, 0);
    assert.equal(w.assignment(second.id).role, "worker");
    assert.equal(w.service.view(w.run.id).scheduling, "automatic");
  } finally {
    await w.close();
  }
});

test("idle does not waive authenticated coordinator identity or accept another run id", async () => {
  const w = await world();
  const other = await world();
  try {
    // Use a second main in the same store, not an invented session role.
    const session = { ...w.main, id: other.main.id, orchestration: undefined };
    w.ctx.store.save(session);
    const foreign = w.service.createRun(ownerUser(), session.id);
    for (const actor of [foreign.main_session, w.run.reviewer_session]) {
      assert.throws(
        () => w.call("task_create", { title: "Forbidden" }, actor),
        (e: any) => e.code === "orchestration_role",
      );
      assert.throws(
        () => w.call("run_create", { mainSessionId: w.main.id }, actor),
        (e: any) => e.code === "orchestration_role",
      );
    }
    const task = w.task();
    assert.throws(
      () => w.call("task_create", {}, task.worker_session),
      (e: any) => e.code === "orchestration_role",
    );
    assert.equal(w.service.view(foreign.id).tasks.length, 0);
  } finally {
    await w.close();
    await other.close();
  }
});

test("V26 restores both legacy and host-scheduled completed projects without launching jobs or changing team records", async () => {
  for (const scheduling of ["manual", "automatic"] as const) {
    const w = await world("deepseek", scheduling);
    try {
      const a = w.task({ dispatch: false });
      w.ctx.store.run(
        "UPDATE orchestration_tasks SET status='approved' WHERE id=?",
        a.id,
      );
      w.ctx.store.run(
        "UPDATE orchestration_runs SET status='completed' WHERE id=?",
        w.run.id,
      );
      const before = w.service.view(w.run.id);
      const jobs = w.ctx.store.all("SELECT * FROM jobs ORDER BY id");
      const sessions = w.ctx.store.all("SELECT * FROM sessions ORDER BY id");
      w.ctx.store.db.exec(MIGRATIONS.find((m) => m.version === 26)!.sql);
      assert.deepEqual(w.service.view(w.run.id), { ...before, status: "idle" });
      assert.deepEqual(w.ctx.store.all("SELECT * FROM jobs ORDER BY id"), jobs);
      assert.deepEqual(
        w.ctx.store.all("SELECT * FROM sessions ORDER BY id"),
        sessions,
      );
      const next = w.task();
      assert.equal(next.run_id, w.run.id);
      assert.equal(w.read(a.id).attempt, 0);
      assert.equal(w.service.view(w.run.id).status, "active");
    } finally {
      await w.close();
    }
  }
});

test("project remains active while reported member jobs or background work are still running", async () => {
  const w = await world();
  try {
    const a = w.task();
    w.start(a.id);
    w.report(a.id, "ready");
    const review = w.start(a.id, "reviewer");
    w.call(
      "report",
      {
        taskId: a.id,
        assignmentId: review.id,
        status: "approved",
        summary: "Approved",
      },
      review.actor_session,
    );
    assert.equal(w.service.view(w.run.id).status, "active");
    assert.throws(
      () => w.call("complete"),
      (e: any) => e.code === "orchestration_no_tasks",
    );
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE id=?",
      review.job_id,
    );
    w.ctx.store.run(
      "INSERT OR REPLACE INTO live_sessions(session_id,node_id,data,updated) VALUES(?,?,?,?)",
      review.actor_session,
      w.node.id,
      JSON.stringify({ busy: true, pending: [] }),
      Date.now(),
    );
    w.service.tick();
    assert.equal(w.service.view(w.run.id).status, "active");
    w.ctx.store.run(
      "DELETE FROM live_sessions WHERE session_id=?",
      review.actor_session,
    );
    w.service.tick();
    assert.equal(w.service.view(w.run.id).status, "idle");
  } finally {
    await w.close();
  }
});

test("host reuses idle workers before preparing another compatible session for parallel work", async () => {
  const w = await world();
  try {
    w.call("worker_ensure", {
      name: "alpha",
      capabilities: ["api", "test"],
      instructions: "Verify the API contract",
      responsibilities: "API",
    });
    const beta = w.call("worker_ensure", {
      name: "beta",
      capabilities: ["api"],
    });
    const a = w.task({
      workerName: "alpha",
      requiredCapabilities: ["api"],
      resources: ["api"],
    });
    assert.equal(a.status, "queued");
    assert.equal(w.read(a.id).worker_name, "alpha");
    const b = w.task({
      workerName: "alpha",
      requiredCapabilities: ["api"],
      resources: ["ui"],
    });
    assert.equal(w.read(b.id).worker_session, beta.session_id);
    const c = w.task({
      workerName: "alpha",
      requiredCapabilities: ["api"],
      resources: ["docs"],
    });
    assert.equal(w.read(c.id).status, "queued");
    assert.equal(w.read(c.id).attempt, 1);
    const clone = w
      .call("workers")
      .find((x: any) => x.session_id === c.worker_session);
    assert.equal(
      new Set([a.worker_session, b.worker_session, c.worker_session]).size,
      3,
    );
    assert.deepEqual(clone.capabilities, ["api", "test"]);
    assert.equal(clone.responsibilities, "API");
    assert.equal(clone.profile_id, a.profile_id);
    assert.match(
      w.ctx.store.one(
        "SELECT text FROM jobs WHERE id=?",
        w.assignment(c.id).job_id,
      ).text,
      /Verify the API contract/,
    );
    w.start(a.id);
    assert.equal(w.read(a.id).status, "running");
    assert.equal(
      w.ctx.store.session(w.read(a.id).worker_session!)!.orchestration!.taskId,
      a.id,
    );
    assert.equal(w.read(c.id).wait_reason, "runner");
    assert.equal(w.read(c.id).assignments!.length, 1);
    const pinned = w.task({
      workerName: "alpha",
      workerPolicy: "require",
      resources: ["tests"],
    });
    assert.equal(pinned.wait_reason, "original_busy");
    assert.equal(w.call("workers").length, 3);
    w.report(a.id, "ready");
    assert.equal(w.read(pinned.id).worker_session, a.worker_session);
  } finally {
    await w.close();
  }
});

test("admission gates creation, overlapping paths and shared immutable reads, and bounds node reservations", async () => {
  const w = await world();
  try {
    const a = w.task({
      title: "Build",
      resources: ["path:src/api", "read:snapshot:v1"],
    });
    const b = w.task({
      title: "Nested",
      routingMode: "new",
      workerName: "nested",
      resources: ["path:src/api/file.ts"],
    });
    assert.equal(b.wait_reason, "resource");
    assert.equal(b.wait_detail, "Build");
    const d = w.task({ dependsOn: [a.id], resources: ["path:docs"] });
    assert.equal(d.wait_reason, "dependency");
    assert.equal(d.wait_detail, "Build");
    assert.equal(
      w.task({ resources: ["snapshot:v1"] }).wait_reason,
      "resource",
    );
    assert.equal(w.task().wait_reason, "resource");
    assert.equal(w.call("workers").length, 1);
    assert.throws(() => w.task({ resources: ["path:../outside"] }));
    assert.throws(() => w.task({ resources: [] }));
    for (let i = 0; i < 5; i++) {
      const t = w.task({
        resources: ["read:snapshot:v1", "path:src/api-" + i],
      });
      assert.ok(t.worker_session);
    }
    const next = w.task({ resources: ["gpu:1"] });
    assert.equal(next.wait_reason, "capacity");
    assert.equal(w.call("workers").length, 6);
    w.start(a.id);
    w.report(a.id, "ready");
    assert.equal(w.read(next.id).worker_session, a.worker_session);
    assert.equal(w.read(b.id).wait_reason, "resource");
    assert.equal(w.read(d.id).wait_reason, "dependency");
  } finally {
    await w.close();
  }
});

test("missing configuration notifies main once and matching configuration unblocks work without manual dispatch", async () => {
  const w = await world();
  try {
    const t = w.task({ requiredCapabilities: ["lab"], resources: ["bench"] });
    assert.equal(t.wait_reason, "capability");
    assert.equal(w.call("workers").length, 0);
    const notices = () =>
      w.ctx.store.all("SELECT * FROM jobs WHERE session_id=?", w.main.id);
    assert.equal(notices().length, 1);
    assert.match(notices()[0].text, /lab/);
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE session_id=?",
      w.main.id,
    );
    w.service.tick();
    w.call("dispatch", { taskId: t.id });
    assert.equal(notices().length, 1);
    w.ctx.store.run(
      "UPDATE nodes SET capabilities=? WHERE id=?",
      JSON.stringify({ deepseek: { installed: false } }),
      w.node.id,
    );
    w.service.tick();
    assert.equal(w.read(t.id).wait_reason, "tools");
    assert.equal(notices().length, 2);
    w.call("worker_ensure", { name: "lab", capabilities: ["lab"] });
    assert.equal(w.read(t.id).attempt, 0);
    w.ctx.store.run(
      "UPDATE nodes SET capabilities=? WHERE id=?",
      JSON.stringify({
        deepseek: { installed: true },
        daisyTools: { version: 2 },
      }),
      w.node.id,
    );
    w.service.tick();
    assert.equal(w.read(t.id).worker_name, "lab");
    assert.equal(w.read(t.id).wait_detail, null);
    const bad = w.task({
      worktreePath: join(w.dir, "missing"),
      resources: ["other"],
    });
    assert.equal(bad.wait_reason, "worktree");
    assert.equal(w.call("workers").length, 1);
  } finally {
    await w.close();
  }
});

test("local directory claims are checked before allocation and passed to the worker without changing its workspace", async () => {
  const w = await world();
  try {
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const path = join(w.dir, "tree");
    const a = w.task({ worktreePath: path, resources: ["path:tree/api"] });
    assert.equal(a.wait_reason, "worktree");
    mkdirSync(path);
    w.service.tick();
    const job = w.ctx.store.one(
      "SELECT text FROM jobs WHERE id=?",
      w.assignment(a.id).job_id,
    );
    assert.ok(job.text.includes(path));
    assert.match(job.text, /path:tree\/api/);
    const b = w.task({ worktreePath: path, resources: ["path:tree/docs"] });
    assert.ok(b.worker_session);
    assert.notEqual(b.worker_session, w.read(a.id).worker_session);
    assert.equal(
      w.ctx.store.session(b.worker_session)!.workspaceId,
      w.main.workspaceId,
    );
    const outside = w.task({
      worktreePath: join(w.dir, ".."),
      resources: ["other"],
    });
    assert.equal(outside.wait_reason, "worktree");
  } finally {
    await w.close();
  }
});

test("role expansion preserves the configured model and does not route to another billing tier", async () => {
  const w = await world();
  try {
    const a = w.call("worker_ensure", { name: "first", capabilities: ["api"] });
    w.call("worker_ensure", { name: "other", capabilities: ["api"] });
    const session = w.ctx.store.session(a.session_id)!;
    session.settings = {
      ...session.settings,
      model: "fixture-model",
      serviceTier: "default",
      permissionPolicy: "ask",
    };
    w.ctx.store.save(session);
    w.task({
      workerName: "first",
      requiredCapabilities: ["api"],
      resources: ["x"],
    });
    const b = w.task({
      workerName: "first",
      requiredCapabilities: ["api"],
      resources: ["y"],
    });
    assert.notEqual(b.worker_name, "other");
    assert.equal(
      w.ctx.store.session(a.session_id)!.settings?.permissionPolicy,
      "ask",
    );
    assert.equal(
      w.ctx.store.session(b.worker_session)!.settings?.permissionPolicy,
      "ask",
    );
    assert.equal(
      w.ctx.store.session(b.worker_session)!.settings?.model,
      "fixture-model",
    );
    assert.equal(
      w.ctx.store.session(b.worker_session)!.settings?.serviceTier,
      "default",
    );
  } finally {
    await w.close();
  }
});

test("only main can reassign a stopped execution; late reports cannot affect the replacement", async () => {
  const w = await world();
  try {
    const a = w.task({ workerName: "first", routingMode: "new" });
    const original = w.start(a.id);
    const spare = w.call("worker_ensure", { name: "spare" });
    const change = {
      taskId: a.id,
      reassignTo: "spare",
      reason: "Original unavailable",
    };
    assert.throws(() => w.call("dispatch", change));
    w.call(
      "report",
      {
        taskId: a.id,
        assignmentId: original.id,
        status: "blocked",
        summary: "Stopped",
      },
      a.worker_session,
    );
    assert.throws(() => w.call("dispatch", change));
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE id=?",
      original.job_id,
    );
    w.call("worker_ensure", { name: "first", retired: true });
    w.call("dispatch", { taskId: a.id });
    assert.equal(w.read(a.id).wait_reason, "original_unavailable");
    assert.throws(() => w.call("dispatch", change, spare.session_id));
    assert.throws(() => w.call("dispatch", { ...change, reason: "" }));
    w.call("dispatch", change);
    const next = w.start(a.id);
    assert.equal(next.actor_session, spare.session_id);
    assert.notEqual(next.id, original.id);
    assert.equal(next.attempt, 2);
    assert.throws(() =>
      w.call(
        "report",
        {
          taskId: a.id,
          assignmentId: original.id,
          status: "ready",
          summary: "Late",
        },
        a.worker_session,
      ),
    );
    w.report(a.id, "ready");
    w.start(a.id, "reviewer");
    w.report(a.id, "rejected", "reviewer");
    assert.equal(w.assignment(a.id).actor_session, spare.session_id);
  } finally {
    await w.close();
  }
});

test("failed preparation rolls back just that worker, stops retrying, and preserves other assignments", async () => {
  const w = await world();
  try {
    w.ctx.store.run(
      "CREATE TEMP TRIGGER fail_worker BEFORE INSERT ON orchestration_assignments BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
    );
    const a = w.task({ resources: ["a"] });
    assert.equal(a.wait_reason, "launch_failed");
    assert.deepEqual(w.events, [w.main.id]);
    assert.equal(a.status, "failed");
    assert.equal(a.attempt, 0);
    assert.equal(w.call("workers").length, 0);
    w.ctx.store.run("DROP TRIGGER fail_worker");
    const b = w.task({ resources: ["b"] });
    assert.equal(w.read(a.id).assignments!.length, 0);
    assert.equal(w.read(b.id).attempt, 1);
    w.call("dispatch", { taskId: a.id });
    assert.equal(w.read(a.id).attempt, 1);
  } finally {
    await w.close();
  }
});

test("a read-only template requires runner support; a tagged shared worker cannot impersonate it", async () => {
  const w = await world();
  try {
    const t = w.task({
      requiredCapabilities: ["read"],
      resources: ["read:snapshot:r1"],
    });
    assert.equal(t.wait_reason, "tools");
    assert.equal(w.call("workers").length, 0);
    w.ctx.store.run(
      "UPDATE nodes SET capabilities=? WHERE id=?",
      JSON.stringify({
        deepseek: { installed: true },
        daisyTools: { version: 2 },
        workspaceAccess: { version: 3, readOnly: true },
      }),
      w.node.id,
    );
    w.service.tick();
    const worker = w.read(t.id).worker_session!;
    assert.equal(w.ctx.store.session(worker)!.workspaceMode, "read-only");
    const role = w.call("worker_ensure", {
      name: "audit",
      capabilities: ["read", "audit"],
    });
    assert.equal(
      w.ctx.store.session(role.session_id)!.workspaceMode,
      "read-only",
    );
    const audit = w.task({
      requiredCapabilities: ["read", "audit"],
      resources: ["read:snapshot:r1"],
    });
    assert.equal(audit.worker_session, role.session_id);
    w.start(t.id);
    w.report(t.id, "ready");
    const write = w.task({ resources: ["path:out"] });
    assert.notEqual(write.worker_session, worker);
    assert.equal(
      w.ctx.store.session(write.worker_session)!.workspaceMode,
      "shared",
    );
  } finally {
    await w.close();
  }
});

test("a full roster blocks automatic creation until an unused worker retires; history is retained", async () => {
  const w = await world();
  try {
    for (let i = 0; i < 12; i++)
      w.call("worker_ensure", {
        name: "pool-" + i,
        capabilities: i === 0 ? ["data"] : [],
      });
    const a = w.task({ requiredCapabilities: ["data"], resources: ["a"] });
    const b = w.task({ requiredCapabilities: ["data"], resources: ["b"] });
    assert.equal(b.wait_reason, "retention");
    assert.equal(w.call("workers").length, 12);
    assert.throws(() => w.call("worker_ensure", { name: "overflow" }));
    w.call("worker_ensure", { name: "pool-1", retired: true });
    assert.ok(w.read(b.id).worker_session);
    assert.notEqual(w.read(b.id).worker_session, a.worker_session);
    assert.equal(
      w.call("workers").filter((v: any) => !v.retired_at).length,
      12,
    );
    assert.ok(
      w.call("workers").find((v: any) => v.name === "pool-1").retired_at,
    );
  } finally {
    await w.close();
  }
});

test("idle automatic workers may retire at the retention limit without deleting reports or sessions", async () => {
  const w = await world();
  try {
    const a = w.task();
    w.start(a.id);
    w.report(a.id, "ready");
    w.start(a.id, "reviewer");
    w.report(a.id, "approved", "reviewer");
    w.ctx.store.run(
      "UPDATE orchestration_workers SET updated=1 WHERE session_id=?",
      a.worker_session,
    );
    w.ctx.store.run(
      "UPDATE jobs SET created=1 WHERE session_id=?",
      a.worker_session,
    );
    for (let i = 0; i < 11; i++)
      w.call("worker_ensure", {
        name: "role-" + i,
        capabilities: i === 0 ? ["lab"] : [],
      });
    w.task({ requiredCapabilities: ["lab"], resources: ["a"] });
    const b = w.task({ requiredCapabilities: ["lab"], resources: ["b"] });
    assert.ok(b.worker_session);
    assert.ok(
      w.call("workers").find((v: any) => v.session_id === a.worker_session)
        .retired_at,
    );
    assert.ok(w.ctx.store.session(a.worker_session));
    assert.equal(w.read(a.id).reports.length, 2);
  } finally {
    await w.close();
  }
});

test("dependencies, automatic review and fenced reports form a durable workflow", async () => {
  const w = await world();
  try {
    const a = w.task();
    const b = w.task({ dependsOn: [a.id] });
    assert.equal(w.read(b.id).wait_reason, "dependency");
    w.start(a.id);
    const old = w.assignment(a.id);
    assert.throws(() =>
      w.call(
        "report",
        { taskId: a.id, status: "ready", summary: "missing fence" },
        old.actor_session,
      ),
    );
    w.report(a.id, "ready");
    assert.equal(w.read(a.id).status, "ready");
    assert.ok(w.assignment(a.id, "reviewer"));
    w.start(a.id, "reviewer");
    assert.equal(w.read(a.id).status, "reviewing");
    w.report(a.id, "rejected", "reviewer");
    const next = w.assignment(a.id);
    assert.notEqual(next.id, old.id);
    assert.equal(next.actor_session, old.actor_session);
    assert.throws(() =>
      w.call(
        "report",
        {
          taskId: a.id,
          assignmentId: old.id,
          status: "failed",
          summary: "late",
        },
        old.actor_session,
      ),
    );
    assert.equal(w.read(b.id).attempt, 0);
    w.start(a.id);
    w.report(a.id, "ready");
    w.start(a.id, "reviewer");
    w.report(a.id, "approved", "reviewer");
    assert.equal(w.read(b.id).attempt, 1);
    assert.equal(w.read(b.id).status, "queued");
    const before = w.read(b.id).assignments!.length;
    new OrchestrationService({
      store: w.ctx.store,
      createSession: () => {
        throw Error("duplicate launch");
      },
      broadcast: () => {},
    } as any).tick();
    assert.equal(w.read(b.id).assignments!.length, before);
  } finally {
    await w.close();
  }
});

test("blocked work resumes explicitly, terminal tasks drain safely, and repeated rejections advise the main while repair continues", async () => {
  const w = await world();
  try {
    const a = w.task();
    w.start(a.id);
    w.report(a.id, "blocked");
    assert.equal(w.read(a.id).status, "blocked");
    w.call("dispatch", { taskId: a.id });
    assert.equal(w.read(a.id).attempt, 2);
    w.start(a.id);
    w.report(a.id, "ready");
    w.start(a.id, "reviewer");
    w.report(a.id, "approved", "reviewer");
    const b = w.task();
    const current = w.start(b.id);
    const credential = await w.ctx.access.ai.issue(
      current.actor_session,
      current.job_id,
    );
    const fromAi = await w.ctx.app.inject({
      method: "POST",
      url: `/api/orchestration/runs/${w.run.id}/actions`,
      headers: { authorization: `Bearer ${credential.token}` },
      payload: {
        action: "cancel",
        taskId: b.id,
        reason: "unauthorized owner action",
      },
    });
    assert.equal(fromAi.statusCode, 403);
    w.call("task_cancel", { taskId: b.id, reason: "No longer needed" });
    assert.equal(w.read(b.id).status, "cancelled");
    assert.throws(() => w.call("complete"));
    w.ctx.store.run(
      "UPDATE jobs SET status='interrupted' WHERE id=?",
      current.job_id,
    );
    w.service.tick();
    assert.equal(w.call("complete").status, "idle");
    assert.equal(w.task().run_id, w.run.id);
  } finally {
    await w.close();
  }
  const v = await world();
  try {
    const a = v.task();
    for (let i = 0; i < 3; i++) {
      v.start(a.id);
      v.report(a.id, "ready");
      v.start(a.id, "reviewer");
      v.report(a.id, "rejected", "reviewer");
    }
    assert.notEqual(v.read(a.id).wait_reason, "replan");
    assert.equal(v.read(a.id).attempt, 4);
  } finally {
    await v.close();
  }
});

test("historic unscoped context does not block a new assignment, while current follow-ups must be acknowledged", async () => {
  const w = await world();
  try {
    w.ctx.store.run(
      "UPDATE nodes SET capabilities=? WHERE id=?",
      JSON.stringify({ agentFeatures: { deepseek: { steer: "native" } } }),
      w.node.id,
    );
    const worker = w.call("worker_ensure", { name: "persistent" });
    const old = w.call("message_send", {
      to: "persistent",
      body: "Earlier general context",
    });
    w.ctx.store.run(
      "UPDATE orchestration_messages SET created=1 WHERE id=?",
      old.id,
    );
    const task = w.task({ workerName: "persistent" });
    const a = w.start(task.id);
    assert.equal(
      w.ctx.store.one(
        "SELECT count(*) n FROM live_inputs WHERE job_id=?",
        a.job_id,
      ).n,
      0,
    );
    assert.deepEqual(
      { ...w.call("status", { self: true }, a.actor_session).assignment },
      { id: a.id, task_id: task.id, attempt: 1, role: "worker" },
    );
    assert.equal(w.call("inbox", {}, worker.session_id).length, 0);
    assert.equal(
      w.call("inbox", { history: true }, worker.session_id)[0].id,
      old.id,
    );
    const followup = w.call("message_send", {
      to: "persistent",
      body: "Current acceptance detail",
    });
    assert.equal(followup.task_id, task.id);
    const input = w.ctx.store.one(
      "SELECT text FROM live_inputs WHERE job_id=?",
      a.job_id,
    ).text;
    assert.match(input, /Current acceptance detail/);
    assert.doesNotMatch(input, /Earlier general context/);
    assert.throws(
      () => w.report(task.id, "ready"),
      (e: any) => e.code === "orchestration_inbox_unread",
    );
    const unread = w.call(
      "inbox_ack",
      { assignmentId: a.id, messageIds: [followup.id] },
      worker.session_id,
    );
    assert.equal(unread.length, 0);
    w.report(task.id, "ready");
    assert.equal(w.read(task.id).status, "ready");
    assert.equal(w.assignment(task.id, "reviewer").status, "queued");
    assert.equal(
      w.ctx.store.one(
        "SELECT read_at FROM orchestration_messages WHERE id=?",
        old.id,
      ).read_at,
      null,
    );
  } finally {
    await w.close();
  }
});

test("report rejection records survive rollback and distinguish missing fields from missing reports", async () => {
  const w = await world();
  try {
    const task = w.task();
    const a = w.start(task.id);
    assert.throws(
      () =>
        w.call(
          "report",
          { taskId: task.id, status: "ready", summary: "Done" },
          a.actor_session,
        ),
      (e: any) => e.code === "orchestration_assignment_required",
    );
    assert.equal(
      w.assignment(task.id).report_error,
      "orchestration_assignment_required",
    );
    w.ctx.store.run("UPDATE jobs SET status='completed' WHERE id=?", a.job_id);
    w.service.tick();
    assert.equal(w.read(task.id).wait_reason, "report_rejected");
    assert.equal(w.read(task.id).reports.length, 0);
    assert.equal(w.read(task.id).attempt, 1);
    assert.equal(
      w.ctx.store.one(
        "SELECT count(*) n FROM jobs WHERE session_id=?",
        a.actor_session,
      ).n,
      1,
    );
  } finally {
    await w.close();
  }
});

test("correcting a rejected report in the same execution succeeds without repeating work", async () => {
  const w = await world();
  try {
    const task = w.task();
    const a = w.start(task.id);
    assert.throws(() =>
      w.call(
        "report",
        { taskId: task.id, status: "ready", summary: "Done" },
        a.actor_session,
      ),
    );
    w.report(task.id, "ready");
    assert.equal(w.assignment(task.id).report_error, null);
    assert.equal(w.read(task.id).reports.length, 1);
    assert.equal(w.read(task.id).attempt, 1);
  } finally {
    await w.close();
  }
});

test("typed inbox batches context without creating per-message jobs, status is silent and acknowledgements are fenced", async () => {
  const w = await world();
  try {
    const a = w.task();
    w.start(a.id);
    const current = w.assignment(a.id);
    for (let i = 0; i < 5; i++)
      w.call("message_send", {
        to: w.read(a.id).worker_name,
        body: `Fact ${i}`,
        taskId: a.id,
      });
    const count = () =>
      w.ctx.store.one(
        "SELECT count(*) n FROM jobs WHERE session_id=?",
        current.actor_session,
      ).n;
    assert.equal(count(), 1);
    const inbox = w.call("inbox", {}, current.actor_session);
    assert.equal(inbox.length, 5);
    w.call(
      "inbox_ack",
      { assignmentId: current.id, messageIds: inbox.map((m: any) => m.id) },
      current.actor_session,
    );
    assert.equal(w.call("inbox", {}, current.actor_session).length, 0);
    w.call(
      "message_send",
      { to: "main", kind: "status", body: "Still working" },
      current.actor_session,
    );
    assert.equal(
      w.ctx.store.one(
        "SELECT count(*) n FROM jobs WHERE session_id=?",
        w.main.id,
      ).n,
      0,
    );
    assert.throws(() =>
      w.call(
        "inbox_ack",
        { assignmentId: "old", messageIds: [] },
        current.actor_session,
      ),
    );
    const toMain = w.call(
      "message_send",
      { to: "main", kind: "request", taskId: a.id, body: "Need a decision" },
      current.actor_session,
    );
    assert.equal(w.call("inbox")[0].id, toMain.id);
    w.call("inbox_ack", { messageIds: [toMain.id] });
    assert.equal(w.call("inbox").length, 0);
  } finally {
    await w.close();
  }
});

test("native inbox uses the existing input channel, never mutates claimed input, and requires explicit read acknowledgement", async () => {
  const w = await world();
  try {
    w.ctx.store.run(
      "UPDATE nodes SET capabilities=? WHERE id=?",
      JSON.stringify({ agentFeatures: { deepseek: { steer: "native" } } }),
      w.node.id,
    );
    const a = w.task();
    w.start(a.id);
    const current = w.assignment(a.id);
    const first = w.call("message_send", {
      to: w.read(a.id).worker_name,
      body: "First fact",
      taskId: a.id,
    });
    const second = w.call("message_send", {
      to: w.read(a.id).worker_name,
      body: "Second fact",
      taskId: a.id,
    });
    let inputs = w.ctx.store.all(
      "SELECT * FROM live_inputs WHERE job_id=?",
      current.job_id,
    );
    assert.equal(inputs.length, 1);
    assert.match(inputs[0].text, /First fact/);
    assert.match(inputs[0].text, /Second fact/);
    assert.equal(w.call("inbox", {}, current.actor_session).length, 2);
    assert.throws(() => w.report(a.id, "ready"), /inbox|补充信息/);
    const original = inputs[0].text;
    w.ctx.store.run(
      "UPDATE live_inputs SET status='dispatched' WHERE id=?",
      inputs[0].id,
    );
    w.call("message_send", {
      to: w.read(a.id).worker_name,
      body: "Third fact",
      taskId: a.id,
    });
    inputs = w.ctx.store.all(
      "SELECT * FROM live_inputs WHERE job_id=? ORDER BY created,rowid",
      current.job_id,
    );
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0].text, original);
    assert.throws(() =>
      w.call(
        "inbox_ack",
        { assignmentId: current.id, messageIds: [first.id, "foreign"] },
        current.actor_session,
      ),
    );
    assert.equal(w.call("inbox", {}, current.actor_session).length, 3);
    w.call(
      "inbox_ack",
      {
        assignmentId: current.id,
        messageIds: w
          .call("inbox", {}, current.actor_session)
          .map((m: any) => m.id),
      },
      current.actor_session,
    );
    w.report(a.id, "ready");
    assert.equal(
      w.ctx.store.one(
        "SELECT read_at FROM orchestration_messages WHERE id=?",
        second.id,
      ).read_at > 0,
      true,
    );
  } finally {
    await w.close();
  }
});

test("resource claims protect review, superseded dependencies follow their replacement, and cancellation fences running work", async () => {
  const w = await world();
  try {
    const a = w.task();
    const b = w.task();
    assert.equal(w.read(b.id).wait_reason, "resource");
    const downstream = w.task({ dependsOn: [a.id], resources: ["docs"] });
    w.start(a.id);
    const old = w.assignment(a.id);
    w.call("task_cancel", {
      taskId: a.id,
      supersededBy: b.id,
      reason: "Replacement",
    });
    assert.equal(w.read(a.id).status, "superseded");
    assert.equal(
      w.ctx.store.one("SELECT cancel FROM jobs WHERE id=?", old.job_id).cancel,
      1,
    );
    assert.throws(() =>
      w.call(
        "report",
        {
          taskId: a.id,
          assignmentId: old.id,
          status: "ready",
          summary: "late",
        },
        old.actor_session,
      ),
    );
    assert.equal(w.read(b.id).attempt, 0);
    w.ctx.store.run(
      "UPDATE jobs SET status='interrupted' WHERE id=?",
      old.job_id,
    );
    w.ctx.store.run(
      "INSERT INTO live_sessions(session_id,node_id,data,updated,stop) VALUES(?,?,?,?,0)",
      old.actor_session,
      w.node.id,
      JSON.stringify({
        busy: false,
        pending: [{ id: "background", kind: "task" }],
      }),
      Date.now(),
    );
    w.service.tick();
    assert.equal(w.read(b.id).attempt, 0);
    assert.equal(w.read(a.id).wait_reason, "stopping");
    w.ctx.store.run(
      "UPDATE live_sessions SET data=? WHERE session_id=?",
      JSON.stringify({ busy: false, pending: [] }),
      old.actor_session,
    );
    w.service.tick();
    assert.equal(w.read(b.id).attempt, 1);
    w.start(b.id);
    w.report(b.id, "ready");
    assert.equal(w.read(downstream.id).attempt, 0);
    w.start(b.id, "reviewer");
    w.report(b.id, "approved", "reviewer");
    assert.equal(w.read(downstream.id).attempt, 1);
  } finally {
    await w.close();
  }
});

test("completed fake turns without reports fail visibly and do not automatically replay effects", async () => {
  const w = await world();
  try {
    const a = w.task();
    const current = w.start(a.id);
    w.ctx.store.run(
      "UPDATE jobs SET status='error' WHERE id=?",
      current.job_id,
    );
    w.service.tick();
    w.service.tick();
    assert.equal(w.read(a.id).status, "failed");
    assert.equal(w.read(a.id).wait_reason, "missing_report");
    assert.equal(w.read(a.id).assignments!.length, 1);
    w.call("dispatch", { taskId: a.id });
    assert.equal(w.read(a.id).attempt, 2);
  } finally {
    await w.close();
  }
});

test("owner management routes enable only quiescent manual runs and enforce task scope", async () => {
  const w = await world("deepseek", "manual");
  try {
    const action = async (payload: any) =>
      w.ctx.app.inject({
        method: "POST",
        url: `/api/orchestration/runs/${w.run.id}/actions`,
        headers: w.headers,
        payload,
      });
    const a = w.task();
    const refused = await action({ action: "enable" });
    assert.equal(refused.statusCode, 409);
    w.ctx.store.run(
      "UPDATE orchestration_tasks SET status='approved' WHERE id=?",
      a.id,
    );
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE session_id=?",
      a.worker_session,
    );
    const enabled = await action({ action: "enable" });
    assert.equal(enabled.statusCode, 200, enabled.body);
    assert.equal(enabled.json().scheduling, "automatic");
    const b = w.task();
    const unsigned = await w.ctx.app.inject({
      method: "POST",
      url: `/api/orchestration/runs/${w.run.id}/actions`,
      payload: { action: "cancel", taskId: b.id, reason: "x" },
    });
    assert.equal(unsigned.statusCode, 401);
    const cancelled = await action({
      action: "cancel",
      taskId: b.id,
      reason: "Owner decision",
    });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(w.read(b.id).status, "cancelled");
    const other = await world();
    try {
      assert.throws(() =>
        w.call("task_cancel", { taskId: other.task().id, reason: "foreign" }),
      );
    } finally {
      await other.close();
    }
  } finally {
    await w.close();
  }
});

test("automatic GPT, Kimi and DeepSeek workers retain independent review and quiet report cards", async () => {
  for (const agent of ["codex", "kimi", "deepseek"]) {
    const w = await world(agent);
    try {
      const a = w.task();
      const started = w.start(a.id);
      w.report(a.id, "ready", "worker", {
        evidence: "Full evidence ".repeat(1000),
      });
      assert.equal(w.ctx.store.session(started.actor_session)!.agent, agent);
      assert.notEqual(
        w.assignment(a.id, "reviewer").actor_session,
        started.actor_session,
      );
      assert.equal(
        w.ctx.store.one(
          "SELECT count(*) n FROM jobs WHERE session_id=?",
          w.main.id,
        ).n,
        0,
      );
      const card = w.ctx.store.one(
        "SELECT data FROM items WHERE session_id=? AND id LIKE 'orchestration-event:%'",
        w.main.id,
      );
      assert.equal(JSON.parse(card.data).origin.orchestration.agent, agent);
      assert.match(
        JSON.parse(card.data).origin.orchestration.evidence,
        /Full evidence/,
      );
      w.start(a.id, "reviewer");
      w.report(a.id, "approved", "reviewer");
      const notification = w.ctx.store.one(
        "SELECT text FROM jobs WHERE session_id=?",
        w.main.id,
      );
      assert.ok(notification.text.length < 2000);
      assert.ok(!notification.text.includes("Full evidence"));
    } finally {
      await w.close();
    }
  }
});

test("task-scoped unread context follows allocation to an idle worker instead of staying behind its preferred worker", async () => {
  const w = await world();
  try {
    w.call("worker_ensure", { name: "alpha", capabilities: ["api"] });
    const beta = w.call("worker_ensure", {
      name: "beta",
      capabilities: ["api"],
    });
    w.task({
      workerName: "alpha",
      requiredCapabilities: ["api"],
      resources: ["first"],
    });
    const pending = w.task({
      workerName: "alpha",
      requiredCapabilities: ["api"],
      resources: ["second"],
      dispatch: false,
    });
    const message = w.call("message_send", {
      to: "alpha",
      taskId: pending.id,
      body: "Use the revised acceptance example",
    });
    w.call("dispatch", { taskId: pending.id });
    assert.equal(w.read(pending.id).worker_session, beta.session_id);
    assert.equal(
      w.ctx.store.one(
        "SELECT recipient_session FROM orchestration_messages WHERE id=?",
        message.id,
      ).recipient_session,
      beta.session_id,
    );
    w.start(pending.id);
    assert.equal(w.call("inbox", {}, beta.session_id)[0].id, message.id);
    assert.throws(() => w.report(pending.id, "ready"), /inbox|补充信息/);
  } finally {
    await w.close();
  }
});

test("retrying a failed reviewer creates a new review execution without repeating worker effects", async () => {
  const w = await world();
  try {
    const a = w.task();
    w.start(a.id);
    w.report(a.id, "ready");
    const before = w.start(a.id, "reviewer");
    w.ctx.store.run("UPDATE jobs SET status='error' WHERE id=?", before.job_id);
    w.service.tick();
    assert.equal(w.read(a.id).status, "failed");
    w.call("dispatch", { taskId: a.id });
    const after = w.assignment(a.id, "reviewer");
    assert.notEqual(after.job_id, before.job_id);
    assert.notEqual(after.id, before.id);
    assert.equal(w.read(a.id).attempt, 1);
    assert.equal(
      w.read(a.id).assignments!.filter((x: any) => x.role === "worker").length,
      1,
    );
    w.start(a.id, "reviewer");
    w.report(a.id, "approved", "reviewer");
    assert.equal(w.read(a.id).status, "approved");
  } finally {
    await w.close();
  }
});

test("explicit quiescent upgrade preserves blocked legacy work and resumes its original unnamed worker", async () => {
  const w = await world("deepseek", "manual");
  try {
    const a = w.task();
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE session_id=?",
      a.worker_session,
    );
    w.ctx.store.run(
      "UPDATE orchestration_tasks SET status='blocked' WHERE id=?",
      a.id,
    );
    w.call("scheduler_enable");
    assert.equal(w.read(a.id).status, "blocked");
    w.call("dispatch", { taskId: a.id });
    assert.equal(w.assignment(a.id).actor_session, a.worker_session);
    assert.equal(w.read(a.id).attempt, 2);
    w.start(a.id);
    w.report(a.id, "ready");
    w.start(a.id, "reviewer");
    w.report(a.id, "approved", "reviewer");
    assert.equal(w.call("complete").status, "idle");
  } finally {
    await w.close();
  }
});

test("ready work retains its reservation for the worker turn and background work before review", async () => {
  const w = await world();
  try {
    const a = w.task();
    const current = w.start(a.id);
    w.call(
      "report",
      {
        taskId: a.id,
        assignmentId: current.id,
        status: "ready",
        summary: "ready",
      },
      current.actor_session,
    );
    assert.equal(
      w.read(a.id).assignments!.filter((x: any) => x.role === "reviewer")
        .length,
      0,
    );
    w.ctx.store.run(
      "UPDATE jobs SET status='completed' WHERE id=?",
      current.job_id,
    );
    w.ctx.store.run(
      "INSERT INTO live_sessions(session_id,node_id,data,updated,stop) VALUES(?,?,?,?,0)",
      current.actor_session,
      w.node.id,
      JSON.stringify({
        busy: false,
        pending: [{ id: "background", kind: "task" }],
      }),
      Date.now(),
    );
    w.service.tick();
    assert.equal(
      w.read(a.id).assignments!.filter((x: any) => x.role === "reviewer")
        .length,
      0,
    );
    assert.equal(w.read(a.id).wait_reason, "worker_end");
    w.ctx.store.run(
      "UPDATE live_sessions SET data=? WHERE session_id=?",
      JSON.stringify({ busy: false, pending: [] }),
      current.actor_session,
    );
    w.service.tick();
    assert.ok(w.assignment(a.id, "reviewer"));
  } finally {
    await w.close();
  }
});

test("pool pins separate reviewers and binds shared inputs before assigning a model", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "source.txt"), "original");
    const make = (file: string, path?: string) => {
      writeFileSync(join(w.dir, file), "ok");
      const task = w.task({
        reviewPaths: [file],
        resources: ["path:" + file],
        reviewInputs: [{ name: "daily", path }],
      });
      w.start(task.id);
      w.report(task.id, "ready");
      return task.id;
    };
    const one = make("one.txt", "source.txt"),
      two = make("two.txt");
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    const x = w.start(one, "reviewer"),
      y = w.start(two, "reviewer");
    assert.notEqual(x.actor_session, y.actor_session);
    const args = {
      taskId: two,
      assignmentId: y.id,
      plan: "Check frozen files",
    };
    assert.throws(() => w.call("review_plan", args, x.actor_session));
    w.call("review_plan", args, y.actor_session);
    assert.match(
      s.one(
        "SELECT sha256 FROM orchestration_review_inputs WHERE run_id=?",
        w.run.id,
      ).sha256,
      /^[a-f0-9]{64}$/,
    );
    writeFileSync(join(w.dir, "source.txt"), "changed");
    const three = make("three.txt");
    await w.service.pumpReviews();
    assert.equal(w.read(three).status, "failed");
    assert.equal(w.assignment(three, "reviewer"), undefined);
    assert.match(w.read(three).reviews.at(-1).reason, /input_missing/);
  } finally {
    await w.close();
  }
});

test("mixed verdict sends proven defects to repair and tells main about input gaps", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "v.txt"), "wrong");
    const t = w.task({
      reviewPaths: ["v.txt"],
      reviewCriteria: ["answer", "source"],
    });
    w.start(t.id);
    w.report(t.id, "ready");
    await w.service.pumpReviews();
    const a = w.start(t.id, "reviewer");
    const rpc = (tool: string, v: any) =>
      w.call(tool, { taskId: t.id, assignmentId: a.id, ...v }, a.actor_session);
    const { snapshotId } = rpc("review_plan", { plan: "Compare against spec" });
    const e = await rpc("review_read", { criterion: 1, path: "v.txt" });
    w.report(t.id, "blocked", "reviewer", {
      snapshotId,
      results: [
        {
          criterion: 1,
          status: "fail",
          issue: "product_defect",
          note: "answer wrong",
          evidenceIds: [e.evidenceId],
        },
        {
          criterion: 2,
          status: "unverified",
          issue: "input_missing",
          note: "need original",
          evidenceIds: [],
        },
      ],
    });
    await w.service.pumpReviews();
    const after = w.read(t.id);
    assert.equal(after.repair_count, 1);
    assert.equal(after.reviews.at(-1).results[1].issue, "input_missing");
    assert.match(
      JSON.stringify(w.ctx.store.snapshot(w.main.id).items),
      /need original/,
    );
  } finally {
    await w.close();
  }
});

test("only verifier list aliases can repair min TypeError without changing the check", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "v.txt"), "1");
    const t = w.task({ reviewPaths: ["v.txt"] });
    w.start(t.id);
    w.report(t.id, "ready");
    await w.service.pumpReviews();
    let a = w.start(t.id, "reviewer");
    const rpc = (tool: string, args: any) =>
      w.call(
        tool,
        { taskId: t.id, assignmentId: a.id, ...args },
        a.actor_session,
      );
    const { snapshotId } = rpc("review_plan", { plan: "Verify row counts" });
    const script =
      "class Counts(list):\n    min=min\n    max=max\nassert Counts([241]).min()==241";
    const check = { criterion: 1, language: "python", kind: "test", script };
    const { checks } = rpc("review_submit", {
      checks: [check, { ...check, script: "assert product.min()==241" }],
    });
    for (const c of checks)
      s.run(
        "UPDATE orchestration_checks SET status='failed',output=? WHERE id=?",
        'File "<check>", line 4\nTypeError: min expected at least 1 argument, got 0',
        c.id,
      );
    s.run("UPDATE jobs SET status='completed' WHERE id=?", a.job_id);
    w.service.tick();
    await w.service.pumpReviews();
    a = w.start(t.id, "reviewer");
    const repair = (i: number, script: string) =>
      rpc("review_submit", {
        snapshotId,
        repairReason: "Bind builtins to the fixture",
        checks: [{ ...check, script, replacesCheckId: checks[i].id }],
      });
    const fixed = script
      .replace("min=min", "def min(self): return min(self)")
      .replace("max=max", "def max(self): return max(self)");
    assert.throws(() => repair(1, fixed));
    assert.throws(() => repair(0, fixed.replace("==241", "==200")));
    repair(0, fixed);
  } finally {
    await w.close();
  }
});
test("single reviewer setting serializes plans and unavailable runtime stops before dispatch", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    w.service.setReviewPolicy(w.run.id, "L2", "L1", false, 1);
    const ids = ["a.txt", "b.txt", "c.txt"].map((file) => {
      writeFileSync(join(w.dir, file), "1");
      const t = w.task({
        reviewPaths: [file],
        resources: ["path:" + file],
        reviewInputs:
          file === "c.txt"
            ? [{ name: "source", path: "absent.csv" }]
            : undefined,
      });
      w.start(t.id);
      w.report(t.id, "ready");
      return t.id;
    });
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    assert.equal(ids.filter((i) => w.assignment(i, "reviewer")).length, 1);
    assert.equal(w.read(ids[2]).reviews.at(-1).reason, "input_missing");
  } finally {
    await w.close();
  }
});

test("main corrects an unsealed shared path once, sealed versions cannot be retargeted", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const ids = ["one.txt", "two.txt"].map((file, i) => {
      writeFileSync(join(w.dir, file), "ok");
      const t = w.task({
        reviewPaths: [file],
        resources: ["path:" + file],
        reviewInputs: [
          i ? { name: "csv" } : { name: "csv", path: "missing.csv" },
        ],
      });
      w.start(t.id);
      w.report(t.id, "ready");
      return t.id;
    });
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    assert.ok(ids.every((id) => w.read(id).status === "failed"));
    writeFileSync(join(w.dir, "correct.csv"), "ok");
    const fix = {
      inputCorrection: { name: "csv", path: "correct.csv" },
      reason: "Correct a typo in the declared source",
    };
    assert.throws(() =>
      w.call(
        "dispatch",
        { taskId: ids[0], ...fix },
        w.assignment(ids[0]).actor_session,
      ),
    );
    w.call("dispatch", { taskId: ids[0], ...fix });
    await w.service.pumpReviews();
    assert.throws(() => w.call("dispatch", { taskId: ids[1], ...fix }));
    w.call("dispatch", { taskId: ids[1] });
    await w.service.pumpReviews();
    assert.equal(w.read(ids[1]).reviews.at(-1).status, "planning");
    s.run(
      "UPDATE orchestration_reviews SET updated=updated-31000 WHERE task_id=?",
      ids[1],
    );
    w.service.tick();
    for (const id of ids) {
      assert.equal(w.read(id).attempt, 1);
      assert.ok(w.assignment(id, "reviewer"));
    }
  } finally {
    await w.close();
  }
});
test("review pool backs off on a real turn-end rate limit and retains active assignments", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const ids = ["one.txt", "two.txt", "three.txt"].map((file) => {
      writeFileSync(join(w.dir, file), "ok");
      const t = w.task({ reviewPaths: [file], resources: ["path:" + file] });
      w.start(t.id);
      w.report(t.id, "ready");
      return t.id;
    });
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    const jobs = ids.filter((id) => w.assignment(id, "reviewer"));
    assert.equal(jobs.length, 2);
    const a = w.start(jobs[0], "reviewer"),
      b = w.start(jobs[1], "reviewer");
    s.append(a.actor_session, "item", {
      id: a.job_id + ":turn-end",
      kind: "notice",
      text: "429 rate limit",
      status: "error",
      createdAt: Date.now(),
    });
    s.run("UPDATE jobs SET status='error' WHERE id=?", a.job_id);
    w.service.tick();
    assert.ok(w.service.view(w.run.id).review_cooldown > Date.now());
    assert.equal(
      s.one("SELECT status FROM jobs WHERE id=?", b.job_id).status,
      "running",
    );
    const third = ids.find((id) => !jobs.includes(id))!;
    assert.equal(w.assignment(third, "reviewer"), undefined);
    s.run(
      "UPDATE orchestration_runs SET review_cooldown=0 WHERE id=?",
      w.run.id,
    );
    s.run(
      "UPDATE orchestration_reviews SET updated=updated-31000 WHERE task_id=?",
      third,
    );
    w.service.tick();
    assert.ok(w.assignment(third, "reviewer"));
  } finally {
    await w.close();
  }
});

test("a pooled reviewer resumes its own verdict ahead of fresh plans and cannot consume peer evidence", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    const ids = ["a.txt", "b.txt", "c.txt"].map((file) => {
      writeFileSync(join(w.dir, file), "yes");
      const t = w.task({ reviewPaths: [file], resources: ["path:" + file] });
      w.start(t.id);
      w.report(t.id, "ready");
      return t.id;
    });
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    const pool = w.service.view(w.run.id).review_pool;
    const id = ids.find(
      (id) => w.assignment(id, "reviewer")?.actor_session === pool[0],
    )!;
    const a = w.start(id, "reviewer");
    const rpc = (tool: string, args: any) =>
      w.call(
        tool,
        { taskId: id, assignmentId: a.id, ...args },
        a.actor_session,
      );
    const { snapshotId } = rpc("review_plan", {
      plan: "Verify exact contents",
    });
    const { checks } = rpc("review_submit", {
      checks: [
        {
          criterion: 1,
          language: "sql",
          kind: "test",
          script: "SELECT content='yes' FROM files",
        },
      ],
    });
    w.service.setReviewPolicy(w.run.id, "L2", "L1", false, 1);
    s.run("UPDATE jobs SET status='completed' WHERE id=?", a.job_id);
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    assert.equal(w.read(id).reviews.at(-1).status, "verdict");
    w.service.setReviewPolicy(w.run.id, "L2", "L1", false, 2);
    w.service.tick();
    const b = w.start(id, "reviewer");
    assert.notEqual(b.id, a.id);
    assert.equal(b.actor_session, a.actor_session);
    const result = {
      criterion: 1,
      status: "pass",
      issue: "passed",
      note: "content matches",
      evidenceIds: [checks[0].id],
    };
    assert.throws(() =>
      w.report(id, "approved", "reviewer", {
        snapshotId,
        results: [{ ...result, issue: "input_missing" }],
      }),
    );
    w.report(id, "approved", "reviewer", { snapshotId, results: [result] });
    await w.service.pumpReviews();
    assert.equal(w.read(id).status, "approved");
    assert.equal(w.read(id).reports.at(-1).actor_session, pool[0]);
  } finally {
    await w.close();
  }
});

test("a new plan leaves the first reviewer free for its script results", async () => {
  const w = await world("deepseek", "automatic", "L2");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    w.service.setReviewPolicy(w.run.id, "L2", "L1", false, 1);
    const ids = ["a.txt", "b.txt"].map((file) => {
      writeFileSync(join(w.dir, file), "yes");
      const t = w.task({ reviewPaths: [file], resources: ["path:" + file] });
      w.start(t.id);
      w.report(t.id, "ready");
      return t.id;
    });
    await w.service.pumpReviews();
    const id = ids.find((id) => w.assignment(id, "reviewer"))!;
    const a = w.start(id, "reviewer");
    const rpc = (tool: string, args: any) =>
      w.call(
        tool,
        { taskId: id, assignmentId: a.id, ...args },
        a.actor_session,
      );
    rpc("review_plan", { plan: "Verify file" });
    rpc("review_submit", {
      checks: [
        {
          criterion: 1,
          language: "sql",
          kind: "test",
          script: "SELECT content='yes' FROM files",
        },
      ],
    });
    s.run("UPDATE jobs SET status='completed' WHERE id=?", a.job_id);
    w.service.setReviewPolicy(w.run.id, "L2", "L1", false, 2);
    w.service.tick();
    const other = ids.find((i) => i !== id)!;
    const b = w.start(other, "reviewer");
    assert.notEqual(b.actor_session, a.actor_session);
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    const verdict = w.assignment(id, "reviewer");
    assert.notEqual(verdict.id, a.id);
    assert.equal(verdict.actor_session, a.actor_session);
  } finally {
    await w.close();
  }
});

async function adaptiveWorld(
  level: "L1" | "L2" | "L3" | "default" = "default",
) {
  const w = await world("deepseek", "automatic", level, "adaptive", {
    respond:async()=>({via:"context",answer:"Use source.txt. The other name was a mistake."}),
  });
  w.ctx.store.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
  const deliver = async (args: any = {}, extra: any = {}) => {
    const task = w.task(args);
    w.start(task.id);
    w.report(task.id, "ready", "worker", extra);
    await w.service.pumpReviews();
    return w.read(task.id);
  };
  const review = (id: string) => {
    const a = w.start(id, "reviewer");
    return {
      a,
      call: (name: string, args: any = {}) =>
        w.call(
          name,
          { taskId: id, assignmentId: a.id, ...args },
          a.actor_session,
        ),
      end: async () => {
        w.ctx.store.run(
          "UPDATE jobs SET status='completed' WHERE id=?",
          a.job_id,
        );
        w.service.tick();
        await w.service.pumpReviews();
        await w.service.pumpReviews();
      },
    };
  };
  return { ...w, deliver, review };
}

test("adaptive approval: report-only delivery needs no files, plan or manual evidence IDs; policy is pinned", async () => {
  const w = await adaptiveWorld();
  try {
    assert.equal(w.run.review_policy, "adaptive");
    const t = await w.deliver({
      phase: "deliver",
      reviewRequirement: "report",
    });
    assert.equal(t.review_level, "L2");
    assert.equal(t.review_policy, "adaptive");
    w.service.setReviewPolicy(w.run.id, "L2", "L1", false, 1, "classic");
    assert.equal(w.read(t.id).review_policy, "adaptive");
    const { a } = w.review(t.id);
    w.service.call(
      a.actor_session,
      "orchestrator_report",
      {
        taskId: t.id,
        status: "approved",
        summary:
          "Checked the proposed scope against the original user requirements",
      },
      a.job_id,
    );
    w.ctx.store.run("UPDATE jobs SET status='completed' WHERE id=?", a.job_id);
    w.service.tick();
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).status, "approved");
    const other = w.task({ phase: "explore", dispatch: false });
    assert.equal(other.review_policy, "classic");
    assert.equal(other.review_level, "L2");
  } finally {
    await w.close();
  }
});

test("adaptive review: read on demand, reject foreign paths and stale versions, preserve the worker report", async () => {
  const w = await adaptiveWorld("L1");
  try {
    writeFileSync(join(w.dir, "note.txt"), "first version");
    const t = await w.deliver({ reviewRequirement: "read" });
    const { call } = w.review(t.id);
    assert.throws(() =>
      call("report", { status: "approved", summary: "untested" }),
    );
    await assert.rejects(call("review_read", { path: "../other.txt" }));
    assert.throws(() =>
      call("review_plan", {
        level: "L3",
        plan: "Cannot plan blind after reading the report",
      }),
    );
    const listing = await call("review_read", {
      action: "list",
      path: ".",
      query: "note.txt",
    });
    assert.ok(listing.entries.some((x: any) => x.path === "note.txt"));
    const r = await call("review_read", { path: "note.txt" });
    assert.equal(r.text, "first version");
    writeFileSync(join(w.dir, "note.txt"), "second version");
    w.report(t.id, "approved", "reviewer", {
      summary: "read the first version",
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).status, "review_wait");
    assert.equal(w.read(t.id).wait_reason, "snapshot_stale");
    assert.equal(w.read(t.id).attempt, 1);
    assert.throws(() => w.call("dispatch", { taskId: t.id }));
  } finally {
    await w.close();
  }
});

test("adaptive standard: independent run for the core without scripts for incidental criteria", async () => {
  const w = await adaptiveWorld();
  try {
    writeFileSync(join(w.dir, "input.txt"), "yes");
    const t = await w.deliver(
      { reviewRequirement: "run", reviewCriteria: ["runtime", "description"] },
      { files: ["input.txt"] },
    );
    const r = w.review(t.id);
    await r.call("review_read", { path: "input.txt" });
    assert.throws(() =>
      r.call("report", { status: "approved", summary: "only read" }),
    );
    r.call("review_submit", {
      checks: [
        {
          criterion: 1,
          kind: "test",
          language: "sql",
          script: "SELECT content='yes' FROM files",
        },
      ],
    });
    await r.end();
    w.review(t.id);
    w.report(t.id, "approved", "reviewer", {
      summary: "Tested the program and inspected the description",
    });
    await w.service.pumpReviews();
    const final = w.read(t.id);
    assert.equal(final.status, "approved");
    assert.equal(final.attempt, 1);
    assert.ok(final.reviews[0].results[0].evidenceIds.length >= 1);
  } finally {
    await w.close();
  }
});

test("adaptive waiting: review-only retry and no premature release of formal downstream work", async () => {
  const w = await adaptiveWorld("L1");
  try {
    const t = await w.deliver();
    w.review(t.id);
    w.report(t.id, "blocked", "reviewer", {
      summary: "Need additional input",
      results: [
        {
          criterion: 1,
          status: "unverified",
          issue: "input_missing",
          note: "Comparison source missing",
        },
      ],
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).status, "review_wait");
    const next = w.task({ dependsOn: [t.id] });
    assert.equal(w.read(next.id).attempt, 0);
    w.call("dispatch", { taskId: t.id });
    await w.service.pumpReviews();
    w.review(t.id);
    w.report(t.id, "approved", "reviewer");
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).status, "approved");
    assert.equal(
      w.read(t.id).assignments.filter((a: any) => a.role === "worker").length,
      1,
    );
    assert.equal(w.read(next.id).attempt, 1);
  } finally {
    await w.close();
  }
});

test("adaptive deep: independent plan and counterexample remain mandatory even for explore", async () => {
  const w = await adaptiveWorld("L3");
  try {
    writeFileSync(join(w.dir, "x.txt"), "yes");
    const t = await w.deliver({ phase: "explore" }, { files: ["x.txt"] });
    const r = w.review(t.id);
    const checks = [
      {
        criterion: 1,
        kind: "test",
        language: "sql",
        script: "SELECT length(content)>0 FROM files",
      },
    ];
    assert.throws(() => r.call("review_submit", { checks }));
    r.call("review_plan", {
      plan: "Check that missing input would be rejected.",
    });
    assert.throws(() => r.call("review_submit", { checks }));
    assert.throws(() =>
      r.call("report", { status: "approved", summary: "not enough" }),
    );
    r.call("review_submit", {
      checks: [
        ...checks,
        {
          ...checks[0],
          kind: "counterexample",
          script: "SELECT content <> 'no' FROM files",
        },
      ],
    });
    await r.end();
    const verdict = w.review(t.id);
    assert.throws(() =>
      verdict.call("report", {
        status: "approved",
        summary: "missing deep review results",
      }),
    );
    w.report(t.id, "approved", "reviewer", {
      summary: "Verified both checks",
      results: [
        {
          criterion: 1,
          status: "pass",
          note: "Input is nonempty and not the excluded value",
        },
      ],
    });
    await w.service.pumpReviews();
    const final = w.read(t.id);
    assert.equal(final.status, "approved");
    assert.equal(final.reviews[0].results[0].evidenceIds.length, 2);
  } finally {
    await w.close();
  }
});

test("adaptive review: three batches can repair verifier lookups but cannot change an assertion", async () => {
  const w = await adaptiveWorld();
  try {
    writeFileSync(join(w.dir, "values.txt"), "1");
    const t = await w.deliver({
      reviewPaths: ["values.txt"],
      reviewRequirement: "run",
    });
    const check = {
      criterion: 1,
      language: "python",
      kind: "test",
      script: "n = data['value']\nassert n == 1",
    };
    let reviewer = w.review(t.id);
    let submitted = reviewer.call("review_submit", { checks: [check] });
    for (let step = 1; step <= 4; step++) {
      const prior = submitted.checks.at(-1).id;
      w.ctx.store.run(
        "UPDATE orchestration_checks SET status='failed',output=? WHERE id=?",
        'File "<check>", line 1\nKeyError: missing field',
        prior,
      );
      await reviewer.end();
      reviewer = w.review(t.id);
      const repair = (value: number) =>
        reviewer.call("review_submit", {
          repairReason: "Correct the field name in the verifier",
          checks: [
            {
              ...check,
              replacesCheckId: prior,
              script: "n = data['value" + step + "']\nassert n == " + value,
            },
          ],
        });
      assert.throws(() => repair(2));
      if (step === 4) assert.throws(() => repair(1));
      else submitted = repair(1);
    }
    assert.equal(w.read(t.id).repair_count, 0);
    assert.equal(w.read(t.id).reviews.at(-1).checks.length, 4);
  } finally {
    await w.close();
  }
});

test("adaptive shared preflight: one repair releases only matching reviews without replaying workers", async () => {
  const w = await adaptiveWorld("L1");
  try {
    const make = (key: string, output: string) =>
      w.deliver({
        resources: ["path:" + output],
        reviewInputs: [{ name: key, path: key + ".txt" }],
      });
    const a = await make("same", "one"),
      b = await make("same", "two"),
      c = await make("other", "three");
    for (const row of [a, b, c]) assert.equal(row.status, "review_wait");
    writeFileSync(join(w.dir, "same.txt"), "usable");
    w.call("dispatch", { taskId: a.id });
    for (let n = 0; n < 4; n++) await w.service.pumpReviews();
    for (const row of [a, b]) {
      assert.notEqual(w.read(row.id).status, "review_wait");
      assert.equal(w.read(row.id).attempt, 1);
    }
    assert.equal(w.read(c.id).status, "review_wait");
  } finally {
    await w.close();
  }
});

test("adaptive repair carries forward only matching reads and cannot approve with stale or inherited evidence alone", async () => {
  const w = await adaptiveWorld("L2");
  try {
    const paths = ["stable.txt", "change.txt"];
    paths.forEach((x) => writeFileSync(join(w.dir, x), "initial"));
    const t = await w.deliver(
      { reviewCriteria: ["stable", "repair"] },
      { files: paths },
    );
    const r = w.review(t.id);
    const first = await r.call("review_read", { path: paths[0], criterion: 1 });
    await r.call("review_read", { path: paths[1], criterion: 2 });
    w.report(t.id, "rejected", "reviewer", {
      results: [
        { criterion: 1, status: "pass", note: "matches" },
        { criterion: 2, status: "fail", note: "wrong value" },
      ],
    });
    await w.service.pumpReviews();
    w.start(t.id);
    writeFileSync(join(w.dir, paths[1]), "fixed");
    w.report(t.id, "ready", "worker", { files: paths });
    await w.service.pumpReviews();
    const second = w.review(t.id);
    const kept = w.read(t.id).reviews.at(-1).checks;
    assert.deepEqual(
      kept.map((c: any) => c.source_check),
      [first.evidenceId],
    );
    assert.throws(() =>
      second.call("report", { status: "approved", summary: "not verified" }),
    );
    await second.call("review_read", { path: paths[0], criterion: 1 });
    assert.throws(() =>
      second.call("report", {
        status: "approved",
        summary: "rechecked unrelated file only",
      }),
    );
    const fresh = await second.call("review_read", {
      path: paths[1],
      criterion: 2,
    });
    assert.equal(fresh.text, "fixed");
    w.report(t.id, "approved", "reviewer");
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).status, "approved");
  } finally {
    await w.close();
  }
});

test("adaptive review: the worker's real job identity binds a short report, not a sibling job", async () => {
  const w = await adaptiveWorld("L1");
  try {
    const t = w.call("task_create", {
      prompt: "Summarize the proposal",
      acceptance: "State assumptions",
    });
    assert.equal(t.title, "Summarize the proposal");
    const a = w.start(t.id);
    const report = { taskId: t.id, status: "ready", summary: "final analysis" };
    assert.throws(() =>
      w.service.call(a.actor_session, "orchestrator_report", report, "other"),
    );
    assert.throws(() =>
      w.service.call(
        a.actor_session,
        "orchestrator_report",
        { ...report, assignmentId: a.id },
        "other",
      ),
    );
    w.service.call(a.actor_session, "orchestrator_report", report, a.job_id);
    assert.equal(w.read(t.id).reports[0].assignment_id, a.id);
  } finally {
    await w.close();
  }
});

test("adaptive analysis: reject a contradictory report without manufacturing files", async () => {
  const w = await adaptiveWorld();
  try {
    const t = await w.deliver(
      {
        reviewRequirement: "report",
        acceptance: "State the sum of two and three",
      },
      { summary: "The sum is four." },
    );
    w.review(t.id);
    w.report(t.id, "rejected", "reviewer", {
      summary: "The report states four. Adding two and three gives five.",
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).repair_count, 1);
    assert.equal(w.read(t.id).reviews.at(-1).checks[0].kind, "report");
  } finally {
    await w.close();
  }
});
test("adaptive review rejects metadata as read evidence and cannot waive negative assertions", async () => {
  const w = await adaptiveWorld();
  try {
    writeFileSync(join(w.dir, "input.txt"), "no");
    const t = await w.deliver(
      { reviewRequirement: "read" },
      { files: ["input.txt"] },
    );
    const r = w.review(t.id);
    await r.call("review_read", { path: "input.txt", action: "inspect" });
    assert.throws(() =>
      r.call("report", { status: "approved", summary: "only metadata" }),
    );
    const check = {
      criterion: 1,
      kind: "test",
      language: "sql",
      script: "SELECT content='yes' FROM files",
    };
    const batch = r.call("review_submit", { checks: [check] });
    await r.end();
    const v = w.review(t.id);
    assert.throws(() =>
      v.call("report", { status: "approved", summary: "unjustified" }),
    );
    assert.throws(() =>
      v.call("review_submit", {
        repairReason: "change the expected value",
        checks: [
          {
            ...check,
            script: "SELECT content='no' FROM files",
            replacesCheckId: batch.checks.at(-1).id,
          },
        ],
      }),
    );
    w.report(t.id, "blocked", "reviewer", {
      summary: "Need clarification on the expected value",
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).status, "review_wait");
    w.call("dispatch", { taskId: t.id });
    await w.service.pumpReviews();
    const again = w.review(t.id);
    await again.call("review_read", { path: "input.txt" });
    assert.throws(() =>
      again.call("report", {
        status: "approved",
        summary: "ignoring the previous failed assertion",
      }),
    );
    w.report(t.id, "rejected", "reviewer", {
      summary: "The input still contains no instead of yes",
    });
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).repair_count, 1);
    const failed = w
      .read(t.id)
      .reviews.at(-1)
      .checks.find((c: any) => c.status === "failed");
    assert.equal(failed.source_check, batch.checks.at(-1).id);
  } finally {
    await w.close();
  }
});

test("adaptive collaboration: incomplete delivery enters review and can be clarified without another worker attempt", async () => {
  const w = await adaptiveWorld();
  try {
    writeFileSync(join(w.dir, "source.txt"), "present");
    const a = await w.deliver(
      { reviewPaths: ["missing.txt"] },
      { files: ["source.txt"] },
    );
    const r = w.review(a.id);
    const view = w.read(a.id) as any;
    assert.equal(view.review_gaps[0].path, "missing.txt");
    await r.call("review_read", { path: "source.txt" });
    assert.throws(() =>
      r.call("report", { status: "approved", summary: "ignore missing file" }),
    );
    const request = {
      taskId: a.id,
      assignmentId: r.a.id,
      question: "Where is the missing delivery file?",
    };
    assert.throws(() =>
      w.service.call(
        w.main.id,
        "orchestrator_review_clarify",
        request,
        r.a.job_id,
      ),
    );
    assert.throws(() =>
      w.service.call(r.a.actor_session, "orchestrator_review_clarify", request),
    );
    const reply = await w.service.call(
      r.a.actor_session,
      "orchestrator_review_clarify",
      request,
      r.a.job_id,
    );
    assert.equal(reply.answer, "Use source.txt. The other name was a mistake.");
    assert.equal(
      (w.read(a.id) as any).review_clarifications[0].answer,
      reply.answer,
    );
    await r.call("review_read", {
      path: "source.txt",
      resolves: "missing.txt",
    });
    w.report(a.id, "approved", "reviewer");
    await w.service.pumpReviews();
    assert.equal(w.read(a.id).status, "approved");
    assert.equal(w.read(a.id).attempt, 1);
  } finally {
    await w.close();
  }
});

test("adaptive collaboration: publish only an evidenced independent result, never release whole order",async()=>{
 const w=await adaptiveWorld();
 try{
  writeFileSync(join(w.dir,"usable.txt"),"valid");
  writeFileSync(join(w.dir,"other.txt"),"pending");
  const a=await w.deliver({reviewCriteria:["Verified subset","Pending dataset"]},{files:["usable.txt","other.txt"]});
  const r=w.review(a.id);
  await r.call("review_read",{path:"usable.txt",criterion:1});
  const results=(path:string)=>[{criterion:1,status:"pass",outputs:[path],note:"Checked primary text"},{criterion:2,status:"unverified",issue:"input_missing",note:"Missing comparison data"}];
  assert.throws(()=>r.call("report",{status:"blocked",summary:"pending",results:results("other.txt")}));
  w.report(a.id,"blocked","reviewer",{summary:"Need comparison data",results:results("usable.txt")});
  await w.service.pumpReviews();
  assert.deepEqual((w.read(a.id) as any).review_outputs,["usable.txt"]);
  const all=w.task({dependsOn:[a.id]});
  const sub=w.task({outputDependencies:{[a.id]:["usable.txt"]}});
  await w.service.pumpReviews();w.service.tick();
  assert.equal(w.read(all.id).attempt,0);
  assert.equal(w.read(sub.id).attempt,1);
 } finally {await w.close()}
});
test("adaptive collaboration: keep a compact main status and allow scoped details",async()=>{
 const w=await adaptiveWorld();
 try{
  const t=await w.deliver({prompt:"specific business scope ".repeat(99)});
  const r=w.review(t.id);
  const status=w.call("status");
  assert.ok(!status.tasks[0].reviews?.[0]?.checks);
  assert.equal(w.call("status",{taskId:t.id}).tasks.length,1);
  assert.throws(()=>r.call("status",{taskId:t.id}));
 } finally {await w.close()}
});

test("adaptive collaboration: repeated defects prompt advice, verification corrections retain their own budget",async()=>{
 const {repairDisposition,canCorrect}=await import("../packages/daisy/src/orchestration/review-progress.ts");
 const task={repair_signature:null,repair_streak:0,repair_window:0};
 for(const [index,key] of ["clock","coverage","denominator","denominator","denominator"].entries()){
   const result=repairDisposition(task,[{criterion:1,status:"fail",defectKey:key,note:"finding"}]);
   Object.assign(task,result);
   assert.equal(result.advisory,index===4);
 }
 const checks=["IndexError","NameError","KeyError","ValueError"].map((err,n)=>({assignment_id:String(n),replacesCheckId:n?"other":null,started:Date.now(),criterion:1,kind:"test",language:"python",status:"failed",output:err+": invalid"}));
 assert.ok(canCorrect(checks));
 assert.ok(!canCorrect(checks,Date.now()+31*60_000));
 const {adaptiveFault}=await import("../packages/daisy/src/orchestration/adaptive-review.ts");
 assert.equal(adaptiveFault({...checks[0],id:"1",output:'File "<check>", line 208, in <module>\nValueError: invalid literal for int() with base 10: \'ALL\''}),true);
 assert.equal(adaptiveFault({...checks[0],id:"1",output:'File "<check>", line 208, in <module>\nAssertionError: mismatched'}),false);
});

test("ordinary review defaults to one direct decision, optional files are hints and hard dependencies wait for approval", async () => {
  const w = await world("deepseek", "automatic", "default", "default");
  try {
    const s = w.ctx.store;
    assert.equal(w.run.review_policy, "standard");
    const t = w.task({
      prompt: "Compute the prior close",
      acceptance: "No look-ahead",
      reviewBrief: "Only daily data",
      reviewCriteria: ["Count exactly three dates", "Drop future rows"],
      optionalChecks: "Optional plot",
      resources: ["path:x"],
    });
    w.start(t.id);
    const next = w.task({ dependsOn: [t.id], resources: ["path:y"] });
    const prep = w.task({ referenceTasks: [t.id], resources: ["path:z"] });
    assert.ok(w.assignment(prep.id));
    assert.equal(w.assignment(next.id), undefined);
    const job = (a: any) =>
      s.one("SELECT text FROM jobs WHERE id=?", a.job_id).text;
    assert.match(job(w.assignment(t.id)), /Count exactly three dates/);
    w.report(t.id, "ready", "worker", {
      summary: "Three dates",
      files: ["missing.txt"],
    });
    await w.service.pumpReviews();
    const a = w.start(t.id, "reviewer");
    for (const fragment of [
      "No look-ahead",
      "Compute the prior close",
      "Only daily data",
      "Drop future rows",
      "Three dates",
      "missing.txt",
    ])
      assert.ok(job(a).includes(fragment), fragment);
    assert.doesNotMatch(job(a), /Optional plot/);
    assert.equal(w.assignment(next.id), undefined);
    assert.throws(() =>
      w.call(
        "report",
        {
          taskId: t.id,
          assignmentId: a.id,
          status: "approved",
          summary: "wrong",
        },
        w.assignment(prep.id).actor_session,
      ),
    );
    w.report(t.id, "approved", "reviewer", {
      summary: "Verified the relevant timestamps",
    });
    assert.equal(w.read(t.id).status, "approved");
    assert.equal(w.read(t.id).reviews[0].checks.length, 0);
    assert.equal(w.read(t.id).reviews[0].digest, null);
    assert.ok(w.assignment(next.id));
  } finally {
    await w.close();
  }
});
test("ordinary review can ask for help, resume only review, then reject without evidence IDs", async () => {
  const w = await world("deepseek", "automatic", "default", "default");
  try {
    const t = w.task({ reviewCriteria: ["A", "B"] });
    w.start(t.id);
    w.report(t.id, "ready");
    await w.service.pumpReviews();
    w.start(t.id, "reviewer");
    w.report(t.id, "blocked", "reviewer", {
      summary: "Clarify the cutoff time",
    });
    assert.equal(w.read(t.id).status, "review_wait");
    w.call("dispatch", { taskId: t.id, reason: "Use 14:40 local time" });
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    assert.equal(w.read(t.id).attempt, 1);
    const retry = w.start(t.id, "reviewer");
    assert.match(
      w.ctx.store.one("SELECT text FROM jobs WHERE id=?", retry.job_id).text,
      /Use 14:40 local time/,
    );
    w.report(t.id, "rejected", "reviewer", {
      summary: "B expected three rows, found two",
    });
    const worker = w.start(t.id);
    assert.equal(w.read(t.id).attempt, 2);
    assert.match(
      w.ctx.store.one("SELECT text FROM jobs WHERE id=?", worker.job_id).text,
      /B expected three rows/,
    );
  } finally {
    await w.close();
  }
});
test("ordinary review may inspect a file and run an isolated SQL check without plan or per-item receipts", async () => {
  const w = await world("deepseek", "automatic", "default", "default");
  try {
    const s = w.ctx.store;
    s.run("UPDATE nodes SET kind='local' WHERE id=?", w.node.id);
    writeFileSync(join(w.dir, "v.txt"), "yes");
    const t = w.task({ reviewCriteria: ["A", "B"] });
    w.start(t.id);
    w.report(t.id, "ready", "worker", { files: ["v.txt", "missing.csv"] });
    await w.service.pumpReviews();
    const a = w.start(t.id, "reviewer");
    const rpc = (name: string, args: any) =>
      w.call(
        name,
        { taskId: t.id, assignmentId: a.id, ...args },
        a.actor_session,
      );
    await assert.rejects(async () =>
      rpc("review_read", { path: "../outside" }),
    );
    const file = await rpc("review_read", { path: "v.txt" });
    assert.equal(file.text, "yes");
    rpc("review_submit", {
      checks: [
        {
          language: "sql",
          kind: "test",
          criterion: 1,
          script: "SELECT content='yes' FROM files",
        },
      ],
    });
    s.run("UPDATE jobs SET status='completed' WHERE id=?", a.job_id);
    w.service.tick();
    await w.service.pumpReviews();
    await w.service.pumpReviews();
    const b = w.start(t.id, "reviewer");
    assert.equal(b.actor_session, a.actor_session);
    assert.equal(w.read(t.id).reviews[0].checks.at(-1).status, "passed");
    w.report(t.id, "approved", "reviewer");
    assert.equal(w.read(t.id).status, "approved");
  } finally {
    await w.close();
  }
});
test("ordinary policy pins old work, honors strict escalation and never weakens a strict project", async () => {
  const w = await world("deepseek", "automatic", "default", "default");
  try {
    const a = w.task({ dispatch: false });
    const b = w.task({ dispatch: false, reviewLevel: "L3" });
    assert.equal(
      w.read(w.task({ dispatch: false, reviewRequirement: "run" }).id)
        .review_policy,
      "adaptive",
    );
    assert.equal(w.read(b.id).review_level, "L3");
    assert.equal(w.read(b.id).review_policy, "adaptive");
    w.service.setReviewPolicy(w.run.id, "L3", "L3", false, 2, "adaptive");
    assert.equal(w.read(a.id).review_policy, "standard");
    assert.throws(() => w.task({ reviewLevel: "L2" }));
    assert.equal(w.task({ dispatch: false }).review_level, "L3");
    w.service.setReviewPolicy(w.run.id, "L2", "L1", false, 2, "standard");
    assert.equal(w.service.view(w.run.id).review_policy, "standard");
  } finally {
    await w.close();
  }
});

test("ordinary review allows a scoped worker clarification and a job-bound verdict without extra paperwork", async () => {
  const w = await world("deepseek", "automatic", "default", "default", {
    respond: async () => ({ via: "context", answer: "Check rows.csv" }),
  });
  try {
    const task = w.task({
      acceptance: "Rows are unique",
      reviewCriteria: ["Rows are unique", "No missing dates"],
    });
    w.start(task.id);
    w.report(task.id, "ready");
    await w.service.pumpReviews();
    const a = w.start(task.id, "reviewer"),
      s = w.ctx.store;
    const prompt = s.one("SELECT text FROM jobs WHERE id=?", a.job_id).text;
    assert.match(prompt, /No missing dates/);
    assert.equal(prompt.split("Rows are unique").length, 2);
    const q = await w.service.call(
      a.actor_session,
      "orchestrator_review_clarify",
      { taskId: task.id, question: "Which file has the rows?" },
      a.job_id,
    );
    assert.equal(q.answer, "Check rows.csv");
    assert.equal(w.read(task.id).status, "reviewing");
    assert.throws(() =>
      w.service.call(
        a.actor_session,
        "orchestrator_review_reply",
        { taskId: task.id, answer: "fake" },
        a.job_id,
      ),
    );
    const verdict = {
      taskId: task.id,
      status: "approved",
      summary: "Verified the delivered rows",
    };
    w.service.call(a.actor_session, "orchestrator_report", verdict, a.job_id);
    assert.equal(w.read(task.id).status, "approved");
    assert.equal(w.read(task.id).attempt, 1);
  } finally {
    await w.close();
  }
});

test("ordinary review instructs the main on required outcomes and uses the assigned policy on resumed sessions", async () => {
  const w = await world("deepseek", "automatic", "default", "default");
  try {
    const store = w.ctx.store;
    const { jobPayload } = jobPayloadHelpers({
      store,
      ...profileHelpers({ store } as any),
      scheduler: { claimReports: (job: any) => job },
      sidecars: { carry: (job: any) => job },
      access: { ownerStartedTurn: () => true, issuer: { get: () => null } },
      promptLayers: { guideFor: () => null },
    } as any);
    const task = w.task({ prompt: "List dates", acceptance: "All 3 dates" });
    const a = w.start(task.id);
    const job = store.one("SELECT * FROM jobs WHERE id=?", a.job_id);
    const main = () =>
      jobPayload({
        ...job,
        session_id: w.main.id,
        id: "fixture-main",
        text: "List dates",
      });
    const text = preparePrompt(main(), w.dir).prompt;
    for (const field of [
      "acceptance",
      "reviewCriteria",
      "reviewBrief",
      "optionalChecks",
      "referenceTasks",
      "dependsOn",
    ])
      assert.ok(text.includes(field), field);
    assert.equal(w.call("status", { self: true }).review_policy, "standard");
    w.service.setReviewPolicy(w.run.id, "L3", "L3", false, 2, "adaptive");
    assert.ok(!main().session.orchestration?.standardReview);
    assert.equal(jobPayload(job).session.orchestration?.standardReview, true);
    w.report(task.id, "ready");
    await w.service.pumpReviews();
    const reviewer = w.start(task.id, "reviewer");
    const payload = jobPayload(
      store.one("SELECT * FROM jobs WHERE id=?", reviewer.job_id),
    );
    assert.equal(payload.session.orchestration?.standardReview, true);
    assert.equal(payload.session.orchestration?.independentReview, true);
  } finally {
    await w.close();
  }
});

async function sideWorld(
  respond: (input: any, signal: AbortSignal) => Promise<any>,
) {
  const w = await world("deepseek", "automatic", "default", "default", {
    respond,
  });
  const first = w.task({
    workerName: "alpha",
    routingMode: "new",
    resources: ["path:alpha/one"],
  });
  const worker = w.start(first.id);
  w.report(first.id, "ready", "worker", { summary: "DELIVERY_ONLY_A" });
  await w.service.pumpReviews();
  const reviewer = w.start(first.id, "reviewer");
  const second = w.task({
    workerName: "alpha",
    workerPolicy: "require",
    resources: ["path:alpha/two"],
    prompt: "PRIVATE_NEXT_JOB_B",
  });
  const next = w.start(second.id);
  assert.equal(next.actor_session, worker.actor_session);
  const ask = (question = "Where did you store the result?") =>
    w.service.call(
      reviewer.actor_session,
      "orchestrator_review_clarify",
      { taskId: first.id, question },
      reviewer.job_id,
    );
  return { ...w, first, worker, reviewer, second, next, ask };
}

test("side question answers A during B, coalesces repeats and stays in the same review", async () => {
  const calls: any[] = [];
  const w = await sideWorld(async (input) => {
    calls.push(input);
    return { via: "context", answer: "Use rows.csv" };
  });
  try {
    const {
      ctx: { store },
      first,
      second,
      worker,
      reviewer,
      next,
    } = w;
    const [a, b] = await Promise.all([w.ask(), w.ask()]);
    assert.equal(a.answered, true);
    assert.deepEqual(a, b);
    assert.deepEqual(await w.ask(), a);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].assignmentId, worker.id);
    assert.equal(calls[0].jobId, worker.job_id);
    assert.match(calls[0].prompt, /DELIVERY_ONLY_A/);
    assert.doesNotMatch(calls[0].prompt, /PRIVATE_NEXT_JOB_B/);
    assert.equal(
      store.one("SELECT status FROM jobs WHERE id=?", next.job_id).status,
      "running",
    );
    assert.equal(
      store.one("SELECT status FROM jobs WHERE id=?", reviewer.job_id).status,
      "running",
    );
    assert.equal(
      store.one(
        "SELECT count(*) n FROM jobs WHERE request_id LIKE 'review-question:%'",
      ).n,
      0,
    );
    assert.equal(
      (w.read(first.id) as any).review_clarifications[0].answer,
      "Use rows.csv",
    );
    assert.equal(w.read(second.id).attempt, 1);
    await w.ask("Which column did you use?");
    assert.match(calls[1].prompt, /Use rows.csv/);
    await w.ask("How many rows were there?");
    assert.equal((await w.ask("Any more details?")).answered, true);
    assert.equal(calls.length, 4);
    w.service.call(
      reviewer.actor_session,
      "orchestrator_report",
      {
        taskId: first.id,
        status: "approved",
        summary: "Checked rows independently",
      },
      reviewer.job_id,
    );
    assert.equal(w.read(first.id).status, "approved");
  } finally {
    await w.close();
  }
});

test("side question allows manual retry after a failed call without parking", async () => {
  let calls = 0;
  const w = await sideWorld(async () => {
    if (++calls === 1) throw Error("unavailable");
    return { via: "context", answer: "recovered" };
  });
  try {
    assert.equal((await w.ask()).answered, false);
    assert.equal(calls, 1);
    assert.equal(w.read(w.first.id).status, "reviewing");
    assert.equal(
      (w.read(w.first.id) as any).review_clarifications?.length || 0,
      0,
    );
    assert.equal((await w.ask()).answer, "recovered");
    assert.equal(calls, 2);
    assert.equal(
      w.ctx.store.one(
        "SELECT count(*) n FROM jobs WHERE request_id LIKE 'review-question:%'",
      ).n,
      0,
    );
  } finally {
    await w.close();
  }
});

test("side question rejects mismatched jobs and discards answers after cancellation", async () => {
  let finish: any;
  const w = await sideWorld(
    async () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  try {
    const { reviewer, worker, first } = w;
    assert.throws(() =>
      w.service.call(
        reviewer.actor_session,
        "orchestrator_review_clarify",
        { taskId: first.id, question: "Which file?" },
        worker.job_id,
      ),
    );
    const pending = w.ask();
    await new Promise((resolve) => setImmediate(resolve));
    w.ctx.store.run("UPDATE jobs SET cancel=1 WHERE id=?", reviewer.job_id);
    finish({ via: "context", answer: "stale" });
    await assert.rejects(pending, { code: "orchestration_stale" });
    assert.equal(
      (w.read(first.id) as any).review_clarifications?.length || 0,
      0,
    );
  } finally {
    await w.close();
  }
});
