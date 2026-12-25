import {
  chooseWorker,
  jsonList,
  NODE_SLOTS,
  overlaps,
  reserveRoster,
  activeClaims,
  holdRepairWrites,
  writeClaims,
  workerBusy,
  type WorkerPlan,
} from "./allocation.ts";
import {
  parkReview,
  resumeReviews,
  settledReadyId,
  probeConflict,
} from "./recovery.ts";
import { dependency, dependencyClaims } from "./dependencies.ts";
import type { Store } from "../store/index.ts";
import type { Session } from "../../../contracts/src/session.ts";

export const ORCHESTRATION_TERMINAL = new Set([
  "approved",
  "accepted",
  "delivered",
  "cancelled",
  "superseded",
]);
type Ports = {
  store: Store;
  launch(task: any, worker: any): void;
  review(task: any, actor: string): void;
  addReviewer(run: any): string;
  prepareReview(task: any): void;
  reviewFailed(task: any, reason: string): void;
  verifyDependencies(task: any, deps: any[]): boolean;
  worker(task: any, plan: WorkerPlan): any;
  decision(task: any, reason: string, detail: string): void;
  notify(task: any, failedAssignmentId?: string): void;
  inbox(): void;
};

/** Deterministic, persisted work allocation. No model, harness process or external side effect. */
export class OrchestrationScheduler {
  constructor(private p: Ports) {}

  private busy(session: string) {
    return workerBusy(this.p.store, session);
  }

  private wait(task: any, reason: string, detail?: string, decision = false) {
    const store = this.p.store;
    if (task.status === "queued" && task.dependency_gate)
      store.run(
        "UPDATE orchestration_tasks SET dependency_gate=NULL WHERE id=? AND status='queued'",
        task.id,
      );
    const value = detail?.slice(0, 240) || null;
    const notify = decision && task.notified_reason !== reason;
    if (task.wait_reason !== reason || task.wait_detail !== value || notify)
      store.run(
        "UPDATE orchestration_tasks SET wait_reason=?,wait_detail=?,notified_reason=? WHERE id=?",
        reason,
        value,
        decision ? reason : task.notified_reason,
        task.id,
      );
    if (notify) this.p.decision(task, reason, value || "");
  }

  private allocate(main: Session, task: any, dependencies: any[]) {
    const s = this.p.store;
    // Nested Store.atomic joins the outer transaction. One bad session or job
    // must not roll back unrelated work, leave an orphan or trigger a retry loop.
    s.run("SAVEPOINT worker_launch");
    try {
      const choice = chooseWorker(s, main, task);
      if ("wait" in choice) {
        this.wait(task, choice.wait, choice.detail, choice.decision);
      } else if ("prepare" in choice && !reserveRoster(s, task.run_id, true)) {
        this.wait(task, "retention", undefined, true);
      } else if (this.p.verifyDependencies(task, dependencies)) {
        if ("prepare" in choice) reserveRoster(s, task.run_id);
        const worker =
          "worker" in choice
            ? choice.worker
            : this.p.worker(task, choice.prepare);
        holdRepairWrites(s, task);
        this.p.launch(task, worker);
      }
      s.run("RELEASE worker_launch");
    } catch {
      s.run("ROLLBACK TO worker_launch");
      s.run("RELEASE worker_launch");
      s.run(
        "UPDATE orchestration_tasks SET status='failed', dependency_gate=NULL, updated=? WHERE id=?",
        Date.now(),
        task.id,
      );
      this.wait(
        { ...task, status: "failed" },
        "launch_failed",
        undefined,
        true,
      );
    }
  }

  // The worker can submit ready before its process and background writes
  // have actually stopped. Reconcile on every tick, also after a restart.
  private settleDelivery(task: any) {
    const s = this.p.store;
    if (this.busy(task.worker_session)) {
      this.wait(task, "worker_end");
      return;
    }
    const success = !!settledReadyId(s, task.id);
    if (success && task.review_enabled) {
      this.p.prepareReview(task);
      return;
    }
    const confirm = success && task.acceptance_mode === "main";
    const status = confirm ? "decision" : success ? "delivered" : "failed";
    const reason = confirm
      ? "main_decision"
      : success
        ? null
        : "delivery_interrupted";
    s.run(
      "UPDATE orchestration_tasks SET status=?,wait_reason=?,wait_detail=NULL,updated=? WHERE id=?",
      status,
      reason,
      Date.now(),
      task.id,
    );
    this.p.notify({ ...task, status, wait_reason: reason, wait_detail: null });
  }

  // An advisory never releases a reservation, cancels work or repeats side effects.
  private advisory(a: any, task: any) {
    const now = Date.now();
    const running = a.job_status === "running";
    let warning: string | undefined;
    if (
      now - a.created >= 90_000 &&
      (!a.last_seen ||
        now - a.last_seen >= 90_000 ||
        (running && a.lease_until > 0 && now - a.lease_until >= 90_000))
    ) {
      warning = "runner_offline";
    } else if (running && a.started && now - a.started >= 15 * 60_000) {
      // session_events(session_id,seq) supports a backwards lookup without loading payloads.
      const last = this.p.store.one(
        "SELECT created FROM events WHERE session_id=? AND type IN ('item','delta','input','output') ORDER BY seq DESC LIMIT 1",
        a.actor_session,
      );
      if (!last || now - last.created >= 15 * 60_000)
        warning = "activity_quiet";
    }
    if (warning) {
      this.wait(task, warning, undefined, true);
    } else if (running || task.wait_reason === "runner_offline") {
      if (task.wait_reason || task.notified_reason || task.wait_detail)
        this.p.store.run(
          "UPDATE orchestration_tasks SET wait_reason=?,wait_detail=NULL,notified_reason=NULL WHERE id=?",
          running ? null : "runner",
          task.id,
        );
    }
  }

  // Recovery after a wait must reacquire the same resource claims as dispatch.
  private conflict(run: any, task: any, inputs: string[]) {
    const s = this.p.store;
    const writes = writeClaims(task);
    const probing = probeConflict(s, run.workspace_id, writes);
    if (probing) return probing;
    const conflicts = activeClaims(s, run.workspace_id, task.id);
    return conflicts.find((t) => {
      // Only an inherited path can be a shared input. Explicit claims
      // are still exclusive, including ancestors of another task's input.
      const kept = (k: string) =>
        !t.frozen || (k !== "workspace" && !k.startsWith("path:"));
      const otherWrites = writeClaims(t).filter(kept);
      const otherInputs: string[] = t.dependency_gate
        ? JSON.parse(t.dependency_gate).resources.filter(kept)
        : [];
      if (
        overlaps(writes, [...otherWrites, ...otherInputs]) ||
        overlaps(inputs, otherWrites)
      )
        return true;
      if (
        !writes.some((k) => k.startsWith("path:")) ||
        !otherWrites.some((k) => k.startsWith("path:"))
      )
        return overlaps(inputs, otherInputs);
      // Keep devices, workspace-wide locks and named resources exclusive.
      return (
        overlaps(
          inputs.filter((k) => !k.startsWith("path:")),
          otherInputs,
        ) ||
        overlaps(
          inputs,
          otherInputs.filter((k) => !k.startsWith("path:")),
        )
      );
    });
  }

  // One queue across projects. Age eventually outweighs the stage bonus.
  private dispatchReviews() {
    const s = this.p.store,
      now = Date.now();
    const queue =
      s.all(`SELECT t.*,v.id review_id,v.round review_round,COALESCE(v.reviewer_session,CASE WHEN v.status='verdict' OR v.plan IS NOT NULL THEN r.reviewer_session END) pinned,v.status phase_status,
      COALESCE(v.updated,t.updated) waiting_since,
      EXISTS(SELECT 1 FROM orchestration_checks c WHERE c.review_id=v.id AND c.status IN ('failed','blocked')
             AND NOT EXISTS(SELECT 1 FROM orchestration_checks r WHERE r.replaces_id=c.id)) needs_fix,
      EXISTS(SELECT 1 FROM orchestration_tasks d,json_each(d.depends_on) dep
         WHERE d.run_id=t.run_id AND d.status='queued' AND dep.value=t.id) unlocks,
      (SELECT COUNT(*) FROM orchestration_reviews b JOIN orchestration_tasks y ON y.id=b.task_id
         WHERE y.run_id=t.run_id AND b.status='checking') checking
      FROM orchestration_tasks t JOIN orchestration_runs r ON r.id=t.run_id
      LEFT JOIN orchestration_reviews v ON v.task_id=t.id AND v.attempt=t.attempt AND v.status IN ('planning','verdict')
      WHERE r.status='active' AND r.scheduling='automatic' AND t.status='ready' AND t.review_enabled=1
      AND (t.review_level='legacy' OR v.id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM orchestration_assignments a WHERE a.task_id=t.id AND a.role='reviewer'
        AND a.attempt=t.attempt AND a.status IN ('queued','running'))`);
    if (!queue.length) return;
    const rank = (t: any) =>
      (t.phase_status === "verdict"
        ? t.needs_fix
          ? 3
          : 4
        : t.unlocks
          ? 2
          : t.repair_count
            ? 1
            : 0) + Math.floor((now - t.waiting_since) / 120000);
    queue.sort(
      (a, b) =>
        rank(b) - rank(a) ||
        b.priority - a.priority ||
        a.waiting_since - b.waiting_since ||
        a.id.localeCompare(b.id),
    );
    // First offer each project a slot before giving a project an extra plan.
    const served = new Set<string>();
    for (const phase of [0, 1])
      for (const task of queue) {
        if (
          phase === 0 &&
          served.has(task.run_id) &&
          task.phase_status !== "verdict"
        ) {
          task.deferred = true;
          continue;
        }
        if (phase === 1 && !task.deferred) continue;
        const run = s.one(
          "SELECT * FROM orchestration_runs WHERE id=?",
          task.run_id,
        );
        const main = s.session(run.main_session);
        if (!main || main.archived || main.deleting) continue;
        const legacy = task.review_level === "legacy";
        if (legacy && this.busy(task.worker_session)) {
          this.wait(task, "worker_end");
          continue;
        }
        const cap = run.review_cooldown > now ? 1 : run.review_parallelism;
        const pool = [run.reviewer_session, ...jsonList(run.review_pool)];
        const roster = [...pool, run.second_reviewer].filter(Boolean);
        const used = roster.filter((id) => this.busy(id)).length;
        if (used >= cap) continue;
        const load = s.one(
          `SELECT COUNT(DISTINCT j.session_id) jobs,
        COUNT(DISTINCT CASE WHEN json_extract(x.data,'$.orchestration.role')='reviewer' THEN x.id END) reviewers,
        COUNT(DISTINCT CASE WHEN json_extract(x.data,'$.orchestration.role')='worker' THEN x.id END) workers
        FROM jobs j JOIN sessions x ON x.id=j.session_id WHERE j.node_id=? AND j.status IN ('pending','queued','running','appended')`,
          main.nodeId,
        );
        if (
          load.reviewers >= Math.max(2, cap) ||
          load.workers + load.reviewers >= NODE_SLOTS + 1 ||
          load.jobs >= NODE_SLOTS + 1 + Number(this.busy(run.main_session))
        )
          continue;
        let actor =
          task.review_round === 2
            ? run.second_reviewer
            : (task.pinned ?? run.reviewer_session);
        const usable = (id: string) => {
          const member = id && s.session(id);
          return (
            member && !member.archived && !member.deleting && !this.busy(id)
          );
        };
        // Keep a free session for the returning verdict when the primary has
        // background checks. If all extras are occupied, the slot is reusable.
        const primaryChecking =
          task.checking &&
          !task.pinned &&
          task.review_round !== 2 &&
          !legacy &&
          cap > 1 &&
          s.one(
            "SELECT 1 FROM orchestration_reviews v JOIN orchestration_tasks t ON t.id=v.task_id WHERE t.run_id=? AND v.status='checking' AND v.round=1 AND COALESCE(v.reviewer_session,?)=? LIMIT 1",
            run.id,
            run.reviewer_session,
            run.reviewer_session,
          );
        const extra = pool.slice(1, cap).find(usable);
        if (
          !usable(actor) ||
          (primaryChecking && (extra || pool.length < cap))
        ) {
          if (legacy || task.review_round === 2 || task.pinned || cap < 2)
            continue;
          const demand =
            task.checking ||
            now - task.waiting_since >= 30000 ||
            queue.some(
              (x) => x.run_id === run.id && x.id !== task.id && x.phase_status,
            );
          if (!demand) continue;
          actor = extra;
          if (!actor && pool.length >= cap) continue;
        }
        s.run("SAVEPOINT reviewer_launch");
        try {
          this.p.review(task, actor || this.p.addReviewer(run));
          s.run("RELEASE reviewer_launch");
          served.add(run.id);
        } catch {
          s.run("ROLLBACK TO reviewer_launch");
          s.run("RELEASE reviewer_launch");
          s.run(
            "UPDATE orchestration_runs SET review_cooldown=? WHERE id=?",
            now + 600000,
            run.id,
          );
          if (task.review_policy === "adaptive" && task.review_id) {
            this.p.reviewFailed(task, "launch_failed");
            parkReview(s, task.id, "launch_failed", undefined, this.p.notify, {
              phase: { id: task.review_id, status: task.phase_status },
            });
          } else this.wait(task, "launch_failed", undefined, true);
        }
      }
  }

  /** Reconcile Runner facts; a completed turn without a report is not a completed task. */
  tick() {
    const s = this.p.store;
    s.atomic(() => {
      for (const a of s.all(`SELECT a.*,j.status job_status,j.cancel,j.lease_until,n.last_seen FROM orchestration_assignments a
        LEFT JOIN jobs j ON j.id=a.job_id LEFT JOIN nodes n ON n.id=j.node_id WHERE a.status IN ('queued','running')`)) {
        const task = s.one(
          "SELECT * FROM orchestration_tasks WHERE id=?",
          a.task_id,
        );
        if (!task) continue;
        if (ORCHESTRATION_TERMINAL.has(task.status)) {
          if (["queued", "pending"].includes(a.job_status))
            s.run(
              "UPDATE jobs SET status='interrupted',cancel=1 WHERE id=?",
              a.job_id,
            );
          else if (["running", "appended"].includes(a.job_status))
            s.run("UPDATE jobs SET cancel=1 WHERE id=?", a.job_id);
          // Running work retains its reservation until the Runner settles it.
          if (
            ["running", "appended"].includes(a.job_status) ||
            s.one(
              "SELECT 1 FROM live_sessions WHERE session_id=? AND (json_extract(data,'$.busy')=1 OR json_array_length(json_extract(data,'$.pending'))>0)",
              a.actor_session,
            )
          ) {
            this.wait(task, "stopping");
            continue;
          }
          s.run(
            "UPDATE orchestration_assignments SET status='ended',ended=? WHERE id=?",
            Date.now(),
            a.id,
          );
          s.run(
            "UPDATE orchestration_tasks SET wait_reason=NULL WHERE id=?",
            task.id,
          );
        } else if (a.job_status === "running" && !a.cancel) {
          s.run(
            "UPDATE orchestration_assignments SET status='running',started=COALESCE(started,?) WHERE id=?",
            Date.now(),
            a.id,
          );
          s.run(
            "UPDATE orchestration_tasks SET status=? WHERE id=?",
            a.role === "worker" ? "running" : "reviewing",
            task.id,
          );
          this.advisory(a, task);
        } else if (["queued", "pending", "appended"].includes(a.job_status)) {
          if (!a.cancel) this.advisory(a, task);
        } else if (a.job_status !== "running") {
          const reason = a.report_error ? "report_rejected" : "missing_report";
          const adaptive =
            a.role === "reviewer" &&
            a.review_id &&
            task.review_policy === "adaptive";
          const phase =
            adaptive && !a.cancel && a.job_status
              ? s.one(
                  `SELECT id,status FROM orchestration_reviews
                 WHERE id=? AND task_id=? AND attempt=? AND ready_id=? AND status IN ('planning','verdict')
                   AND submission IS NULL AND verdict_id IS NULL`,
                  a.review_id,
                  task.id,
                  task.attempt,
                  a.ready_report_id,
                )
              : undefined;
          if (a.review_id) {
            this.p.reviewFailed(task, reason);
            const error = s.one(
              "SELECT json_extract(data,'$.text') data FROM events WHERE session_id=? AND type='item' AND json_extract(data,'$.id')=? AND json_extract(data,'$.kind')='notice' ORDER BY seq DESC LIMIT 1",
              a.actor_session,
              a.job_id + ":turn-end",
            );
            if (
              /rate.?limit|quota|too many requests|\b429\b|额度|限流/i.test(
                error?.data ?? "",
              )
            )
              s.run(
                "UPDATE orchestration_runs SET review_cooldown=? WHERE id=?",
                Date.now() + 600000,
                task.run_id,
              );
          }
          s.run(
            "UPDATE orchestration_assignments SET status='ended',ended=? WHERE id=?",
            Date.now(),
            a.id,
          );
          if (adaptive) {
            parkReview(
              s,
              task.id,
              reason,
              undefined,
              (t) => this.p.notify(t, a.id),
              { phase },
            );
            continue;
          }
          s.run(
            "UPDATE orchestration_tasks SET status='failed',wait_reason=?,updated=? WHERE id=?",
            reason,
            Date.now(),
            task.id,
          );
          this.p.notify(
            { ...task, status: "failed", wait_reason: reason },
            a.id,
          );
        }
      }
      const runs=s.all("SELECT * FROM orchestration_runs WHERE status='active' AND scheduling='automatic' ORDER BY created");
      for (const run of runs) {
        const main = s.session(run.main_session);
        if (!main || main.archived || main.deleting) continue;
        for (const task of s.all(
          "SELECT * FROM orchestration_tasks WHERE run_id=? AND status='ready' AND review_enabled=0",
          run.id,
        ))
          this.settleDelivery(task);
        resumeReviews(
          s,
          run,
          (task) =>
            !!this.conflict(
              run,
              task,
              task.dependency_gate
                ? JSON.parse(task.dependency_gate).resources
                : [],
            ),
          this.p.notify,
        );
        // Reserve snapshot work before looking for a reviewer. I/O runs outside this transaction.
        for (const task of s.all(
          `SELECT t.*, (SELECT v.digest FROM orchestration_reviews v
              WHERE v.task_id=t.id AND v.attempt=t.attempt AND v.ready_id=(
                SELECT p.id FROM orchestration_reports p WHERE p.task_id=t.id
                  AND p.attempt=t.attempt AND p.status='ready' ORDER BY p.rowid DESC LIMIT 1)
              ORDER BY v.rowid DESC LIMIT 1) sealed_digest
            FROM orchestration_tasks t WHERE t.run_id=? AND t.status='ready' AND t.review_enabled=1
            AND t.review_level<>'legacy' AND NOT EXISTS (SELECT 1 FROM orchestration_reviews v
            WHERE v.task_id=t.id AND v.attempt=t.attempt AND v.status IN ('freezing','planning','checking','verdict','validating'))`,
          run.id,
        )) {
          // Wait for writes before the initial freeze only. A retry or second
          // review compares the sealed bytes even if the worker has a new job.
          if (!task.sealed_digest && task.review_policy === "adaptive")
            this.settleDelivery(task);
          else if (!task.sealed_digest && this.busy(task.worker_session))
            this.wait(task, "worker_end");
          else this.p.prepareReview(task);
        }
      }
      this.dispatchReviews();
      for (const run of runs){
        const main=s.session(run.main_session);
        if(!main||main.archived||main.deleting)continue;
        for (const task of s.all(
          `SELECT t.* FROM orchestration_tasks t WHERE t.run_id=? AND t.status='queued'
          AND NOT EXISTS(SELECT 1 FROM orchestration_assignments a WHERE a.task_id=t.id AND a.status IN ('queued','running'))
          ORDER BY (t.priority + MAX(0,(? - t.created)/300000)) DESC,t.created,t.id`,
          run.id,
          Date.now(),
        )) {
          const dependencies = jsonList(task.depends_on).map((key) =>
            dependency(s, task, key),
          );
          const waiting = dependencies.findIndex((d) => !d?.available);
          if (waiting >= 0) {
            this.wait(task, "dependency", dependencies[waiting]?.title);
            continue;
          }
          const inputs = dependencyClaims(task, dependencies);
          const conflict = this.conflict(run, task, inputs);
          if (conflict) {
            this.wait(
              task,
              "resource",
              conflict.run_id === run.id ? conflict.title : undefined,
            );
            continue;
          }
          // The node's six worker reservations leave headroom for a main and a reviewer within the existing eight-slot Runner budget.
          const active = s.one(
            `SELECT count(*) n FROM (
            SELECT a.actor_session FROM orchestration_assignments a JOIN sessions x ON x.id=a.actor_session
              WHERE a.role='worker' AND a.status IN ('queued','running') AND json_extract(x.data,'$.nodeId')=?
            UNION SELECT j.session_id FROM jobs j JOIN sessions x ON x.id=j.session_id
              WHERE json_extract(x.data,'$.nodeId')=? AND json_extract(x.data,'$.orchestration.role')='worker'
                AND j.status IN ('queued','pending','running','appended')
            UNION SELECT l.session_id FROM live_sessions l JOIN sessions x ON x.id=l.session_id
              WHERE json_extract(x.data,'$.nodeId')=? AND json_extract(x.data,'$.orchestration.role')='worker'
                AND (json_extract(l.data,'$.busy')=1 OR json_array_length(json_extract(l.data,'$.pending'))>0)
          )`,
            main.nodeId,
            main.nodeId,
            main.nodeId,
          ).n;
          const reviewerCount = s.one(
            `SELECT COUNT(DISTINCT x.id) n FROM jobs j JOIN sessions x ON x.id=j.session_id
            WHERE j.node_id=? AND json_extract(x.data,'$.orchestration.role')='reviewer' AND j.status IN ('queued','pending','running','appended')`,
            main.nodeId,
          ).n;
          if (active >= NODE_SLOTS - Math.max(0, reviewerCount - 1)) {
            this.wait(task, "capacity");
            continue;
          }
          this.allocate(main, task, dependencies);
        }
      }
      this.p.inbox();
    });
  }
}
