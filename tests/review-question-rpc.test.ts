import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../packages/daisy/src/store/schema.ts";
import { registerOrchestrationRoutes } from "../packages/daisy/src/orchestration/routes.ts";
import type { ReviewSide } from "../packages/daisy/src/orchestration/review-side.ts";

// Use the actual RPC handler and schema with no application startup, filesystem,
// network, helper binaries, runner or account.
function fixture(side: ReviewSide) {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(m.sql);
  const store = {
    one: (s: string, ...args: any[]) => db.prepare(s).get(...args),
    all: (s: string, ...args: any[]) => db.prepare(s).all(...args),
    run: (s: string, ...args: any[]) => db.prepare(s).run(...args),
    atomic(fn: () => unknown) {
      db.exec("BEGIN");
      try {
        const x = fn();
        db.exec("COMMIT");
        return x;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    session(id: string) {
      return JSON.parse(
        String(
          this.one("SELECT data FROM sessions WHERE id=?", id)?.data ?? "null",
        ),
      );
    },
  };
  db.exec(`INSERT INTO orchestration_runs(id,main_session,reviewer_session,reviewer_profile,workspace_id,status,created,updated)
   VALUES('run','main','judge','rp','workspace','active',1,1);
 INSERT INTO orchestration_tasks(id,run_id,title,prompt,acceptance,agent,profile_id,worker_session,status,attempt,created,updated,review_policy,standard_review)
   VALUES('task','run','A','Goal','Criterion','opencode','p','worker','reviewing',1,1,1,'adaptive',1);
 INSERT INTO jobs(id,session_id,node_id,request_id,text,attachments,status,created) VALUES
  ('delivery','worker','node','q1','A','[]','completed',1),
  ('current','worker','node','q2','PRIVATE_B','[]','running',2),
  ('review','judge','node','q3','check A','[]','running',3);
 INSERT INTO orchestration_assignments(id,task_id,attempt,role,actor_session,job_id,status,report_id,review_id,ready_report_id,created,side_identity) VALUES
   ('worker-a','task',1,'worker','worker','delivery','ended','ready',null,null,1,'{"profileId":"p","workspaceId":"workspace","model":"at-delivery"}'),
   ('judge-a','task',1,'reviewer','judge','review','running',null,'r','ready',2,null);
 INSERT INTO orchestration_reports(id,task_id,attempt,actor_session,status,summary,evidence,files,created,assignment_id) VALUES
 ('ready','task',1,'worker','ready','RECORDED_A','checks','["a.txt"]',1,'worker-a');
 INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,created,updated)
 VALUES('r','task',1,'ready','ready','L2','verdict','[]','[]',1,1);
 INSERT INTO profiles(id,owner_id,node_id,data,secret) VALUES('p','owner','node','{"agent":"opencode","model":"new-model"}','');
 INSERT INTO items(id,session_id,data) VALUES
   ('delivery:1','worker','{"kind":"assistant","text":"NOTE_A"}'),
   ('delivery:2','worker','{"kind":"thinking","text":"PRIVATE_THINKING"}'),
   ('delivery:3','worker','{"kind":"assistant","text":"PRIVATE_RETRACTED","retracted":true}'),
   ('current:1','worker','{"kind":"assistant","text":"PRIVATE_B"}');`);
  for (const [id, role] of [
    ["judge", "reviewer"],
    ["worker", "worker"],
  ])
    store.run(
      "INSERT INTO sessions(id,owner_id,data) VALUES(?,'owner',?)",
      id,
      JSON.stringify({
        id,
        agent: "opencode",
        ownerId: "owner",
        workspaceId: "workspace",
        nodeId: "node",
        profileId: "p",
        settings: { model: "model-b" },
        task: { title: "PRIVATE_B" },
        orchestration: {
          runId: "run",
          role,
          independentReview: role === "reviewer",
        },
      }),
    );
  const ctx = {
    store,
    opts: { reviewSide: side },
    get shell() {
      throw Error(
        "later application service accessed during route registration",
      );
    },
  };
  let rpc: any;
  try {
    registerOrchestrationRoutes(
      {
        route(r: any) {
          if (r.url.endsWith("/rpc")) rpc = r.handler;
        },
      } as any,
      ctx as any,
    );
  } catch (e) {
    db.close();
    throw e;
  }
  const ask = (
    question = "Which folder?",
    jobId = "review",
    raw = new EventEmitter(),
  ) =>
    rpc(
      {
        daisyPrincipal: { sessionId: "judge", jobId },
        body: {
          tool: "orchestrator_review_clarify",
          args: { taskId: "task", question },
        },
      },
      { raw },
    );
  return { db, store, ask };
}

test("review RPC loads without late services and answers from the pinned delivery during B", async () => {
  const seen: any[] = [];
  const { db, store, ask } = fixture({
    async respond(input) {
      seen.push(input);
      return { answer: "a.txt", via: "context" };
    },
  });
  try {
    await assert.rejects(ask("Which file?", "current"), {
      code: "orchestration_stale",
    });
    const [a, b] = await Promise.all([ask(), ask()]);
    assert.deepEqual(a, b);
    assert.deepEqual(await ask(), a);
    assert.equal(a.answer, "a.txt");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].profile.model, "at-delivery");
    assert.match(seen[0].prompt, /RECORDED_A/);
    assert.match(seen[0].prompt, /NOTE_A/);
    assert.doesNotMatch(seen[0].prompt, /PRIVATE_/);
    assert.doesNotMatch(JSON.stringify(seen[0]), /PRIVATE_|model-b/);
    assert.equal(store.one("SELECT count(*) n FROM jobs")?.n, 3);
    assert.equal(
      store.one("SELECT count(*) n FROM jobs WHERE status='running'")?.n,
      2,
    );
    assert.equal(
      store.one("SELECT status FROM orchestration_tasks")?.status,
      "reviewing",
    );
    assert.equal(
      store.one("SELECT count(*) n FROM orchestration_checks")?.n,
      0,
    );
    assert.equal(
      store.one("SELECT count(*) n FROM orchestration_clarifications")?.n,
      0,
    );
    await ask("Which directory?");
    assert.match(seen[1].prompt, /a.txt/);
    await ask("What did you verify?");
    assert.equal((await ask("One last detail?")).answered, true);
    assert.equal(seen.length, 4);
  } finally {
    db.close();
  }
});

test("review RPC refuses a late reply after the worker receipt or reviewer job is withdrawn", async () => {
  for (const id of ["delivery", "review"]) {
    let finish: any;
    const { db, store, ask } = fixture({
      respond: async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    try {
      const pending = ask();
      await new Promise((resolve) => setImmediate(resolve));
      store.run("UPDATE jobs SET cancel=1 WHERE id=?", id);
      finish({ answer: "obsolete", via: "context" });
      await assert.rejects(pending, { code: "orchestration_stale" });
      assert.equal(
        store.one("SELECT count(*) n FROM orchestration_side_answers")?.n,
        0,
      );
    } finally {
      db.close();
    }
  }
});

test("review RPC reuses successful replies only and retries an old timeout on demand", async () => {
  for (const kind of ["unsupported", "throws"]) {
    let calls = 0;
    const { db, store, ask } = fixture({
      async respond() {
        calls++;
        if (calls > 1) return { via: "context", answer: "a.txt" };
        if (kind === "throws") throw Error("PRIVATE_PROVIDER_DETAIL");
        return null;
      },
    });
    try {
      store.run(
        "INSERT INTO orchestration_side_answers(id,task_id,review_id,ready_id,assignment_id,question,answer,via,created) VALUES('old','task','r','ready','judge-a','Which folder?',NULL,'timeout',2)",
      );
      const failed = await ask();
      assert.equal(failed.answered, false);
      assert.equal(failed.reason, "unavailable");
      assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_/);
      assert.equal(calls, 1);
      const [ok, same] = await Promise.all([ask(), ask()]);
      assert.deepEqual(ok, same);
      assert.equal(ok.answer, "a.txt");
      assert.deepEqual(await ask(), ok);
      assert.equal(calls, 2);
      assert.equal(
        store.one("SELECT count(*) n FROM orchestration_side_answers")?.n,
        1,
      );
      assert.equal(
        store.one("SELECT status FROM orchestration_tasks")?.status,
        "reviewing",
      );
    } finally {
      db.close();
    }
  }
});

test("review RPC waits through slow reasoning and still cancels a withdrawn job", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  for (const withdraw of [false, true]) {
    let finish!: () => void, signal!: AbortSignal;
    const { db, store, ask } = fixture({
      async respond(_, s) {
        signal = s;
        return new Promise((resolve) => {
          finish = () => resolve({ via: "context", answer: "late but valid" });
        });
      },
    });
    try {
      const pending = ask();
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(360_000);
      const interrupted = signal.aborted;
      if (withdraw) store.run("UPDATE jobs SET cancel=1 WHERE id='review'");
      t.mock.timers.tick(1000);
      const cancelled = signal.aborted;
      finish();
      if (withdraw)
        await assert.rejects(pending, { code: "orchestration_stale" });
      else assert.equal((await pending).answer, "late but valid");
      assert.equal(interrupted, false);
      assert.equal(cancelled, withdraw);
      assert.equal(
        store.one("SELECT count(*) n FROM orchestration_side_answers")?.n,
        withdraw ? 0 : 1,
      );
    } finally {
      db.close();
    }
  }
});

test("review RPC releases a hung generation only when its last waiting tool disconnects", async () => {
  const one = new EventEmitter(),
    two = new EventEmitter();
  let finish!: () => void,
    signal!: AbortSignal,
    attempts = 0;
  const { db, store, ask } = fixture({
    async respond(_, s) {
      signal = s;
      attempts++;
      if (attempts > 1) return { via: "context", answer: "retried" };
      return new Promise((resolve) => {
        finish = () => resolve({ via: "context", answer: "discard" });
      });
    },
  });
  try {
    const a = ask("Which file?", "review", one);
    const b = ask("Which file?", "review", two);
    await new Promise((resolve) => setImmediate(resolve));
    one.emit("close");
    const cancelledEarly = signal.aborted;
    two.emit("close");
    const released = signal.aborted;
    finish();
    await Promise.allSettled([a, b]);
    assert.equal(cancelledEarly, false);
    assert.equal(released, true);
    assert.equal(
      store.one("SELECT count(*) n FROM orchestration_side_answers")?.n,
      0,
    );
    assert.equal((await ask("Which file?")).answer, "retried");
    assert.equal(attempts, 2);
  } finally {
    db.close();
  }
});

test("review RPC keeps the complete record and bounds only the context passed to a new question", async () => {
  let prompt = "";
  const { db, store, ask } = fixture({
    async respond(input) {
      prompt = input.prompt;
      return { via: "context", answer: "z".repeat(3400) };
    },
  });
  try {
    for (let n = 1; n <= 14; n++)
      assert.equal((await ask("Clarify item " + n + " please")).answered, true);
    assert.match(prompt, /Clarify item 13 please/);
    assert.doesNotMatch(prompt, /Clarify item 1 please/);
    assert.equal(
      store.one(
        "SELECT count(*) n FROM orchestration_side_answers WHERE answer IS NOT NULL",
      )?.n,
      14,
    );
    assert.equal((await ask("Clarify item 1 please")).answer.length, 3400);
  } finally {
    db.close();
  }
});
