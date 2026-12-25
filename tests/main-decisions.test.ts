import { test } from "node:test";
import { orchestrationAutoOption } from "../packages/daisy/src/orchestration/permissions.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../packages/daisy/src/store/schema.ts";
import { OrchestrationService } from "../packages/daisy/src/orchestration/service.ts";
import { IndependentReview } from "../packages/daisy/src/orchestration/independent-review.ts";
import {
  dependency,
  prepareDependencies,
} from "../packages/daisy/src/orchestration/dependencies.ts";
import { orchestrationBoard } from "../packages/ui/src/orchestration-board.ts";
import { OrchestrationScheduler } from "../packages/daisy/src/orchestration/scheduler.ts";

// Real migrations, review verdicts, scheduler and main RPC. No Runner process or external services.
function fixture(t: any) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const step of MIGRATIONS) db.exec(step.sql);
  const store: any = {
    one: (sql: string, ...args: any[]) => db.prepare(sql).get(...args),
    all: (sql: string, ...args: any[]) => db.prepare(sql).all(...args),
    run: (sql: string, ...args: any[]) => db.prepare(sql).run(...args),
    session: (id: string) => ({
      id,
      ownerId: "owner",
      nodeId: "node",
      orchestration: { runId: "run", role: id === "main" ? "main" : "worker" },
    }),
    atomic(fn: any) {
      db.exec("SAVEPOINT test");
      try {
        const v = fn();
        db.exec("RELEASE test");
        return v;
      } catch (e) {
        db.exec("ROLLBACK TO test; RELEASE test");
        throw e;
      }
    },
  };
  db.exec(`INSERT INTO orchestration_runs(id,main_session,reviewer_session,reviewer_profile,workspace_id,status,created,updated,scheduling,review_policy,standard_review)
 VALUES ('run','main','judge','rp','space','active',1,1,'automatic','adaptive',1);
 INSERT INTO orchestration_tasks(id,run_id,title,prompt,acceptance,agent,profile_id,worker_session,status,attempt,created,updated,review_policy,standard_review,review_level,resources,depends_on) VALUES
 ('a','run','A','pool','goal','opencode','p','worker','reviewing',1,1,1,'adaptive',1,'L2','["path:pool"]','[]'),
 ('b','run','B','OBV','goal','opencode','p',NULL,'queued',0,1,1,'adaptive',1,'L2','["path:obv"]','["a"]'),
 ('c','run','C','report','goal','opencode','p',NULL,'queued',0,1,1,'adaptive',1,'L2','["path:report"]','["a"]');
 INSERT INTO jobs(id,session_id,node_id,request_id,text,attachments,status,created) VALUES
 ('work','worker','node','q1','A','[]','completed',1),('verify','judge','node','q2','A','[]','running',2);
 INSERT INTO orchestration_assignments(id,task_id,attempt,role,actor_session,job_id,status,report_id,review_id,ready_report_id,created) VALUES
 ('wa','a',1,'worker','worker','work','ended','ready',null,null,1),
 ('ja','a',1,'reviewer','judge','verify','running',null,'r','ready',2);
 INSERT INTO orchestration_reports(id,task_id,attempt,actor_session,status,summary,evidence,files,created,assignment_id) VALUES
 ('ready','a',1,'worker','ready','result','','[]',1,'wa');
 INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,created,updated)
 VALUES('r','a',1,'ready','ready','L2','verdict','[]','[]',1,1);`);
  const notices: any[] = [];
  const reviews = new IndependentReview(
    store,
    (x) => notices.push(x),
    () => {},
  );
  const service = new OrchestrationService({ store } as any);
  service.tick = () => {}; // isolate the transition, control scheduling explicitly
  const row = (id = "a") =>
    store.one("SELECT * FROM orchestration_tasks WHERE id=?", id);
  const view = (id = "a") => (service as any).taskView(id, true);
  const decide = (
    action: string,
    extra: any = {},
    actor = "main",
    taskId = "a",
  ) =>
    service.call(actor, "orchestrator_decide", {
      taskId,
      decisionToken: view(taskId).decisionToken,
      action,
      reason: "pool only",
      ...extra,
    });
  const verdict = (status: string) =>
    reviews.verdict("judge", {
      taskId: "a",
      assignmentId: "ja",
      status,
      summary: "review opinion",
    });
  return { db, store, row, view, decide, verdict, notices, service };
}

test("main confirmation holds a positive independent verdict until accepted", (t) => {
  const { db, row, view, decide, verdict, notices, store } = fixture(t);
  db.exec("UPDATE orchestration_tasks SET acceptance_mode='main' WHERE id='a'");
  verdict("approved");
  assert.equal(row().status, "decision");
  assert.equal(notices.at(-1).status, "decision");
  assert.equal(dependency(store, row("b"), "a").available, false);
  const decisionToken = view().decisionToken;
  assert.ok(decisionToken);
  assert.throws(() => decide("accept", {}, "worker"));
  assert.throws(() => decide("accept", {}, "judge"));
  decide("accept");
  assert.equal(row().status, "accepted");
  assert.equal(dependency(store, row("b"), "a").available, true);
  assert.equal(view().decisions[0].action, "accept");
  assert.throws(() => decide("accept", { decisionToken }));
  assert.equal(view().decisions.length, 1);
});

test("targeted release binds only the named edge, carries the decision, preserves locks and expires on a new attempt", (t) => {
  const { row, view, decide, verdict, db, store } = fixture(t);
  verdict("blocked");
  assert.throws(() => decide("partial", { releaseTasks: ["b", "unknown"] }));
  assert.equal(dependency(store, row("b"), "a").available, false);
  decide("partial", { releaseTasks: ["b"] });
  const dep = dependency(store, row("b"), "a");
  assert.equal(dep.available, true);
  assert.equal(dependency(store, row("c"), "a").available, false);
  assert.equal(prepareDependencies(store, row("b"), [dep]), true);
  assert.deepEqual(JSON.parse(row("b").dependency_gate).resources, [
    "path:pool",
  ]);
  assert.match(row("b").dependency_gate, /pool only/);
  const board = orchestrationBoard({
    tasks: ["a", "b", "c"].map((id) => ({ ...view(id), reports: [] })),
  } as any);
  assert.equal(board.waiting.find((x) => x.task.id === "b")?.satisfied, 1);
  assert.equal(board.waiting.find((x) => x.task.id === "c")?.satisfied, 0);
  assert.equal(board.active[0].badge, "decision");
  decide("rework", { reason: "fix totals" });
  assert.equal(row().status, "queued");
  assert.equal(row().rework_scope, "fix totals");
  db.exec("UPDATE orchestration_tasks SET attempt=2 WHERE id='a'");
  assert.equal(dependency(store, row("b"), "a").available, false);
});

test("an exception never edits an independent verdict or fabricates a pass", (t) => {
  const { row, store, view, decide, verdict, db } = fixture(t);
  verdict("rejected");
  assert.equal(row().status, "queued");
  const decisionToken = view().decisionToken;
  db.exec("UPDATE jobs SET cancel=1 WHERE id='work'");
  assert.throws(() => decide("accept", { decisionToken }));
  db.exec("UPDATE jobs SET cancel=0 WHERE id='work'");
  decide("accept", { reason: "limited use" });
  assert.equal(
    store.one("SELECT status FROM orchestration_reviews").status,
    "rejected",
  );
  assert.equal(row().status, "accepted");
  assert.equal(view().decisions.at(-1).reason, "limited use");
  assert.equal(
    orchestrationBoard({ tasks: [{ ...view(), reports: [] }] } as any).done[0]
      .badge,
    "accepted",
  );
});

test("scope/dependency changes are atomic, reject cycles, foreign orders and stale edits", (t) => {
  const { decide, row, view, db } = fixture(t);
  const prior = view("b").decisionToken;
  decide(
    "revise",
    {
      dependsOn: ["c"],
      acceptance: "new goal",
      prompt: "new scope",
      acceptanceMode: "main",
    },
    "main",
    "b",
  );
  assert.equal(row("b").depends_on, '["c"]');
  assert.equal(row("b").acceptance, "new goal");
  assert.equal(row("b").acceptance_mode, "main");
  assert.throws(() => decide("revise", { dependsOn: [] }, "worker", "b"));
  assert.throws(() =>
    decide("revise", { decisionToken: prior, dependsOn: [] }, "main", "b"),
  );
  assert.throws(() => decide("revise", { dependsOn: ["b"] }, "main", "c"));
  db.exec("UPDATE orchestration_tasks SET run_id='another' WHERE id='c'");
  assert.throws(() => decide("revise", { dependsOn: ["c"] }, "main", "b"));
  assert.throws(() => decide("revise", { dependsOn: [] }, "main", "c"));
  assert.throws(() => decide("revise", { prompt: "replace in flight" }));
});

test("routine decisions stay automatic, repeat defects notify without forcing a replan", (t) => {
  const { row, db, notices, verdict } = fixture(t);
  db.exec("UPDATE orchestration_tasks SET repair_window=5 WHERE id='a'");
  verdict("rejected");
  assert.equal(row().status, "queued");
  assert.equal(notices.at(-1).repairAdvisory, true);
});

test("direct delivery can require main acceptance but can never become independently approved", (t) => {
  const { row, store, db, decide } = fixture(t);
  db.exec(
    "DELETE FROM orchestration_assignments WHERE role='reviewer'; DELETE FROM orchestration_reviews; UPDATE orchestration_tasks SET status='ready',review_enabled=0,acceptance_mode='main' WHERE id='a'",
  );
  const scheduler = new OrchestrationScheduler({
    store,
    notify: () => {},
    inbox: () => {},
  } as any);
  scheduler.tick();
  assert.equal(row().status, "decision");
  decide("accept");
  assert.equal(row().status, "delivered");
});

test("only an authorized main can approve decisions automatically", () => {
  const choice = (role: string, permissionPolicy = "auto") =>
    orchestrationAutoOption(
      {
        session: { orchestration: { role }, settings: { permissionPolicy } },
      } as any,
      { title: "mcp__orchestrator__orchestrator_decide" },
      [{ optionId: "allow_once" }],
    );
  assert.equal(choice("main"), "allow_once");
  assert.equal(choice("main", "ask"), null);
  assert.equal(choice("worker"), null);
  assert.equal(choice("reviewer"), null);
});

test("strict review, obsolete assignments and completed main jobs cannot be bypassed", (t) => {
  const { row, db, store, view, decide, verdict, service } = fixture(t);
  verdict("blocked");
  db.exec(
    "UPDATE orchestration_tasks SET standard_review=0, review_level='L3' WHERE id='a'",
  );
  assert.throws(() => decide("accept"));
  assert.throws(() => decide("partial", { releaseTasks: ["b"] }));
  db.exec(
    "UPDATE orchestration_tasks SET standard_review=1,review_level='L2' WHERE id='a'",
  );
  assert.throws(() =>
    service.call(
      "main",
      "orchestrator_decide",
      {
        taskId: "a",
        action: "accept",
        decisionToken: view().decisionToken,
        reason: "test",
      },
      "work",
    ),
  );
  db.exec("UPDATE orchestration_tasks SET attempt=2 WHERE id='a'");
  assert.throws(() => decide("accept"));
  assert.equal(dependency(store, row("b"), "a").available, false);
});

test("ordinary review can perform another isolated check without inventing a repair receipt", (t) => {
  const { db, store } = fixture(t);
  db.exec(
    `UPDATE orchestration_reviews SET digest='pin',manifest='[{"path":"a"}]',criteria='["outcome"]' WHERE id='r'`,
  );
  const review = new IndependentReview(
    store,
    () => {},
    () => {},
  );
  const result = review.submit("judge", {
    taskId: "a",
    assignmentId: "ja",
    checks: [
      {
        kind: "test",
        language: "sql",
        criterion: 1,
        script: "SELECT 1 FROM files",
      },
    ],
  });
  assert.equal(result.submitted, true);
  assert.equal(
    store.one("SELECT status FROM orchestration_reviews").status,
    "checking",
  );
});

function wired(t: any) {
  const f = fixture(t);
  const { db, store } = f;
  db.exec(`UPDATE orchestration_runs SET review_level='L2';
 INSERT INTO nodes(id,label,token_hash) VALUES ('node','fake','');
 INSERT INTO workspaces(id,node_id,label,path) VALUES ('space','node','workspace','.');
 INSERT INTO profiles(id,owner_id,node_id,data,secret) VALUES ('p','owner','node','{"agent":"opencode"}','');
 INSERT INTO orchestration_workers(run_id,name,session_id,agent,profile_id,created,updated) VALUES
 ('run','staff','worker','opencode','p',1,1),('run','second','spare','opencode','p',2,2);`);
  const sessions: any = {};
  for (const id of ["main", "worker", "judge", "spare"]) {
    const session = {
      ...store.session(id),
      workspaceId: "space",
      profileId: "p",
      agent: "opencode",
      settings: {},
      orchestration: {
        runId: "run",
        role: id === "judge" ? "reviewer" : id === "main" ? "main" : "worker",
        independentReview: id === "judge",
      },
    };
    sessions[id] = session;
    store.run(
      "INSERT INTO sessions(id,owner_id,data) VALUES(?,'owner',?)",
      id,
      JSON.stringify(session),
    );
  }
  store.session = (id: string) => sessions[id];
  store.save = (x: any) => {
    sessions[x.id] = x;
  };
  const events: any[] = [];
  store.append = (...args: any[]) => events.push(args);
  const svc = new OrchestrationService({ store, broadcast: () => {} } as any);
  return { ...f, svc, events };
}

test("main decision wakes main with the real report and launches just the authorized downstream job", (t) => {
  const { db, svc, row, store } = wired(t);
  db.exec("UPDATE orchestration_tasks SET acceptance_mode='main' WHERE id='a'");
  svc.call(
    "judge",
    "orchestrator_report",
    { taskId: "a", status: "rejected", summary: "duplicate totals" },
    "verify",
  );
  assert.equal(row().status, "decision");
  const main = store.one("SELECT * FROM jobs WHERE session_id='main'");
  assert.match(main.text, /duplicate totals/);
  assert.match(main.text, /orchestrator_decide/);
  db.exec(
    "UPDATE jobs SET status='completed' WHERE id='verify'; UPDATE jobs SET status='running' WHERE session_id='main'",
  );
  const snapshot = svc.call("main", "orchestrator_status", {}, main.id);
  const token = snapshot.tasks.find((x: any) => x.id === "a").decisionToken;
  svc.call(
    "main",
    "orchestrator_decide",
    {
      taskId: "a",
      decisionToken: token,
      action: "partial",
      releaseTasks: ["b"],
      reason: "use cohort only",
    },
    main.id,
  );
  assert.equal(row("b").attempt, 1, row("b").wait_reason);
  assert.equal(row("c").attempt, 0);
  const next = store.one(
    "SELECT j.text FROM jobs j JOIN orchestration_assignments a ON a.job_id=j.id WHERE a.task_id='b'",
  );
  assert.match(next.text, /use cohort only/);
  const retry = {
    taskId: "a",
    decisionToken: svc.call("main", "orchestrator_status", { taskId: "a" })
      .tasks[0].decisionToken,
    action: "rework",
    reason: "only totals",
  };
  svc.call("main", "orchestrator_decide", retry, main.id);
  assert.equal(row().attempt, 1); // B holds a read reservation
  assert.equal(row().wait_reason, "resource");
  assert.throws(() => svc.call("main", "orchestrator_decide", retry, main.id));
  db.exec(
    "UPDATE jobs SET status='completed' WHERE id IN (SELECT job_id FROM orchestration_assignments WHERE task_id='b'); UPDATE orchestration_assignments SET status='ended' WHERE task_id='b'; UPDATE orchestration_tasks SET status='approved' WHERE id='b'",
  );
  svc.tick();
  assert.equal(row().attempt, 2, row().wait_reason);
  const repair = store.one(
    "SELECT j.text FROM jobs j JOIN orchestration_assignments a ON a.job_id=j.id WHERE a.task_id='a' AND a.attempt=2",
  );
  assert.match(repair.text, /only totals/);
  assert.equal(row("c").attempt, 0);
});

test("ordinary creation offers auto or reserved acceptance without a file contract", (t) => {
  const { svc } = wired(t);
  const create = (extra: any) =>
    svc.call("main", "orchestrator_task_create", {
      prompt: "evaluate method",
      acceptance: "honest conclusion",
      profileId: "p",
      dispatch: false,
      ...extra,
    });
  const a = create({});
  assert.equal(a.acceptance_mode, "auto");
  assert.equal(a.review_policy, "standard");
  assert.equal(create({ acceptanceMode: "main" }).acceptance_mode, "main");
  assert.throws(() => create({ acceptanceMode: "disabled" }));
  assert.throws(() => create({ outputDependencies: { [a.id]: ["pool.csv"] } }));
});

test("older automatic reviewer reports also warn instead of stopping at three", (t) => {
  const { db, row, svc, store } = wired(t);
  store.session("judge").orchestration.independentReview = false;
  db.exec(
    "UPDATE orchestration_tasks SET standard_review=0,review_level='legacy',review_policy='classic',attempt=3 WHERE id='a'; DELETE FROM orchestration_reviews; UPDATE orchestration_assignments SET attempt=3,review_id=NULL WHERE id='ja'",
  );
  svc.call(
    "judge",
    "orchestrator_report",
    {
      taskId: "a",
      assignmentId: "ja",
      status: "rejected",
      summary: "totals mismatch",
    },
    "verify",
  );
  assert.notEqual(row().wait_reason, "replan");
  assert.ok(
    store.one(
      "SELECT 1 FROM jobs WHERE session_id='main' AND text LIKE '%totals mismatch%'",
    ),
  );
});

test("V38 keeps live and historical V37 orders intact and creates no jobs", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const m of MIGRATIONS.filter((m) => m.version < 38)) db.exec(m.sql);
  db.exec(`INSERT INTO orchestration_tasks(id,run_id,title,prompt,acceptance,agent,profile_id,status,attempt,created,updated) VALUES
 ('a','r','A','work','goal','kimi','p','reviewing',2,1,1),('b','r','B','deliver','goal','kimi','p','approved',1,1,1);`);
  db.exec(MIGRATIONS.find((m) => m.version === 38)!.sql);
  assert.deepEqual(
    db
      .prepare(
        "SELECT status,attempt,acceptance_mode,main_releases FROM orchestration_tasks ORDER BY id",
      )
      .all()
      .map((x) => Object.values(x)),
    [
      ["reviewing", 2, "auto", "{}"],
      ["approved", 1, "auto", "{}"],
    ],
  );
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
});
