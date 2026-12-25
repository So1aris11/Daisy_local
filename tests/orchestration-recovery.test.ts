import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, id } from "../packages/daisy/src/store/index.ts";
import { OrchestrationScheduler } from "../packages/daisy/src/orchestration/scheduler.ts";
import { IndependentReview } from "../packages/daisy/src/orchestration/independent-review.ts";
import {
  outputContext,
  pendingDependencies,
  prepareDependencies,
  probeMissingInput,
  validateDependencies,
} from "../packages/daisy/src/orchestration/dependencies.ts";
import {
  parkReview,
  referenceSummaries,
  requestReviewRetry,
} from "../packages/daisy/src/orchestration/recovery.ts";

// Real durable store, fake Runner receipts. The phase boundary is observable
// without starting an account, a model or an external verification process.
function fixture(t: TestContext, launches?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "daisy-review-resume-"));
  let s = new Store(dir);
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const prepared: string[] = [];
  const assigned: string[] = [];
  const notices: string[] = [];
  for (const actor of ["main", "reviewer"]) {
    s.run(
      "INSERT INTO sessions(id,owner_id,data) VALUES(?,?,?)",
      actor,
      "owner",
      JSON.stringify({
        id: actor,
        nodeId: "node",
        ownerId: "owner",
        workspaceId: "wk",
      }),
    );
  }
  for (const run of ["r", "foreign"]) {
    s.run(
      `INSERT INTO orchestration_runs(id,main_session,reviewer_session,reviewer_profile,workspace_id,status,created,updated,scheduling,review_policy)
      VALUES(?,?,'reviewer','p','wk','active',0,0,'automatic','adaptive')`,
      run,
      run === "r" ? "main" : "other",
    );
  }
  function job(sid: string, key: string, status: string) {
    s.run(
      `INSERT INTO jobs(id,session_id,node_id,request_id,text,attachments,status,created)
      VALUES(?,?,'node',?,'','[]',?,?)`,
      key,
      sid,
      key,
      status,
      now,
    );
  }
  function ready(name: string, inputs: string[] = [], run = "r") {
    s.run(
      `INSERT INTO orchestration_tasks (id,run_id,title,prompt,acceptance,agent,profile_id,worker_session,status,attempt,created,updated,review_level,review_policy,review_inputs,resources)
      VALUES(?, ?, ?, '','', 'deepseek','p',?,'reviewing',1,0,0,'L2','adaptive',?,?)`,
      name,
      run,
      name,
      name,
      JSON.stringify(inputs),
      JSON.stringify(["path:" + name]),
    );
    job(name, name, "completed");
    s.run(
      `INSERT INTO orchestration_assignments(id,task_id,attempt,role,actor_session,job_id,status,report_id,created)
      VALUES(?,?,1,'worker',?,?,'ended',?,0)`,
      name,
      name,
      name,
      name,
      name,
    );
    s.run(
      `INSERT INTO orchestration_reports(id,task_id,attempt,actor_session,status,summary,evidence,files,created,assignment_id)
      VALUES(?,?,1,?,'ready',?,'','[]',0,?)`,
      name,
      name,
      name,
      "summary " + name,
      name,
    );
  }
  function assign(name: string) {
    const key = id();
    job("reviewer", key, "running");
    s.run(
      `INSERT INTO orchestration_assignments(id,task_id,attempt,role,actor_session,job_id,status,created,review_id,ready_report_id)
      VALUES(?,?,1,'reviewer','reviewer',?,'running',?,?,?)`,
      key,
      name,
      key,
      now,
      name,
      name,
    );
    assigned.push(name);
    return key;
  }
  const history: string[] = [];
  const notify = (task: any) => {
    history.push(task.id);
    if (!task.coalescedReviewWait) notices.push(task.id);
  };
  const tick = () =>
    new OrchestrationScheduler({
      store: s,
      launch: (task) => {
        if (!launches) assert.fail("a recovery must never launch a worker");
        launches.push(task.id);
        const key = id();
        s.run(
          "UPDATE orchestration_tasks SET status='running',attempt=attempt+1,review_outputs='[]',review_output_version=NULL WHERE id=?",
          task.id,
        );
        s.run(
          "INSERT INTO orchestration_assignments(id,task_id,attempt,role,actor_session,job_id,status,created) VALUES(?,?,?,'worker',?,?,'queued',?)",
          key,
          task.id,
          task.attempt + 1,
          task.id,
          key,
          now,
        );
        job(task.id, key, "queued");
      },
      worker: (task) =>
        launches
          ? { session_id: task.id }
          : assert.fail("a recovery must never allocate a worker"),
      addReviewer: () => assert.fail("one reviewer is enough"),
      review: (task) => assign(task.id),
      reviewFailed: (task, reason) =>
        s.run(
          "UPDATE orchestration_reviews SET status='blocked',reason=? WHERE task_id=?",
          reason,
          task.id,
        ),
      verifyDependencies: (task, deps) => prepareDependencies(s, task, deps),
      prepareReview: (task) => {
        prepared.push(task.id);
        s.run(
          "UPDATE orchestration_tasks SET status='reviewing' WHERE id=?",
          task.id,
        );
      },
      notify,
      decision: () => {},
      inbox: () => {},
    }).tick();
  return {
    get store() {
      return s;
    },
    restart() {
      s.close();
      s = new Store(dir);
    },
    ready,
    assign,
    tick,
    prepared,
    assigned,
    notices,
    history,
    wait: (name: string, reason: string, detail?: string, cause?: string) =>
      parkReview(s, name, reason, detail, notify, { cause }),
    task: (name: string) =>
      s.one("SELECT * FROM orchestration_tasks WHERE id=?", name),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("an adaptive ready report waits for the worker and cannot be reviewed after interruption or a mismatched receipt", (t) => {
  const f = fixture(t);
  for (const task of ["a", "b", "c"]) f.ready(task);
  f.store.run("UPDATE orchestration_tasks SET status='ready'");
  f.store.run("UPDATE jobs SET status='running'");
  f.tick();
  assert.deepEqual(f.prepared, []);
  assert.equal(f.task("a").wait_reason, "worker_end");
  f.store.run("UPDATE jobs SET status='completed'");
  f.store.run("UPDATE jobs SET status='interrupted' WHERE id='a'");
  f.store.run(
    "UPDATE orchestration_reports SET actor_session='other' WHERE id='b'",
  );
  f.tick();
  f.restart();
  f.tick();
  assert.deepEqual(f.prepared, ["c"]);
  for (const task of ["a", "b"]) {
    assert.equal(f.task(task).status, "failed");
    assert.equal(f.task(task).wait_reason, "delivery_interrupted");
    assert.equal(f.task(task).attempt, 1);
  }
  assert.deepEqual(f.notices.sort(), ["a", "b"]);
});

test("an obsolete receipt cannot wake a waiting review after a worker revision or replacement", (t) => {
  const f = fixture(t);
  for (const key of ["a", "b", "c"]) {
    f.ready(key);
    f.wait(key, "environment_error", "offline", "verification_unavailable");
  }
  f.store.run("UPDATE orchestration_tasks SET attempt=2 WHERE id='a'");
  f.store.run("UPDATE orchestration_reports SET id='next' WHERE id='b'");
  f.store.run(
    "UPDATE orchestration_assignments SET report_id='next' WHERE id='b'",
  );
  f.store.run(
    "UPDATE orchestration_tasks SET status='superseded' WHERE id='c'",
  );
  f.restart();
  f.advance(600_000);
  f.tick();
  assert.deepEqual(f.prepared, []);
  assert.deepEqual(f.assigned, []);
  for (const key of ["a", "b", "c"])
    assert.equal(requestReviewRetry(f.store, f.task(key)), false);
});

test("a missing verdict retries the same review after backoff, even after restart, and stops at budget", (t) => {
  const f = fixture(t);
  f.ready("a");
  f.store
    .run(`INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,plan,digest,created,updated)
    VALUES('a','a',1,'a','a','L2','verdict','[]','[]','plan','fixed',0,0)`);
  f.assign("a");
  f.store.run("UPDATE jobs SET status='appended' WHERE session_id='reviewer'");
  f.tick();
  assert.equal(f.task("a").status, "reviewing");
  for (let attempt = 0; attempt < 3; attempt++) {
    f.store.run(
      "UPDATE jobs SET status='interrupted' WHERE session_id='reviewer'",
    );
    f.tick();
    assert.equal(f.task("a").status, "review_wait");
    assert.equal(f.task("a").wait_reason, "missing_report");
    f.tick();
    assert.equal(f.assigned.length, attempt + 1);
    f.restart();
    f.advance(600_000);
    f.tick();
    f.tick();
    assert.equal(f.assigned.length, Math.min(attempt + 2, 3));
    assert.equal(f.task("a").attempt, 1);
  }
  assert.equal(f.task("a").status, "review_wait");
  assert.deepEqual(f.prepared, []);
  assert.equal(
    f.store.one(
      "SELECT count(*) n FROM orchestration_assignments WHERE role='worker'",
    ).n,
    1,
  );
  assert.equal(
    f.store.one(
      "SELECT count(*) n FROM orchestration_assignments WHERE status<>'ended'",
    ).n,
    0,
  );
  assert.equal(f.notices.length, 1);
});

test("a cancelled review, stale source and permanent failures do not restart on the clock", (t) => {
  const f = fixture(t);
  f.ready("a");
  const job = f.assign("a");
  f.store.run("UPDATE jobs SET status='interrupted',cancel=1 WHERE id=?", job);
  f.tick();
  for (const reason of [
    "snapshot_stale",
    "review_script_error",
    "requirement_conflict",
    "review_blocked",
    "input_missing",
    "environment_error",
  ]) {
    f.ready(reason);
    f.wait(reason, reason, "isolation_unavailable");
  }
  f.advance(9_000_000);
  f.tick();
  assert.equal(f.task("a").status, "review_wait");
  assert.deepEqual(f.prepared, []);
  assert.deepEqual(f.assigned, ["a"]);
});

test("missing named inputs wait for the matching project, version and all pins; no duplicate wakeups", (t) => {
  const f = fixture(t);
  const digest = "a".repeat(64);
  for (const run of ["r", "foreign"])
    for (const name of ["daily", "labels", "other"])
      f.store.run(
        "INSERT INTO orchestration_review_inputs(run_id,name,path,sha256) VALUES(?,?,?,?)",
        run,
        name,
        name,
        digest,
      );
  f.ready("a", ["daily"]);
  f.ready("b", ["daily", "labels"]);
  f.ready("c", ["other"]);
  f.ready("stop", ["daily"]);
  for (const name of ["a", "b", "c", "stop"]) f.wait(name, "input_missing");
  assert.deepEqual(f.notices, ["a", "b", "c"]);
  assert.deepEqual(f.history, ["a", "b", "c", "stop"]);
  f.store.run(
    "UPDATE orchestration_tasks SET status='cancelled' WHERE id='stop'",
  );
  f.store.run(
    "UPDATE orchestration_review_inputs SET size=100 WHERE run_id='foreign'",
  );
  f.tick();
  f.restart();
  f.advance(600_000);
  f.tick();
  assert.deepEqual(f.prepared, []);
  f.store.run(
    "UPDATE orchestration_review_inputs SET size=0,sha256=? WHERE run_id='r' AND name='daily'",
    "b".repeat(64),
  );
  f.tick();
  assert.deepEqual(f.prepared, []);
  f.store.run(
    "UPDATE orchestration_review_inputs SET sha256=? WHERE run_id='r' AND name='daily'",
    digest,
  );
  f.tick();
  f.restart();
  f.tick();
  assert.deepEqual(f.prepared, ["a"]);
  f.store.run(
    "UPDATE orchestration_review_inputs SET size=42 WHERE run_id='r' AND name='labels'",
  );
  f.tick();
  f.tick();
  assert.deepEqual(f.prepared, ["a", "b"]);
  assert.equal(f.task("b").attempt, 1);
  assert.equal(f.task("c").status, "review_wait");
  assert.equal(f.task("stop").status, "cancelled");
});

test("revoking an outstanding shared input stops both scheduled and explicit resumes", (t) => {
  const f = fixture(t);
  const name = "quotes";
  f.store.run(
    "INSERT INTO orchestration_review_inputs(run_id,name,path) VALUES('r',?,'@shared/quotes')",
    name,
  );
  f.store.run(
    `INSERT INTO orchestration_review_shares(run_id,name,workspace_id,node_id,source_root,project_root,path,created)
    VALUES('r',?,'data','node','/source','/project','prices.csv',1)`,
    name,
  );
  f.ready("a", [name]);
  f.wait("a", "environment_error", "offline", "verification_unavailable");
  f.store.run(
    "UPDATE orchestration_review_shares SET revoked_at=1 WHERE run_id='r'",
  );
  assert.equal(requestReviewRetry(f.store, f.task("a")), false);
  f.advance(600_000);
  f.restart();
  f.tick();
  f.tick();
  assert.deepEqual(f.prepared, []);
  assert.deepEqual(f.assigned, []);
  assert.equal(f.task("a").wait_reason, "snapshot_stale");
  assert.equal(f.task("a").wait_detail, "share_unavailable");
  assert.equal(f.task("a").review_recovery, null);
  assert.deepEqual(f.notices, ["a"]);
});

test("manual recovery waits for writes, does not revive a stale version, and is not repeated", (t) => {
  const f = fixture(t);
  f.ready("producer");
  f.ready("reader");
  f.ready("stale");
  f.store.run(
    `UPDATE orchestration_tasks SET dependency_gate='{"resources":["path:producer/data"]}' WHERE id='reader'`,
  );
  f.store
    .run(`INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,plan,digest,manifest,created,updated)
    VALUES('producer','producer',1,'producer','producer','L2','planning','[]','[]','plan','fixed','[{"path":"producer/data"}]',0,0)`);
  f.wait("reader", "review_script_error");
  f.wait("stale", "snapshot_stale");
  assert.equal(requestReviewRetry(f.store, f.task("stale")), false);
  assert.equal(requestReviewRetry(f.store, f.task("reader")), true);
  f.tick();
  f.restart();
  f.tick();
  assert.deepEqual(f.prepared, []);
  f.store.run(
    "UPDATE orchestration_tasks SET status='approved' WHERE id='producer'",
  );
  f.tick();
  f.tick();
  assert.deepEqual(f.prepared, ["reader"]);
  assert.equal(f.task("reader").attempt, 1);
  assert.ok(f.task("reader").dependency_gate);
  assert.equal(requestReviewRetry(f.store, f.task("reader")), false);
});

test("only host-verified transient errors retry, an interrupted version comparison preserves the verdict", (t) => {
  const f = fixture(t);
  f.ready("waiting");
  f.ready("comparing");
  f.store
    .run(`INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,digest,submission,created,updated)
    VALUES('comparing','comparing',1,'comparing','comparing','L2','blocked','[]','[]','fixed','{}',0,0)`);
  f.wait("waiting", "environment_error", "verification_unavailable");
  f.wait("comparing", "environment_error", "message", "verification_unavailable");
  f.advance(29_999);
  f.tick();
  assert.equal(f.task("comparing").status, "review_wait");
  f.advance(1);
  f.tick();
  assert.equal(f.task("comparing").status, "reviewing");
  assert.equal(
    f.store.one("SELECT status FROM orchestration_reviews WHERE id='comparing'")
      .status,
    "validating",
  );
  assert.equal(f.task("waiting").status, "review_wait");
  assert.deepEqual(f.prepared, []);
  assert.deepEqual(f.assigned, []);
});

test("reference context uses only current, settled, same-run delivery reports and never approves a dependency", (t) => {
  const f = fixture(t);
  for (const key of [
    "a",
    "changed",
    "cancelled",
    "writing",
    "unrelated",
    "child",
  ])
    f.ready(key);
  f.ready("foreign", [], "foreign");
  f.wait("a", "input_missing");
  f.store.run("UPDATE orchestration_tasks SET attempt=2 WHERE id='changed'");
  f.store.run(
    "UPDATE orchestration_tasks SET status='cancelled' WHERE id='cancelled'",
  );
  f.store.run("UPDATE jobs SET status='running' WHERE id='writing'");
  f.store
    .run(`UPDATE orchestration_tasks SET status='queued',attempt=0,worker_session=NULL,depends_on='["a"]',
     reference_tasks='["a","changed","cancelled","writing","foreign","a"]' WHERE id='child'`);
  assert.deepEqual(referenceSummaries(f.store, f.task("child")), [
    { taskId: "a", summary: "summary a", reportId: "a" },
  ]);
  f.tick();
  assert.equal(f.task("child").wait_reason, "dependency");
  assert.equal(f.task("a").status, "review_wait");
});

const published = {
  path: "measure/stable.txt",
  sha256: "a".repeat(64),
  size: 9,
};
const reviewDigest = "d".repeat(64);
function dependencyFixture(t: TestContext, approved = false) {
  const launched: string[] = [];
  const f = fixture(t, launched);
  const s = f.store;
  s.run("INSERT INTO nodes(id,label,token_hash) VALUES('node','node','')");
  s.run(
    "INSERT INTO workspaces(id,node_id,label,path) VALUES('wk','node','wk','local')",
  );
  s.run(
    "INSERT INTO profiles(id,owner_id,node_id,data,secret) VALUES('p','owner','node',?,'')",
    JSON.stringify({ agent: "deepseek" }),
  );
  f.ready("src");
  if (!approved) f.wait("src", "review_blocked");
  const version = {
    reviewId: "v",
    readyId: "src",
    attempt: 1,
    digest: reviewDigest,
    files: [published],
  };
  s.run(
    "UPDATE orchestration_tasks SET status=?,review_outputs=?,review_output_version=? WHERE id='src'",
    approved ? "approved" : "review_wait",
    JSON.stringify([published.path, "measure/other.csv"]),
    approved ? null : JSON.stringify(version),
  );
  s.run(
    "INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,manifest,digest,verdict_id,created,updated) VALUES('v','src',1,'src','v','L2',?,'[]','[]',?,?,'verdict',0,0)",
    approved ? "approved" : "blocked",
    JSON.stringify([
      published,
      { path: "measure/other.csv", sha256: "b".repeat(64), size: 7 },
    ]),
    reviewDigest,
  );
  function queue(
    key: string,
    subset: string[] | null,
    resource = "path:" + key,
  ) {
    f.store.run(
      "INSERT INTO orchestration_tasks(id,run_id,title,prompt,acceptance,agent,profile_id,status,created,updated,review_level,review_policy,resources,depends_on,output_dependencies) VALUES(?,'r',?,'','','deepseek','p','queued',0,0,'L2','adaptive',?,?,?)",
      key,
      key,
      JSON.stringify([resource]),
      JSON.stringify(subset === null ? [] : ["src"]),
      JSON.stringify(subset?.length ? { src: subset } : {}),
    );
  }
  return {
    f,
    queue,
    launched,
    validate: (invoke: Parameters<typeof validateDependencies>[2]) =>
      Promise.all(
        pendingDependencies(f.store).map((task) =>
          validateDependencies(f.store, task, invoke, () => {}),
        ),
      ),
  };
}

test("a blocked producer can release only the named reviewed file after host revalidation, with path locks through worker exit", async (t) => {
  const { f, queue, launched, validate } = dependencyFixture(t);
  queue("a", [published.path]);
  queue("b", ["measure/other.csv"]);
  queue("c", []);
  f.tick();
  assert.deepEqual(launched, []);
  assert.deepEqual(outputContext(f.task("a")), []);
  assert.equal(f.task("b").wait_reason, "dependency");
  assert.equal(f.task("c").wait_reason, "dependency");
  queue("writer", null, "path:measure");
  f.tick();
  assert.equal(f.task("writer").wait_reason, "resource");
  const reads: string[] = [];
  await validate(async (r, op, extra) => {
    assert.equal(r.id, "v");
    assert.equal(op, "read");
    assert.equal(extra?.metadataOnly, true);
    reads.push(extra!.path!);
    return {
      state: "done",
      digest: r.digest,
      files: [published],
      metadataOnly: true,
    };
  });
  f.restart();
  f.tick();
  assert.deepEqual(reads, [published.path]);
  assert.deepEqual(launched, ["a"]);
  assert.deepEqual(outputContext(f.task("a")), [
    { taskId: "src", files: [published] },
  ]);
  assert.equal(f.task("writer").wait_reason, "resource");
  f.store.run("UPDATE orchestration_tasks SET status='queued' WHERE id='src'");
  f.tick();
  assert.equal(f.task("src").wait_reason, "resource");
  assert.equal(f.task("c").wait_reason, "dependency");
});

test("a changed file, attempt or revoked scope cannot release a partial consumer", async (t) => {
  const { f, queue, launched, validate } = dependencyFixture(t);
  queue("a", [published.path]);
  f.tick();
  await validate(async (r) => ({
    state: "done",
    digest: r.digest,
    files: [{ ...published, sha256: "b".repeat(64) }],
    metadataOnly: true,
  }));
  assert.equal(f.task("a").wait_reason, "dependency_stale");
  queue("b", [published.path]);
  f.tick();
  await validate(async (r) => ({
    state: "done",
    digest: r.digest,
    files: [published],
    metadataOnly: true,
  }));
  f.store.run("UPDATE orchestration_tasks SET attempt=2 WHERE id='src'");
  f.tick();
  assert.equal(f.task("b").dependency_gate, null);
  assert.equal(f.task("b").wait_reason, "dependency");
  f.store.run(
    "UPDATE orchestration_tasks SET attempt=1,wait_reason='snapshot_stale' WHERE id='src'",
  );
  f.tick();
  assert.deepEqual(launched, []);
  assert.deepEqual(pendingDependencies(f.store), []);
});

test("ordinary approved dependencies still compare the full delivery; transient failures back off across reconnects and release reservations", async (t) => {
  const { f, queue, launched, validate } = dependencyFixture(t, true);
  queue("a", []);
  f.tick();
  let reads = 0;
  const offline = async (_r: unknown, op: string) => {
    assert.equal(op, "compare");
    reads++;
    return { state: "blocked" as const, reason: "verification_unavailable" };
  };
  for (const wait of [30000, 120000]) {
    await validate(offline);
    assert.equal(f.task("a").status, "queued");
    assert.equal(f.task("a").dependency_gate, null);
    f.restart();
    f.advance(wait - 1);
    f.tick();
    f.tick();
    assert.equal(pendingDependencies(f.store).length, 0);
    f.advance(1);
    f.tick();
    assert.equal(pendingDependencies(f.store).length, 1);
  }
  assert.equal(reads, 2);
  await validate(async (r) => ({ state: "done", digest: r.digest }));
  f.tick();
  assert.deepEqual(launched, ["a"]);
  assert.deepEqual(outputContext(f.task("a")), []);
});

test("worker eligibility precedes reading large inputs, dependency retries stay bounded", async (t) => {
  const { f, queue, launched, validate } = dependencyFixture(t, true);
  queue("a", []);
  f.store.run(
    "UPDATE orchestration_tasks SET required_worker='gone' WHERE id='a'",
  );
  f.tick();
  f.tick();
  assert.equal(f.task("a").wait_reason, "original_unavailable");
  assert.equal(f.task("a").dependency_gate, null);
  f.store.run(
    "UPDATE orchestration_tasks SET required_worker=NULL WHERE id='a'",
  );
  for (let i = 0; i < 3; i++) {
    f.tick();
    assert.equal(pendingDependencies(f.store).length, 1);
    await validate(async () => ({
      state: "blocked",
      reason: "verification_unavailable",
    }));
    f.advance(600_000);
  }
  f.tick();
  assert.equal(f.task("a").status, "failed");
  assert.equal(f.task("a").wait_reason, "environment_error");
  assert.equal(f.task("a").dependency_gate, null);
  assert.deepEqual(launched, []);
});

test("a single delayed read-only input probe wakes matching orders with no other producer; retries survive restart", async (t) => {
  const f = fixture(t);
  f.store.run(
    "INSERT INTO orchestration_review_inputs(run_id,name,path,sha256) VALUES('r','daily',?,?)",
    published.path,
    published.sha256,
  );
  for (const key of ["a", "b"]) {
    f.ready(key, ["daily"]);
    f.wait(key, "input_missing");
  }
  let probes = 0;
  const probe = () =>
    probeMissingInput(f.store, async (r, op, extra) => {
      assert.equal(op, "freeze");
      assert.equal(r.probeName, "daily");
      assert.equal(extra?.probeRuntime, false);
      assert.deepEqual(extra.paths, []);
      assert.equal(extra.runtime, undefined);
      probes++;
      return {
        state: "done",
        digest: reviewDigest,
        files: [
          probes === 1 ? { ...published, sha256: "b".repeat(64) } : published,
        ],
      };
    });
  assert.equal(probe(), undefined);
  f.advance(30_000);
  const first = probe();
  assert.equal(probe(), undefined);
  await first;
  f.tick();
  assert.deepEqual(f.prepared, []);
  f.restart();
  assert.equal(probe(), undefined);
  f.advance(600_000);
  await probe();
  f.tick();
  f.tick();
  assert.equal(probes, 2);
  assert.deepEqual(f.prepared, ["a", "b"]);
  assert.equal(probe(), undefined);
  assert.deepEqual(f.assigned, []);
});

test("an input arriving after cancellation or a concurrent path correction cannot be pinned by a late probe", async (t) => {
  const f = fixture(t);
  f.store.run(
    "INSERT INTO orchestration_review_inputs(run_id,name,path) VALUES('r','daily',?)",
    published.path,
  );
  f.ready("a", ["daily"]);
  f.wait("a", "input_missing");
  f.advance(30_000);
  let calls = 0;
  await probeMissingInput(f.store, async () => {
    calls++;
    f.store.run(
      "UPDATE orchestration_review_inputs SET path='corrected.csv' WHERE run_id='r' AND name='daily'",
    );
    return { state: "done", digest: reviewDigest, files: [published] };
  });
  assert.equal(calls, 1);
  assert.equal(
    f.store.one(
      "SELECT size FROM orchestration_review_inputs WHERE name='daily'",
    ).size,
    null,
  );
  f.store.run("UPDATE orchestration_tasks SET status='cancelled' WHERE id='a'");
  f.advance(600_000);
  await probeMissingInput(f.store, async () => {
    assert.fail("no waiter");
  });
  assert.deepEqual(f.prepared, []);
});

test("an approved replacement can satisfy an earlier output edge after a full comparison; a missing path cannot", async (t) => {
  const { f, queue, launched, validate } = dependencyFixture(t, true);
  f.ready("old");
  f.store.run(
    "UPDATE orchestration_tasks SET status='superseded',superseded_by='src' WHERE id='old'",
  );
  f.store.run(
    "UPDATE orchestration_tasks SET review_outputs='[]' WHERE id='src'",
  );
  queue("a", [published.path]);
  queue("b", ["missing.csv"]);
  f.store.run(
    "UPDATE orchestration_tasks SET depends_on='[\"old\"]',output_dependencies=? WHERE id='a'",
    JSON.stringify({ old: [published.path] }),
  );
  f.tick();
  assert.equal(f.task("b").wait_reason, "dependency");
  const calls: string[] = [];
  await validate(async (r, op) => {
    calls.push(op);
    return { state: "done", digest: r.digest };
  });
  f.tick();
  assert.deepEqual(calls, ["compare"]);
  assert.deepEqual(launched, ["a"]);
  assert.deepEqual(outputContext(f.task("a")), [
    { taskId: "src", files: [published] },
  ]);
});

test("an unanswered clarification alerts the main exactly once after its own job ends, and never replays the worker", (t) => {
  const f = fixture(t);
  f.ready("src");
  f.store.run(
    "INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,digest,created,updated) VALUES('v','src',1,'src','v','L2','blocked','[]','[]','fixed',0,0)",
  );
  parkReview(f.store, "src", "clarification", "units?");
  f.store.run(
    "UPDATE orchestration_tasks SET review_recovery=json_set(review_recovery,'$.phase',json_object('id','v','status','planning')) WHERE id='src'",
  );
  for (const [key, status] of [
    ["prior", "completed"],
    ["now", "running"],
  ]) {
    f.store.run(
      "INSERT INTO orchestration_clarifications(id,task_id,review_id,ready_id,worker_session,assignment_id,question,created) VALUES(?,'src','v','src','src',?,'units?',0)",
      key,
      key,
    );
    f.store.run(
      "INSERT INTO jobs(id,session_id,node_id,request_id,text,attachments,status,created) VALUES(?,'src','node',?,'','[]',?,0)",
      key,
      "review-question:" + key,
      status,
    );
  }
  f.tick();
  assert.deepEqual(f.notices, []);
  f.store.run("UPDATE jobs SET status='failed' WHERE id='now'");
  f.tick();
  f.restart();
  f.tick();
  assert.deepEqual(f.notices, ["src"]);
  assert.equal(f.task("src").status, "review_wait");
  assert.deepEqual(f.assigned, []);
  assert.equal(requestReviewRetry(f.store, f.task("src")), true);
  f.tick();
  f.tick();
  assert.deepEqual(f.assigned, ["src"]);
  assert.equal(f.task("src").attempt, 1);
});

test("a repair keeps the prior output write lock even after publication is cleared; no new consumer can borrow the old review", (t) => {
  const { f, queue, launched } = dependencyFixture(t);
  f.store.run(
    "INSERT INTO sessions(id,owner_id,data) VALUES('src','owner',?)",
    JSON.stringify({
      id: "src",
      nodeId: "node",
      ownerId: "owner",
      workspaceId: "wk",
      agent: "deepseek",
      profileId: "p",
      orchestration: { role: "worker", runId: "r" },
    }),
  );
  f.store.run(
    "UPDATE orchestration_tasks SET status='queued',wait_reason='repair' WHERE id='src'",
  );
  f.store.run(
    "UPDATE orchestration_reviews SET status='rejected' WHERE id='v'",
  );
  f.tick();
  assert.equal(f.task("src").status, "running");
  assert.equal(f.task("src").review_output_version, null);
  queue("writer", null, "path:measure");
  queue("reader", [published.path]);
  f.restart();
  f.tick();
  assert.equal(f.task("writer").wait_reason, "resource");
  assert.equal(f.task("reader").wait_reason, "dependency");
  assert.deepEqual(launched, ["src"]);
});

test("a fresh review of the same delivery revokes an earlier handoff before dispatch", async (t) => {
  const { f, queue, launched, validate } = dependencyFixture(t);
  queue("a", [published.path]);
  f.tick();
  await validate(async (r) => ({
    state: "done",
    digest: r.digest,
    files: [published],
    metadataOnly: true,
  }));
  f.store.run(
    "INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,digest,created,updated) VALUES('new','src',1,'src','v','L2','blocked','[]','[]',?,1,1)",
    reviewDigest,
  );
  f.tick();
  assert.equal(f.task("a").dependency_gate, null);
  assert.deepEqual(launched, []);
});

test("the host checks one missing alias in isolation against real local bytes and wakes only satisfied subscribers", async (t) => {
  const f = fixture(t),
    s = f.store,
    run = id(),
    a = id(),
    b = id();
  const root = join(s.dir, "project");
  mkdirSync(root);
  s.run("INSERT INTO nodes(id,label,token_hash) VALUES('node','node','')");
  s.run(
    "INSERT INTO workspaces(id,node_id,label,path) VALUES('wk','node','wk',?)",
    root,
  );
  s.run("UPDATE orchestration_runs SET id=? WHERE id='r'", run);
  for (const alias of ["daily", "missing"])
    s.run(
      "INSERT INTO orchestration_review_inputs(run_id,name,path) VALUES(?,?,?)",
      run,
      alias,
      alias + ".txt",
    );
  f.ready(a, ["daily", "missing"], run);
  f.ready(b, ["daily"], run);
  f.wait(a, "input_missing");
  f.wait(b, "input_missing");
  writeFileSync(join(root, "daily.txt"), "valid");
  f.advance(30_000);
  const service = new IndependentReview(s, () => {}, f.tick);
  await service.pump();
  await service.drain();
  f.tick();
  assert.equal(
    s.one("SELECT size FROM orchestration_review_inputs WHERE name='daily'")
      .size,
    5,
  );
  assert.equal(
    s.one("SELECT size FROM orchestration_review_inputs WHERE name='missing'")
      .size,
    null,
  );
  assert.deepEqual(f.prepared, [b]);
  assert.equal(f.task(a).status, "review_wait");
  assert.equal(f.task(b).attempt, 1);
});
