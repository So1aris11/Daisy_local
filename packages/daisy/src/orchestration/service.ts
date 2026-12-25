import { referenceSummaries, requestReviewRetry } from "./recovery.ts";
import { id } from "../store/index.ts";
import { LocalizedError } from "../app/errors.ts";
import { ownerUser } from "../access/owner.ts";
import { traceForNewTurn } from "../observe/trace.ts";
import { ownerT } from "../platform/language.ts";
import type { Store } from "../store/index.ts";
import type { EventBus } from "../app/events.ts";
import type { SessionHelpers } from "../app/sessions.ts";
import type { User } from "../../../contracts/src/index.ts";
import type { MessageKey } from "../../../contracts/src/i18n.ts";
import {
  orchestrationReadOnly,
  supportsOrchestration,
} from "../../../contracts/src/orchestration-capabilities.ts";
import { checkOrchestrationFile } from "./file-check.ts";
import { orchestrationItem, orchestrationOrigin } from "./item-origin.ts";
import type { Item, ItemOrigin } from "../../../contracts/src/items.ts";
import { OrchestrationScheduler, ORCHESTRATION_TERMINAL } from "./scheduler.ts";
import {
  chooseWorker,
  jsonList,
  reserveRoster,
  resourceKey,
  workerBusy,
  workerPolicy,
  workerWorkspaceMode,
  type WorkerPlan,
} from "./allocation.ts";
import { sessionFeatures } from "../sessions/features.ts";
import { dependency, outputContext } from "./dependencies.ts";
import { decide, decisionView } from "./main-decisions.ts";
import { IndependentReview } from "./independent-review.ts";
import { independentReview, isReviewTool } from "../tools/review-guard.ts";
import type { OrchestrationReviewLevel } from "../../../contracts/src/api/orchestration.ts";
import { ReviewQuestions, type ReviewSide } from "./review-side.ts";

type Ctx = {
  reviewSide?: ReviewSide;
  store: Store;
  createSession: SessionHelpers["createSession"];
  broadcast: EventBus["broadcast"];
};

function fail(status: number, code: string, key: MessageKey): never {
  throw new LocalizedError(status, code, key);
}

// Keep extra acceptance constraints on legacy orders. Suppress only an exact
// duplicate of the structured criteria (including a numbered copy).
function workScope(task: any, reviewer: boolean) {
  const t = ownerT();
  const criteria: string[] = task.review_criteria
    ? JSON.parse(task.review_criteria)
    : [];
  const acceptance = task.acceptance.trim();
  const repeated =
    criteria.includes(acceptance) ||
    criteria.join("\n") === acceptance ||
    criteria.map((c, i) => i + 1 + ". " + c).join("\n") === acceptance;
  const uniqueCriteria = criteria.filter((c) => c !== acceptance);
  const criteriaText =
    repeated && !criteria.includes(acceptance)
      ? ""
      : uniqueCriteria.map((c, n) => String(n + 1) + ". " + c).join("\n");
  return [
    ...(task.phase ? [t.dynamic("server-review.phase." + task.phase)] : []),
    ...(task.standard_review
      ? [
          t("server-review.standardScope", {
            prompt: task.prompt,
            acceptance,
            criteria: criteriaText,
          }),
          ...(task.review_brief && task.review_brief !== task.prompt
            ? [t("server-review.brief", { brief: task.review_brief })]
            : []),
          ...(!reviewer && task.optional_checks
            ? [t("server-review.optional", { checks: task.optional_checks })]
            : []),
        ]
      : !reviewer || task.review_level !== "legacy"
        ? [
            t("server-orchestration.taskPrompt", {
              prompt:
                reviewer && task.review_brief ? task.review_brief : task.prompt,
            }),
          ]
        : []),
    ...(!task.standard_review &&
    !reviewer &&
    task.review_brief &&
    task.review_brief !== task.prompt
      ? [t("server-review.brief", { brief: task.review_brief })]
      : []),
    ...(!task.standard_review &&
    !repeated &&
    (task.review_enabled || criteria.length)
      ? [t("server-orchestration.acceptance", { acceptance })]
      : []),
    ...(!task.standard_review && !reviewer && task.optional_checks
      ? [t("server-review.optional", { checks: task.optional_checks })]
      : []),
  ];
}

function sameWorktree(a: string, b: string) {
  const normalize = (value: string) =>
    value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalize(a) === normalize(b);
}

export class OrchestrationService {
  private reviews: IndependentReview;
  private questions: ReviewQuestions;
  constructor(private ctx: Ctx) {
    this.questions = new ReviewQuestions(ctx.store, ctx.reviewSide);
    this.reviews = new IndependentReview(
      ctx.store,
      (task) => this.notify(task),
      () => this.tick(),
    );
  }
  pumpReviews() {
    return this.reviews.pump();
  }
  drainReviews() {
    return this.reviews.drain();
  }
  // Only the owner route may change the default. Never reclassify a
  // reserved order, an attempt waiting for repair, or an existing delivery.
  setReviewEnabled(
    runId: string,
    enabled: boolean | undefined,
    applyToUnstarted = false,
  ) {
    this.ctx.store.atomic(() => {
      const run = this.run(runId);
      if (run.scheduling !== "automatic" || typeof enabled !== "boolean")
        fail(400, "orchestration_state", "server-orchestration.state");
      const now = Date.now();
      this.ctx.store.run(
        "UPDATE orchestration_runs SET review_enabled=?,updated=? WHERE id=?",
        Number(enabled),
        now,
        runId,
      );
      if (applyToUnstarted)
        this.ctx.store.run(
          `UPDATE orchestration_tasks SET review_enabled=?,updated=?
           WHERE run_id=? AND status IN ('pending','queued') AND attempt=0
           AND review_enabled<>? AND NOT EXISTS(
             SELECT 1 FROM orchestration_assignments a WHERE a.task_id=orchestration_tasks.id)`,
          Number(enabled),
          now,
          runId,
          Number(enabled),
        );
      this.ctx.store.audit(
        this.session(run.main_session).ownerId,
        "orchestration.review.toggle",
        JSON.stringify({ runId, enabled, applyToUnstarted }),
      );
    });
    return this.view(runId);
  }

  private newReviewer(run: any, slot?: number) {
    const runId = run.id;
    const first = this.session(run.reviewer_session);
    return this.ctx.createSession(
      ownerUser(),
      {
        title: slot
          ? ownerT()("server-review.poolTitle", { slot })
          : ownerT()("server-review.second"),
        agent: first.agent,
        workspaceId: run.workspace_id,
        workspaceMode: first.workspaceMode || "shared",
        profileId: first.profileId,
      },
      {
        orchestration: {
          runId,
          role: "reviewer",
          scheduling: "automatic",
          independentReview: true,
        },
        settings: {
          model: first.settings?.model,
          reasoningEffort: first.settings?.reasoningEffort,
          reviewVerification: first.settings?.reviewVerification || "auto",
        },
      },
    );
  }
  private addReviewer(run: any) {
    const pool = jsonList(run.review_pool);
    const reviewer = this.newReviewer(run, pool.length + 2);
    pool.push(reviewer.id);
    run.review_pool = JSON.stringify(pool);
    this.ctx.store.run(
      "UPDATE orchestration_runs SET review_pool=? WHERE id=?",
      run.review_pool,
      run.id,
    );
    return reviewer.id;
  }
  setReviewShare(runId: string, value: unknown) {
    this.ctx.store.atomic(() => {
      const run = this.run(runId);
      this.reviews.share(run, value);
      this.ctx.store.audit(
        this.session(run.main_session).ownerId,
        "orchestration.review.share",
        JSON.stringify({
          runId,
          name: (value as any).name,
          revoke: (value as any).revoke === true,
        }),
      );
    });
    return this.view(runId);
  }

  setReviewPolicy(
    runId: string,
    level: unknown,
    min: unknown,
    cross?: boolean,
    parallelism?: number,
    policy?: "classic" | "adaptive" | "standard",
  ) {
    this.ctx.store.atomic(() => {
      const run = this.run(runId);
      this.reviews.policy(run, level, min);
      const standard =
        (policy === "standard" ||
          (policy === undefined && !!run.standard_review)) &&
        level !== "legacy" &&
        level !== "L3" &&
        min === "L1";
      this.ctx.store.run(
        "UPDATE orchestration_runs SET review_policy=?,standard_review=? WHERE id=?",
        level === "legacy"
          ? "classic"
          : policy === "standard"
            ? "adaptive"
            : (policy ?? run.review_policy),
        Number(standard),
        run.id,
      );
      if (parallelism !== undefined) {
        if (![1, 2, 3].includes(parallelism))
          fail(409, "orchestration_state", "server-orchestration.state");
        this.ctx.store.run(
          "UPDATE orchestration_runs SET review_parallelism=? WHERE id=?",
          parallelism,
          run.id,
        );
      }
      const enable = level !== "legacy" && (cross ?? !!run.cross_review);
      if (enable && !run.second_reviewer) {
        const second = this.newReviewer(run);
        this.ctx.store.run(
          "UPDATE orchestration_runs SET second_reviewer=? WHERE id=?",
          second.id,
          runId,
        );
      }
      this.ctx.store.run(
        "UPDATE orchestration_runs SET cross_review=? WHERE id=?",
        enable ? 1 : 0,
        runId,
      );
    });
    return this.view(runId);
  }

  tick() {
    this.refreshLifecycle();
    new OrchestrationScheduler({
      store: this.ctx.store,
      launch: (task, worker) => this.launch(task.id, worker),
      review: (task, actor) => this.startReview(task.id, actor),
      addReviewer: (run) => this.addReviewer(run),
      prepareReview: (task) => this.reviews.prepare(task),
      reviewFailed: (task, reason) => this.reviews.fail(task, reason),
      verifyDependencies: (task, deps) => this.reviews.dependencies(task, deps),
      worker: (task, plan) =>
        this.ensureWorker(
          task.run_id,
          {
            ...plan,
            agent: task.agent,
            profileId: task.profile_id,
          },
          plan,
        ),
      decision: (task, reason, detail) => {
        const t = ownerT();
        const text = t("server-orchestration.scheduler.decision", {
          taskId: task.id,
          title: task.title.slice(0, 160),
          action: t.dynamic("ui-orchestration.wait." + reason),
          detail,
        });
        this.queueUpdate(this.run(task.run_id), text);
      },
      notify: (task, failedAssignmentId) =>
        this.notify(task, failedAssignmentId),
      inbox: () => this.deliverInbox(),
    }).tick();
    this.refreshLifecycle();
  }

  /** A project's coordinator stays available even when its task pool is empty. */
  private hasWork(runId: string) {
    return !!this.ctx.store.one(
      `WITH members AS (
        SELECT reviewer_session session_id FROM orchestration_runs WHERE id=?
        UNION SELECT second_reviewer FROM orchestration_runs WHERE id=?
        UNION SELECT value FROM orchestration_runs r,json_each(r.review_pool) WHERE r.id=?
        UNION SELECT session_id FROM orchestration_workers WHERE run_id=?
        UNION SELECT worker_session FROM orchestration_tasks WHERE run_id=? AND worker_session IS NOT NULL
      )
      SELECT 1 FROM orchestration_tasks WHERE run_id=? AND status NOT IN ('approved','accepted','delivered','cancelled','superseded')
      UNION ALL SELECT 1 FROM orchestration_assignments a JOIN orchestration_tasks t ON t.id=a.task_id
        WHERE t.run_id=? AND a.status IN ('queued','running')
      UNION ALL SELECT 1 FROM jobs WHERE session_id IN (SELECT session_id FROM members)
        AND status IN ('pending','queued','running','appended')
      UNION ALL SELECT 1 FROM live_sessions WHERE session_id IN (SELECT session_id FROM members)
        AND (json_extract(data,'$.busy')=1 OR json_array_length(json_extract(data,'$.pending'))>0)
      LIMIT 1`,
      runId,
      runId,
      runId,
      runId,
      runId,
      runId,
      runId,
    );
  }

  private refreshLifecycle(onlyRunId?: string) {
    for (const run of this.ctx.store.all(
      "SELECT id,status FROM orchestration_runs WHERE status IN ('active','idle','completed') AND (? IS NULL OR id=?)",
      onlyRunId || null,
      onlyRunId || null,
    )) {
      const status = this.hasWork(run.id) ? "active" : "idle";
      if (status !== run.status)
        this.ctx.store.run(
          "UPDATE orchestration_runs SET status=?,updated=? WHERE id=?",
          status,
          Date.now(),
          run.id,
        );
    }
  }

  private automatic(runId: string) {
    return this.run(runId).scheduling === "automatic";
  }

  private checkedList(value: unknown): string[] {
    if (value === undefined) return [];
    if (
      !Array.isArray(value) ||
      value.length > 50 ||
      value.some((x) => typeof x !== "string" || !x.trim() || x.length > 200)
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    return [...new Set(value as string[])];
  }

  private taskView(taskId: string, full = false) {
    const {
      review_recovery,
      dependency_recovery,
      repair_signature,
      review_output_version,
      main_releases,
      output_dependencies,
      review_outputs,
      ...task
    } = this.task(taskId);
    const latest =
      task.review_policy === "adaptive" ? this.reviews.latest(task) : undefined;
    return {
      ...task,
      ...decisionView(this.ctx.store, task, full),
      released_dependencies: Object.keys(JSON.parse(main_releases)).filter(
        (key) =>
          dependency(
            this.ctx.store,
            { ...task, main_releases, output_dependencies },
            key,
          )?.handoff,
      ),
      output_dependencies: JSON.parse(output_dependencies || "{}"),
      review_outputs: JSON.parse(review_outputs || "[]"),
      review_clarifications: latest
        ? this.reviews.dialog(task.id, latest.ready_id)
        : [],
      review_gaps: JSON.parse(latest?.gaps || "[]"),
      review_retry_count: JSON.parse(review_recovery || "{}").retries ?? 0,
      review_retry_at: review_recovery
        ? (JSON.parse(review_recovery).next ?? null)
        : null,
      review_enabled: !!task.review_enabled,
      review_policy: task.standard_review ? "standard" : task.review_policy,
      ...(task.standard_review
        ? { criteria: JSON.parse(task.review_criteria || "[]") }
        : {}),
      ...(task.review_level !== "legacy"
        ? { reviews: this.reviews.history(taskId, full) }
        : {}),
      assignments: this.ctx.store.all(
        "SELECT * FROM orchestration_assignments WHERE task_id=? ORDER BY created,rowid",
        taskId,
      ),
    };
  }

  private inbox(actorId: string, args: any, acknowledge = false) {
    const actor = this.session(actorId);
    const runId = actor.orchestration?.runId;
    if (!runId) fail(403, "orchestration_role", "server-orchestration.role");
    const isMain = this.run(runId).main_session === actorId;
    const active = this.ctx.store.one(
      "SELECT * FROM orchestration_assignments WHERE actor_session=? AND status IN ('queued','running')",
      actorId,
    );
    if (acknowledge) {
      if (
        !isMain &&
        this.automatic(runId) &&
        !String(args.assignmentId || "").trim()
      )
        fail(
          400,
          "orchestration_assignment_required",
          "server-orchestration.scheduler.assignmentRequired",
        );
      const a = this.ctx.store.one(
        "SELECT * FROM orchestration_assignments WHERE id=? AND actor_session=? AND status IN ('queued','running')",
        String(args.assignmentId || ""),
        actorId,
      );
      const run = this.run(runId);
      if (!a && run.main_session !== actorId)
        fail(
          409,
          "orchestration_stale",
          "server-orchestration.scheduler.stale",
        );
      const ids = this.checkedList(args.messageIds);
      for (const messageId of ids) {
        const m = this.ctx.store.one(
          "SELECT * FROM orchestration_messages WHERE id=? AND recipient_session=? AND run_id=?",
          messageId,
          actorId,
          runId,
        );
        if (
          !m ||
          (m.task_id &&
            m.task_id !== a?.task_id &&
            run.main_session !== actorId)
        )
          fail(403, "orchestration_role", "server-orchestration.role");
        this.ctx.store.run(
          "UPDATE orchestration_messages SET read_at=COALESCE(read_at,?) WHERE id=?",
          Date.now(),
          messageId,
        );
        if (
          m.delivery_input &&
          !this.ctx.store.one(
            "SELECT 1 FROM orchestration_messages WHERE delivery_input=? AND read_at IS NULL LIMIT 1",
            m.delivery_input,
          )
        )
          this.ctx.store.run(
            "UPDATE live_inputs SET status='cancelled' WHERE id=? AND status='queued'",
            m.delivery_input,
          );
      }
    }
    const taskId = active?.task_id || actor.orchestration?.taskId;
    const messages = this.ctx.store.all(
      `SELECT * FROM orchestration_messages WHERE recipient_session=? AND run_id=? AND read_at IS NULL
      AND kind<>'status' AND (?=1 OR task_id=? OR (task_id IS NULL AND ?=1)) ORDER BY created,rowid LIMIT 50`,
      actorId,
      runId,
      isMain ? 1 : 0,
      taskId || "",
      args.history === true || !this.automatic(runId) ? 1 : 0,
    );
    const offset =
      Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    return messages
      .filter((m: any) => !args.messageId || m.id === args.messageId)
      .map((m: any) => ({
        ...m,
        body: m.body.slice(
          args.messageId ? offset : 0,
          (args.messageId ? offset : 0) + 1200,
        ),
        chars: m.body.length,
        nextOffset:
          (args.messageId ? offset : 0) + 1200 < m.body.length
            ? (args.messageId ? offset : 0) + 1200
            : null,
      }));
  }

  private cancelTask(taskId: string, args: any) {
    const task = this.task(taskId);
    if (
      !this.automatic(task.run_id) ||
      this.run(task.run_id).status !== "active" ||
      ORCHESTRATION_TERMINAL.has(task.status)
    )
      fail(409, "orchestration_state", "server-orchestration.state");
    if (!String(args.reason || "").trim())
      fail(400, "orchestration_state", "server-orchestration.state");
    const replacement = args.supersededBy
      ? this.task(String(args.supersededBy))
      : null;
    const depends = (id: string, visited = new Set<string>()): boolean => {
      if (id === taskId) return true;
      if (visited.has(id)) return false;
      visited.add(id);
      return jsonList(this.task(id).depends_on).some((d) =>
        depends(d, visited),
      );
    };
    if (
      replacement &&
      (replacement.run_id !== task.run_id ||
        ["cancelled", "superseded"].includes(replacement.status) ||
        depends(replacement.id))
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    this.ctx.store.run(
      "UPDATE orchestration_tasks SET status=?,superseded_by=?,wait_reason=NULL,wait_detail=NULL,updated=? WHERE id=?",
      replacement ? "superseded" : "cancelled",
      replacement?.id || null,
      Date.now(),
      taskId,
    );
    this.reviews.cancel(task.id);
    this.ctx.store.audit(
      this.session(this.run(task.run_id).main_session).ownerId,
      "orchestration.task.cancel",
      JSON.stringify({
        taskId,
        reason: String(args.reason || "").slice(0, 1000),
      }),
    );
    return this.taskView(taskId);
  }

  private notify(task: any, failedAssignmentId?: string) {
    const run = this.run(task.run_id);
    // A failed submission has no report. Never borrow a prior verdict from
    // another assignment of the same delivery, including a review retry.
    const failed = failedAssignmentId
      ? this.ctx.store.one(
          `SELECT id,actor_session,report_error FROM orchestration_assignments
           WHERE id=? AND task_id=? AND attempt=? AND status='ended' AND report_id IS NULL`,
          failedAssignmentId,
          task.id,
          task.attempt,
        )
      : null;
    const direct = task.review_enabled === 0;
    const interrupted = task.wait_reason === "delivery_interrupted";
    const reviewFailure =
      !direct &&
      !failed &&
      task.review_level !== "legacy" &&
      ["failed", "review_wait"].includes(task.status)
        ? this.reviews.latest(task)
        : null;
    const latest =
      task.status === "decision"
        ? this.ctx.store.one(
            "SELECT * FROM orchestration_reports WHERE task_id=? AND attempt=? AND status IN ('approved','rejected','ready') ORDER BY rowid DESC LIMIT 1",
            task.id,
            task.attempt,
          )
        : failed
          ? null
          : reviewFailure
            ? this.ctx.store.one(
                "SELECT * FROM orchestration_reports WHERE id=? AND status='blocked'",
                reviewFailure.verdict_id ?? null,
              )
            : this.ctx.store.one(
                "SELECT * FROM orchestration_reports WHERE task_id=? AND status=? AND attempt=? ORDER BY created DESC,rowid DESC LIMIT 1",
                task.id,
                task.status === "delivered"
                  ? "ready"
                  : task.status === "queued"
                    ? "rejected"
                    : task.status,
                task.attempt,
              );
    const t = ownerT();
    const failureSummary = interrupted
      ? t("server-orchestration.scheduler.interrupted")
      : !failed
        ? null
        : !failed.report_error
          ? t("server-orchestration.scheduler.missingReport")
          : t("server-orchestration.scheduler.reportRejected", {
              reason: t.dynamic(
                "ui-orchestration.reportError." + failed.report_error,
              ),
            });
    const notice = failureSummary
      ? t("server-orchestration.scheduler.failureNotification", {
          taskId: task.id,
          title: task.title,
          summary: failureSummary,
        })
      : t("server-orchestration.scheduler.notification", {
          taskId: task.id,
          title: task.title,
          status: task.status,
          summary: String(
            latest?.summary || task.wait_detail || task.wait_reason || "",
          ).slice(0, 600),
          reportId: latest?.id || "",
        });
    const text = task.repairAdvisory
      ? notice + "\n" + t("server-review.repeatAdvice")
      : task.status === "decision" ||
          (task.standard_review && task.wait_reason === "review_blocked")
        ? notice +
          "\n" +
          t("server-review.decisionRequest", {
            opinion: latest?.status || task.status,
          })
        : notice;
    const origin = orchestrationOrigin(
      this.ctx.store,
      run.id,
      failed?.actor_session ||
        latest?.actor_session ||
        (reviewFailure
          ? reviewFailure.round === 2
            ? run.second_reviewer
            : (reviewFailure.reviewer_session ?? run.reviewer_session)
          : task.worker_session),
      {
        kind: "report",
        taskId: task.id,
        ...(latest?.id ? { reportId: latest.id } : {}),
        ...(failed
          ? { assignmentId: failed.id, failureReason: task.wait_reason }
          : {}),
        title: task.title,
        status:
          task.standard_review && reviewFailure && latest?.status === "blocked"
            ? "reviewHelp"
            : failureSummary ||
                task.status === "delivered" ||
                (direct && task.status === "decision")
              ? task.status
              : latest?.status || task.status,
        summary: failureSummary || latest?.summary || text,
        evidence: latest?.evidence || "",
        files: jsonList(latest?.files),
        attempt: task.attempt,
      },
    );
    if (origin) {
      const item: Item = {
        id: `orchestration-event:${failed?.id || latest?.id || reviewFailure?.id || `${task.id}:${task.attempt}:${task.status}`}`,
        kind: "user",
        text,
        origin,
        createdAt: Date.now(),
      };
      this.ctx.store.append(run.main_session, "item", item);
      this.ctx.broadcast({
        sessionId: run.main_session,
        type: "item",
        data: item,
      } as any);
    }
    if (task.coalescedReviewWait) return;
    const unfinished = this.ctx.store.one(
      "SELECT 1 FROM orchestration_tasks WHERE run_id=? AND status NOT IN ('approved','accepted','delivered','cancelled','superseded') LIMIT 1",
      run.id,
    );
    const milestone =
      task.phase === "explore" &&
      ["approved", "delivered"].includes(task.status);
    if (
      !milestone &&
      !task.repairAdvisory &&
      task.status !== "decision" &&
      !(
        latest?.status === "rejected" &&
        this.ctx.store.one(
          "SELECT 1 FROM orchestration_reviews v,json_each(v.results) row WHERE v.verdict_id=? AND json_extract(row.value,'$.status')='unverified'",
          latest.id,
        )
      ) &&
      !["blocked", "failed", "review_wait"].includes(task.status) &&
      task.wait_reason !== "replan" &&
      unfinished
    )
      return;
    this.queueUpdate(
      run,
      milestone ? text + "\n" + t("server-review.milestone") : text,
      origin,
    );
  }

  private queueUpdate(run: any, text: string, origin?: ItemOrigin) {
    // Merge only undelivered scheduler summaries, never a user's words or already claimed work.
    const pending = this.ctx.store.one(
      "SELECT id FROM jobs WHERE session_id=? AND status IN ('queued','pending') AND request_id LIKE 'orchestration-update:%' ORDER BY created LIMIT 1",
      run.main_session,
    );
    if (pending) {
      const summaries = this.ctx.store.all(
        `SELECT t.id,substr(t.title,1,120) title,t.status,t.wait_reason,t.wait_detail FROM orchestration_tasks t WHERE t.run_id=? ORDER BY (t.status IN ('decision','review_wait')) DESC,t.notified_reason IS NOT NULL DESC,updated DESC LIMIT 12`,
        run.id,
      );
      const combined = `${text}\n${JSON.stringify(summaries)}`;
      this.ctx.store.run(
        "UPDATE jobs SET text=? WHERE id=?",
        combined,
        pending.id,
      );
      this.ctx.store.append(run.main_session, "item", {
        id: `user:${pending.id}`,
        kind: "user",
        text: combined,
        origin,
        status: "queued",
        createdAt: Date.now(),
      });
    } else
      this.send(run.main_session, text, `orchestration-update:${id()}`, origin);
  }

  private deliverInbox() {
    // Inbox is authoritative; unsupported native input is never called 'read'.
    for (const row of this.ctx.store
      .all(`SELECT DISTINCT m.recipient_session FROM orchestration_messages m
      JOIN orchestration_runs r ON r.id=m.run_id WHERE r.scheduling='automatic' AND m.read_at IS NULL AND m.kind<>'status'`)) {
      const active = this.ctx.store.one(
        "SELECT * FROM orchestration_assignments WHERE actor_session=? AND status IN ('queued','running')",
        row.recipient_session,
      );
      if (active) {
        const target = this.ctx.store.session(row.recipient_session);
        const job = this.ctx.store.one(
          "SELECT status,cancel FROM jobs WHERE id=?",
          active.job_id,
        );
        if (
          !target ||
          job?.status !== "running" ||
          job.cancel ||
          sessionFeatures(this.ctx.store, target).steer !== "native"
        )
          continue;
        const messages = this.ctx.store.all(
          `SELECT id,body FROM orchestration_messages WHERE recipient_session=? AND read_at IS NULL
          AND kind<>'status' AND task_id=? AND (delivered_job IS NULL OR delivered_job<>?) ORDER BY created,rowid LIMIT 10`,
          target.id,
          active.task_id,
          active.job_id,
        );
        if (!messages.length) continue;
        const previous = this.ctx.store.one(
          "SELECT id FROM live_inputs WHERE job_id=? AND status='queued' AND request_id LIKE 'orchestration-inbox:%'",
          active.job_id,
        );
        const mid = previous?.id || id();
        if (previous)
          messages.unshift(
            ...this.ctx.store.all(
              "SELECT id,body FROM orchestration_messages WHERE delivery_input=? AND read_at IS NULL ORDER BY created,rowid",
              mid,
            ),
          );
        const text = ownerT()("server-orchestration.scheduler.input", {
          messages: JSON.stringify(
            messages.slice(-10).map((m: any) => ({
              id: m.id,
              preview: m.body.slice(0, 600),
              chars: m.body.length,
            })),
          ),
        });
        if (previous)
          this.ctx.store.run(
            "UPDATE live_inputs SET text=? WHERE id=? AND status='queued'",
            text,
            mid,
          );
        else
          this.ctx.store.run(
            "INSERT INTO live_inputs(id,job_id,request_id,text,status,created) VALUES(?,?,?,?,?,?)",
            mid,
            active.job_id,
            `orchestration-inbox:${active.id}:${mid}`,
            text,
            "queued",
            Date.now(),
          );
        for (const m of messages)
          this.ctx.store.run(
            "UPDATE orchestration_messages SET delivered_job=?,delivery_input=? WHERE id=?",
            active.job_id,
            mid,
            m.id,
          );
        continue;
      }
      const pending = this.ctx.store.one(
        "SELECT id FROM jobs WHERE session_id=? AND request_id LIKE 'orchestration-inbox:%' AND status IN ('queued','running','pending')",
        row.recipient_session,
      );
      if (pending) {
        this.ctx.store.run(
          "UPDATE orchestration_messages SET delivered_job=? WHERE recipient_session=? AND read_at IS NULL AND kind<>'status' AND delivered_job IS NULL",
          pending.id,
          row.recipient_session,
        );
        continue;
      }
      // Main gets actionable requests; idle workers retain context for their next assignment instead of inventing new work.
      const target = this.ctx.store.session(row.recipient_session);
      if (
        !target ||
        target.orchestration?.role !== "main" ||
        target.archived ||
        target.deleting
      )
        continue;
      const messages = this.ctx.store.all(
        "SELECT id,body FROM orchestration_messages WHERE recipient_session=? AND read_at IS NULL AND kind<>'status' AND delivered_job IS NULL ORDER BY created,rowid LIMIT 20",
        target.id,
      );
      if (messages.length) {
        // Bind this wake to its host-generated job and persist its receipts
        // before publishing it. A caller-chosen request prefix is not a receipt.
        this.send(
          target.id,
          ownerT()("server-orchestration.scheduler.inboxNotice", {
            count: messages.length,
          }),
          (jid) => `orchestration-inbox:${jid}`,
          undefined,
          (jid) => {
            for (const m of messages)
              this.ctx.store.run(
                "UPDATE orchestration_messages SET delivered_job=? WHERE id=?",
                jid,
                m.id,
              );
          },
        );
      }
    }
  }

  private session(sessionId: string) {
    const session = this.ctx.store.session(sessionId);
    if (!session)
      fail(404, "orchestration_not_found", "server-orchestration.notFound");
    return session;
  }

  private run(runId: string) {
    const run = this.ctx.store.one(
      "SELECT * FROM orchestration_runs WHERE id=?",
      runId,
    );
    if (!run)
      fail(404, "orchestration_not_found", "server-orchestration.notFound");
    return run;
  }

  private task(taskId: string) {
    const task = this.ctx.store.one(
      "SELECT * FROM orchestration_tasks WHERE id=?",
      taskId,
    );
    if (!task)
      fail(404, "orchestration_not_found", "server-orchestration.notFound");
    return task;
  }

  private profile(profileId: string, ownerId: string, agent?: string) {
    const row = this.ctx.store.one(
      "SELECT * FROM profiles WHERE id=? AND owner_id=?",
      profileId,
      ownerId,
    );
    if (
      !row ||
      (agent && JSON.parse(row.data).agent !== agent) ||
      (agent === "deepseek" && !row)
    )
      fail(400, "orchestration_profile", "server-orchestration.profile");
    return row;
  }

  private defaultProfile(agent: string, nodeId: string, ownerId: string) {
    const row = this.ctx.store.one(
      "SELECT * FROM profiles WHERE owner_id=? AND node_id=? AND json_extract(data,'$.agent')=? ORDER BY rowid LIMIT 1",
      ownerId,
      nodeId,
      agent,
    );
    if (!row)
      fail(400, "orchestration_profile", "server-orchestration.profile");
    return row;
  }

  private reviewerProfile(sourceId: string, ownerId: string) {
    const source = this.profile(sourceId, ownerId);
    const sourceData = JSON.parse(source.data);
    const readOnly = orchestrationReadOnly(sourceData.agent);
    if (!readOnly || sourceData.internal)
      fail(400, "orchestration_profile", "server-orchestration.profile");
    const label =
      `Orchestration reviewer · ${sourceData.label || sourceId}`.slice(0, 100);
    const existing = this.ctx.store.one(
      "SELECT id FROM profiles WHERE owner_id=? AND json_extract(data,'$.label')=?",
      ownerId,
      label,
    );
    if (existing) return existing.id;
    const profileId = id();
    const data = {
      ...sourceData,
      id: profileId,
      label,
      labelDefault: false,
      kind: "orchestration-reviewer",
      ...readOnly,
    };
    this.ctx.store.run(
      "INSERT INTO profiles(id,owner_id,node_id,data,secret) VALUES(?,?,?,?,?)",
      profileId,
      ownerId,
      source.node_id,
      JSON.stringify(data),
      source.secret,
    );
    return profileId;
  }

  private send(
    sessionId: string,
    text: string,
    request: string | ((jobId: string) => string),
    origin?: ItemOrigin,
    beforePublish?: (jobId: string) => void,
  ) {
    const session = this.session(sessionId);
    const jobId = id();
    const requestId = typeof request === "string" ? request : request(jobId);
    const old = this.ctx.store.one(
      "SELECT id FROM jobs WHERE session_id=? AND request_id=?",
      sessionId,
      requestId,
    );
    if (old) return old.id;
    const active = this.ctx.store.one(
      "SELECT id FROM jobs WHERE session_id=? AND status IN ('queued','running')",
      sessionId,
    );
    let item: Item = {
      id: `user:${jobId}`,
      kind: "user" as const,
      text,
      status: "queued",
      attachments: [],
      createdAt: Date.now(),
      ...(origin ? { origin } : {}),
    };
    this.ctx.store.atomic(() => {
      this.ctx.store.run(
        "INSERT INTO jobs(id,session_id,node_id,request_id,text,attachments,status,created,trace) VALUES(?,?,?,?,?,?,?,?,?)",
        jobId,
        sessionId,
        session.nodeId,
        requestId,
        text,
        "[]",
        active ? "pending" : "queued",
        Date.now(),
        traceForNewTurn(),
      );
      this.ctx.store.run(
        "UPDATE live_sessions SET stop=0 WHERE session_id=?",
        sessionId,
      );
      item = orchestrationItem(this.ctx.store, sessionId, item);
      this.ctx.store.append(sessionId, "item", item);
      beforePublish?.(jobId);
    });
    this.ctx.broadcast({ sessionId, type: "item", data: item } as any);
    return jobId;
  }

  createRun(
    user: User,
    mainSessionId: string,
    reviewerProfileId?: string,
    workerProfileId?: string,
    scheduling: "automatic" | "manual" = "automatic",
    reviewLevel: OrchestrationReviewLevel = scheduling === "automatic"
      ? "L2"
      : "legacy",
    reviewEnabled = true,
    reviewPolicy: "classic" | "adaptive" | "standard" = "standard",
    reviewMinimum: "L1" | "L2" | "L3" = "L1",
  ) {
    if (
      !["automatic", "manual"].includes(scheduling) ||
      (scheduling === "manual" && reviewLevel !== "legacy") ||
      (reviewLevel === "legacy"
        ? reviewMinimum !== "L1"
        : reviewMinimum > reviewLevel) ||
      (!reviewEnabled && scheduling !== "automatic")
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    const main = this.session(mainSessionId);
    if (
      main.ownerId !== user.id ||
      !supportsOrchestration(main.agent, "main") ||
      main.orchestration?.role === "worker" ||
      main.orchestration?.role === "reviewer" ||
      this.ctx.store.one(
        "SELECT id FROM orchestration_runs WHERE reviewer_session=?",
        mainSessionId,
      ) ||
      this.ctx.store.one(
        "SELECT id FROM orchestration_tasks WHERE worker_session=?",
        mainSessionId,
      )
    )
      fail(403, "orchestration_role", "server-orchestration.role");
    const existing = this.ctx.store.one(
      "SELECT id FROM orchestration_runs WHERE main_session=?",
      mainSessionId,
    );
    if (existing) {
      this.refreshLifecycle(existing.id);
      return this.view(existing.id);
    }
    if (workerProfileId) {
      const worker = this.profile(workerProfileId, user.id);
      const data = JSON.parse(worker.data);
      if (
        !supportsOrchestration(data.agent, "worker") ||
        data.internal ||
        worker.node_id !== main.nodeId
      )
        fail(400, "orchestration_profile", "server-orchestration.profile");
    }
    const reviewerProfile = this.reviewerProfile(
      reviewerProfileId || main.profileId,
      user.id,
    );
    const reviewerAgent = JSON.parse(
      this.profile(reviewerProfile, user.id).data,
    ).agent;
    const reviewer = this.ctx.createSession(user, {
      title: ownerT()("server-orchestration.reviewerTitle"),
      agent: reviewerAgent,
      workspaceId: main.workspaceId,
      workspaceMode: main.workspaceMode || "shared",
      profileId: reviewerProfile,
    });
    const runId = id();
    const now = Date.now();
    this.ctx.store.run(
      "INSERT INTO orchestration_runs(id,main_session,reviewer_session,reviewer_profile,workspace_id,status,created,updated,scheduling,review_level,review_enabled,review_policy,review_minimum,standard_review) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      runId,
      mainSessionId,
      reviewer.id,
      reviewerProfile,
      main.workspaceId,
      "idle",
      now,
      now,
      scheduling,
      reviewLevel,
      Number(reviewEnabled),
      scheduling === "automatic" && reviewLevel !== "legacy"
        ? reviewPolicy === "standard"
          ? "adaptive"
          : reviewPolicy
        : "classic",
      reviewMinimum,
      Number(
        reviewPolicy === "standard" &&
          scheduling === "automatic" &&
          reviewLevel !== "legacy" &&
          reviewLevel !== "L3" &&
          reviewMinimum === "L1",
      ),
    );
    main.orchestration = { runId, role: "main", scheduling };
    main.settings = {
      ...main.settings,
      permissionPolicy: main.settings?.permissionPolicy || "auto",
      ...(workerProfileId
        ? { orchestrationWorkerProfileId: workerProfileId }
        : {}),
    };
    this.ctx.store.save(main);
    const reviewerSession = this.session(reviewer.id);
    reviewerSession.orchestration = { runId, role: "reviewer" };
    reviewerSession.settings = {
      ...reviewerSession.settings,
      reviewVerification: "auto",
    };
    this.ctx.store.save(reviewerSession);
    return this.view(runId);
  }

  private workerChoice(main: any, args: any) {
    const selectedProfileId =
      args.profileId || main.settings?.orchestrationWorkerProfileId;
    const selected = selectedProfileId
      ? this.profile(String(selectedProfileId), main.ownerId)
      : null;
    const agent = String(
      args.agent || (selected ? JSON.parse(selected.data).agent : "deepseek"),
    );
    if (!supportsOrchestration(agent, "worker"))
      fail(400, "orchestration_profile", "server-orchestration.profile");
    const profile =
      selected || this.defaultProfile(agent, main.nodeId, main.ownerId);
    if (
      JSON.parse(profile.data).internal ||
      JSON.parse(profile.data).kind === "orchestration-reviewer" ||
      profile.node_id !== main.nodeId ||
      JSON.parse(profile.data).agent !== agent
    )
      fail(400, "orchestration_profile", "server-orchestration.profile");
    return { agent, profile };
  }

  private workerCapabilities(args: any, current?: string | null) {
    if (args.capabilities === undefined) return current || "[]";
    if (!Array.isArray(args.capabilities))
      fail(400, "orchestration_state", "server-orchestration.state");
    return JSON.stringify(
      args.capabilities
        .slice(0, 16)
        .map((value: unknown) => String(value).slice(0, 60)),
    );
  }

  private workerRecord(runId: string, name: string) {
    const row = this.ctx.store.one(
      "SELECT * FROM orchestration_workers WHERE run_id=? AND name=?",
      runId,
      name,
    );
    if (!row) return row;
    let capabilities: string[] = [];
    try {
      capabilities = JSON.parse(row.capabilities || "[]");
    } catch {}
    return { ...row, capabilities };
  }

  private ensureWorker(runId: string, args: any, plan?: WorkerPlan) {
    const run = this.run(runId);
    const main = this.session(run.main_session);
    const name = String(args.name || "").trim();
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
      fail(400, "orchestration_state", "server-orchestration.state");
    const existing = this.ctx.store.one(
      "SELECT * FROM orchestration_workers WHERE run_id=? AND name=?",
      runId,
      name,
    );
    if (
      !plan &&
      run.scheduling === "automatic" &&
      (!existing || (existing.retired_at && args.retired === false)) &&
      !reserveRoster(this.ctx.store, runId)
    )
      fail(409, "orchestration_retention", "ui-orchestration.wait.retention");
    if (existing) {
      if (plan) fail(409, "orchestration_state", "server-orchestration.state");
      this.ctx.store.run(
        "UPDATE orchestration_workers SET instructions=?,responsibilities=?,capabilities=?,worktree_path=?,retired_at=?,updated=?,auto_created=0 WHERE run_id=? AND name=?",
        args.instructions === undefined
          ? existing.instructions
          : String(args.instructions || ""),
        args.responsibilities === undefined
          ? existing.responsibilities
          : String(args.responsibilities || ""),
        this.workerCapabilities(args, existing.capabilities),
        args.worktreePath === undefined
          ? existing.worktree_path
          : args.worktreePath
            ? String(args.worktreePath)
            : null,
        args.retired === undefined
          ? existing.retired_at
          : args.retired
            ? Date.now()
            : null,
        Date.now(),
        runId,
        name,
      );
      return this.workerRecord(runId, name);
    }
    const { agent, profile } = this.workerChoice(main, args);
    const capabilities = this.workerCapabilities(args);
    const now = Date.now();
    const worker = this.ctx.createSession(ownerUser(), {
      title: ownerT()("server-orchestration.workerTitle", { title: name }),
      agent: agent as any,
      workspaceId: run.workspace_id,
      workspaceMode:
        plan?.workspaceMode ||
        (run.scheduling === "automatic"
          ? workerWorkspaceMode(main, jsonList(capabilities))
          : main.workspaceMode || "shared"),
      profileId: profile.id,
    });
    const session = this.session(worker.id);
    session.orchestration = {
      runId,
      role: "worker",
      scheduling: run.scheduling,
    };
    session.settings = {
      ...session.settings,
      ...plan?.settings,
      permissionPolicy: workerPolicy(main, plan?.settings?.permissionPolicy),
    };
    this.ctx.store.save(session);
    this.ctx.store.run(
      "INSERT INTO orchestration_workers(run_id,name,session_id,agent,profile_id,instructions,responsibilities,capabilities,worktree_path,auto_created,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      runId,
      name,
      worker.id,
      agent,
      profile.id,
      String(args.instructions || ""),
      String(args.responsibilities || ""),
      capabilities,
      args.worktreePath ? String(args.worktreePath) : null,
      plan ? 1 : 0,
      now,
      now,
    );
    return this.workerRecord(runId, name);
  }

  private sendMessage(actorId: string, args: any) {
    const actor = this.session(actorId);
    const runId = String(
      args.runId ||
        actor.orchestration?.runId ||
        this.ctx.store.one(
          "SELECT id FROM orchestration_runs WHERE main_session=?",
          actorId,
        )?.id ||
        "",
    );
    const run = this.run(runId);
    const isMain = run.main_session === actorId;
    const sender = this.ctx.store.one(
      "SELECT * FROM orchestration_workers WHERE run_id=? AND session_id=?",
      runId,
      actorId,
    );
    const declaredWorker =
      actor.orchestration?.runId === runId &&
      actor.orchestration?.role === "worker";
    if (!isMain && !sender && !declaredWorker)
      fail(403, "orchestration_role", "server-orchestration.role");
    const to = String(args.to || "").trim();
    const body = String(args.body || "").trim();
    if (!body || Buffer.byteLength(body) > 20_000 || (isMain && to === "main"))
      fail(400, "orchestration_state", "server-orchestration.state");
    let recipient =
      to === "main"
        ? run.main_session
        : this.ctx.store.one(
            "SELECT session_id FROM orchestration_workers WHERE run_id=? AND name=?",
            runId,
            to,
          )?.session_id;
    if (!recipient || recipient === actorId)
      fail(400, "orchestration_state", "server-orchestration.state");
    if (run.scheduling === "automatic" && args.taskId && to !== "main") {
      const targetTask = this.task(String(args.taskId));
      if (targetTask.run_id !== runId)
        fail(403, "orchestration_role", "server-orchestration.role");
      if (targetTask.worker_session) recipient = targetTask.worker_session;
      if (recipient === actorId)
        fail(400, "orchestration_state", "server-orchestration.state");
    }
    const messageId = id();
    const senderName = isMain
      ? "main"
      : sender?.name || actor.orchestration?.taskId || actorId.slice(0, 8);
    if (run.scheduling !== "automatic")
      this.send(
        recipient,
        ownerT()("server-orchestration.messageFrom", {
          sender: senderName,
          body,
        }),
        `orchestration-message:${messageId}`,
        orchestrationOrigin(this.ctx.store, runId, actorId, {
          kind: "message",
          status: "message",
          summary: body,
        }),
      );
    const now = Date.now();
    // Follow-ups to a busy worker belong to its current task. General idle
    // context stays available as history and cannot block an unrelated task.
    const inferredTask =
      run.scheduling === "automatic" && to !== "main" && !args.taskId
        ? this.ctx.store.one(
            "SELECT task_id FROM orchestration_assignments WHERE actor_session=? AND status IN ('queued','running')",
            recipient,
          )?.task_id
        : null;
    this.ctx.store.run(
      "INSERT INTO orchestration_messages(id,run_id,sender_session,recipient_session,body,created,kind,task_id) VALUES(?,?,?,?,?,?,?,?)",
      messageId,
      runId,
      actorId,
      recipient,
      body,
      now,
      ["context", "status", "request"].includes(args.kind || "context")
        ? args.kind || "context"
        : fail(400, "orchestration_state", "server-orchestration.state"),
      args.taskId
        ? this.task(String(args.taskId)).run_id === runId
          ? String(args.taskId)
          : fail(403, "orchestration_role", "server-orchestration.role")
        : inferredTask || null,
    );
    if (run.scheduling === "automatic") this.deliverInbox();
    return this.ctx.store.one(
      "SELECT * FROM orchestration_messages WHERE id=?",
      messageId,
    );
  }

  private createTask(runId: string, args: any) {
    const run = this.run(runId);
    if (!["active", "idle", "completed"].includes(run.status))
      fail(409, "orchestration_state", "server-orchestration.state");
    const main = this.session(run.main_session);
    const title = String(
      args.title ||
        (run.review_policy === "adaptive"
          ? String(args.prompt || "").slice(0, 100)
          : ""),
    ).trim();
    const prompt = String(args.prompt || "").trim();
    const acceptance = String(args.acceptance || "").trim();
    if (!title || !prompt || !acceptance)
      fail(400, "orchestration_state", "server-orchestration.state");
    const routingMode = String(
      args.routingMode ||
        (args.workerName
          ? "reuse"
          : run.scheduling === "automatic"
            ? "auto"
            : "new"),
    );
    if (
      ![
        "reuse",
        "new",
        ...(run.scheduling === "automatic" ? ["auto"] : []),
      ].includes(routingMode)
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    const executionMode = String(args.executionMode || "queue");
    if (
      args.workerPolicy !== undefined &&
      (run.scheduling !== "automatic" ||
        !["prefer", "require"].includes(args.workerPolicy) ||
        (args.workerPolicy === "require" &&
          (!args.workerName || routingMode === "new")))
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    if (
      args.workerName &&
      !/^[a-z][a-z0-9-]{0,39}$/.test(String(args.workerName))
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    if (!["queue", "parallel"].includes(executionMode))
      fail(400, "orchestration_state", "server-orchestration.state");
    const existingNamed = args.workerName
      ? this.ctx.store.one(
          "SELECT * FROM orchestration_workers WHERE run_id=? AND name=?",
          runId,
          String(args.workerName),
        )
      : null;
    if (
      (routingMode === "reuse" || args.workerPolicy === "require") &&
      (!existingNamed || existingNamed.retired_at)
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    if (routingMode === "new" && existingNamed && !existingNamed.retired_at)
      fail(400, "orchestration_state", "server-orchestration.state");
    if (
      routingMode === "reuse" &&
      args.worktreePath &&
      existingNamed.worktree_path &&
      !sameWorktree(String(args.worktreePath), existingNamed.worktree_path)
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    if (
      executionMode === "parallel" &&
      run.scheduling !== "automatic" &&
      routingMode === "reuse" &&
      this.ctx.store.one(
        "SELECT 1 FROM orchestration_tasks WHERE run_id=? AND worker_session=? AND status='running' LIMIT 1",
        runId,
        existingNamed.session_id,
      )
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    const named =
      routingMode === "new" && args.workerName && run.scheduling !== "automatic"
        ? this.ensureWorker(runId, {
            ...args,
            name: String(args.workerName),
          })
        : routingMode === "new"
          ? null
          : existingNamed;
    if (
      named &&
      ((args.profileId && args.profileId !== named.profile_id) ||
        (args.agent && args.agent !== named.agent))
    )
      fail(400, "orchestration_profile", "server-orchestration.profile");
    const { agent, profile } = named
      ? { agent: named.agent, profile: { id: named.profile_id } }
      : this.workerChoice(main, args);
    const taskId = id();
    if (
      args.priority !== undefined &&
      (!Number.isSafeInteger(args.priority) || Math.abs(args.priority) > 100)
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    if (
      args.acceptanceMode !== undefined &&
      (run.scheduling !== "automatic" ||
        !["main", "auto"].includes(args.acceptanceMode) ||
        (run.review_level === "legacy" &&
          run.review_enabled &&
          args.acceptanceMode === "main"))
    )
      fail(400, "orchestration_state", "server-review.decisionInvalid");
    const outputs = this.reviews.parseOutputs(args.outputDependencies, run);
    if (Object.keys(outputs).some((key) => this.task(key).standard_review))
      fail(400, "orchestration_state", "server-review.useTaskDependency");
    if (
      this.checkedList(args.dependsOn).some((id) => Object.hasOwn(outputs, id))
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    const dependsOn = this.checkedList([
      ...new Set([
        ...this.checkedList(args.dependsOn),
        ...Object.keys(outputs),
      ]),
    ]);
    const refs = this.checkedList(args.referenceTasks);
    if (
      refs.some(
        (key) => this.task(key).run_id !== runId || dependsOn.includes(key),
      )
    )
      fail(400, "orchestration_state", "server-orchestration.state");
    const resources =
      args.resources === undefined
        ? ["workspace"]
        : this.checkedList(args.resources).map(resourceKey);
    if (!resources.length || resources.includes(null))
      fail(
        400,
        "orchestration_resources",
        "server-orchestration.scheduler.resources",
      );
    if (dependsOn.some((dependency) => this.task(dependency).run_id !== runId))
      fail(403, "orchestration_role", "server-orchestration.role");
    const now = Date.now();
    this.ctx.store.run(
      "INSERT INTO orchestration_tasks(id,run_id,title,prompt,acceptance,agent,profile_id,worker_session,worker_name,routing_mode,routing_reason,worktree_path,execution_mode,status,attempt,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      taskId,
      runId,
      title,
      prompt,
      acceptance,
      agent,
      profile.id,
      run.scheduling === "automatic" ? null : named?.session_id || null,
      named?.name || null,
      routingMode,
      String(args.routingReason || ""),
      args.worktreePath
        ? String(args.worktreePath)
        : named?.worktree_path || null,
      executionMode,
      "pending",
      0,
      now,
      now,
    );
    this.ctx.store.run(
      `UPDATE orchestration_tasks SET review_enabled=?,review_policy=?,reference_tasks=?,depends_on=?,required_capabilities=?,resources=?,priority=?,preferred_worker=?,required_worker=? WHERE id=?`,
      run.review_enabled,
      run.review_policy,
      JSON.stringify(refs),
      JSON.stringify(dependsOn),
      JSON.stringify(this.checkedList(args.requiredCapabilities)),
      JSON.stringify(resources),
      Number.isSafeInteger(args.priority) && Math.abs(args.priority) <= 100
        ? args.priority
        : 0,
      named?.name || args.workerName || null,
      args.workerPolicy === "require" ? named.name : null,
      taskId,
    );
    this.ctx.store.run(
      "UPDATE orchestration_tasks SET output_dependencies=?,acceptance_mode=? WHERE id=?",
      JSON.stringify(outputs),
      args.acceptanceMode ?? "auto",
      taskId,
    );
    this.reviews.configure(run, taskId, args, acceptance);
    const task = this.task(taskId);
    this.ctx.store.run(
      "UPDATE orchestration_runs SET status='active',updated=? WHERE id=?",
      now,
      runId,
    );
    return args.routingMode
      ? task
      : {
          ...task,
          routingHint: ownerT()(
            run.scheduling === "automatic"
              ? "server-orchestration.scheduler.toolCreate"
              : "server-orchestration.routingHint",
          ),
        };
  }

  private dispatch(taskId: string, args: any = {}) {
    const task = this.task(taskId);
    if (args.reassignTo !== undefined && !this.automatic(task.run_id))
      fail(409, "orchestration_state", "server-orchestration.state");
    if (this.automatic(task.run_id)) {
      if (
        ![
          "pending",
          "queued",
          "rejected",
          "blocked",
          "failed",
          "review_wait",
        ].includes(task.status)
      )
        fail(409, "orchestration_state", "server-orchestration.state");
      const last = this.ctx.store.one(
        "SELECT role FROM orchestration_assignments WHERE task_id=? ORDER BY created DESC,rowid DESC LIMIT 1",
        taskId,
      );
      if (task.wait_reason === "snapshot_stale")
        fail(
          409,
          "orchestration_stale",
          "server-orchestration.scheduler.stale",
        );
      const reviewOnly =
        (task.status === "review_wait" ||
          (task.status === "failed" &&
            (last?.role === "reviewer" ||
              task.wait_reason === "review_blocked"))) &&
        task.wait_reason !== "dependency_stale" &&
        !task.dependency_recovery &&
        this.ctx.store.one(
          "SELECT 1 FROM orchestration_reports WHERE task_id=? AND attempt=? AND status='ready'",
          taskId,
          task.attempt,
        );
      if (task.status === "review_wait" && !reviewOnly)
        fail(
          409,
          "orchestration_stale",
          "server-orchestration.scheduler.stale",
        );
      if (args.inputCorrection !== undefined) {
        if (
          !reviewOnly ||
          args.reassignTo !== undefined ||
          !String(args.reason ?? "").trim()
        )
          fail(409, "orchestration_state", "server-orchestration.state");
        const correction = this.reviews.correctInput(
          task,
          args.inputCorrection,
        );
        this.ctx.store.audit(
          this.session(this.run(task.run_id).main_session).ownerId,
          "orchestration.review.input",
          JSON.stringify({
            taskId,
            ...correction,
            reason: String(args.reason).slice(0, 500),
          }),
        );
      }
      if (args.reassignTo !== undefined) {
        const main = this.session(this.run(task.run_id).main_session);
        const target = String(args.reassignTo || "");
        if (
          reviewOnly ||
          !target ||
          !String(args.reason || "").trim() ||
          (task.worker_session &&
            workerBusy(this.ctx.store, task.worker_session)) ||
          this.ctx.store.one(
            "SELECT 1 FROM orchestration_assignments WHERE task_id=? AND status IN ('queued','running')",
            task.id,
          )
        )
          fail(
            409,
            "orchestration_reassign",
            "server-orchestration.scheduler.reassign",
          );
        const choice = chooseWorker(this.ctx.store, main, {
          ...task,
          required_worker: target,
        });
        if (
          !("worker" in choice) ||
          choice.worker.session_id === task.worker_session
        )
          fail(
            409,
            "orchestration_reassign",
            "server-orchestration.scheduler.reassign",
          );
        this.ctx.store.run(
          "UPDATE orchestration_tasks SET required_worker=?,preferred_worker=? WHERE id=?",
          target,
          target,
          taskId,
        );
        this.ctx.store.audit(
          main.ownerId,
          "orchestration.task.reassign",
          JSON.stringify({
            taskId,
            from: task.worker_session,
            to: choice.worker.session_id,
            reason: String(args.reason).slice(0, 1000),
          }),
        );
      }
      if (task.status === "review_wait") {
        if (!requestReviewRetry(this.ctx.store, task))
          fail(
            409,
            "orchestration_stale",
            "server-orchestration.scheduler.stale",
          );
        if (
          task.standard_review &&
          typeof args.reason === "string" &&
          args.reason.trim()
        )
          this.reviews.guideRetry(task, args.reason);
        this.tick();
        return this.taskView(taskId);
      }
      this.ctx.store.run(
        "UPDATE orchestration_tasks SET status=?,dependency_recovery=NULL,repair_signature=NULL,repair_streak=0,repair_window=0,dependency_gate=CASE WHEN ? THEN dependency_gate ELSE NULL END,wait_reason=NULL,wait_detail=NULL,updated=? WHERE id=?",
        reviewOnly ? "ready" : "queued",
        reviewOnly ? 1 : 0,
        Date.now(),
        taskId,
      );
      this.tick();
      return this.taskView(taskId);
    }
    return this.launch(taskId);
  }

  private directInputs(task: any) {
    const gate = JSON.parse(task.dependency_gate || "{}");
    const ids = gate.unreviewed;
    const context = gate.handoffs?.length
      ? ownerT()("server-review.mainHandoff", {
          handoffs: JSON.stringify(gate.handoffs),
        }) + "\n"
      : "";
    return context + this.inputWarning(task, ids);
  }

  private inputWarning(task: any, ids: string[]) {
    return ids?.length
      ? ownerT()(
          task.review_policy === "adaptive"
            ? "server-review.unversioned"
            : "server-orchestration.scheduler.directInputs",
          {
            tasks: ids.join(", "),
          },
        )
      : "";
  }

  private launch(taskId: string, selectedWorker?: any) {
    let task = this.task(taskId);
    if (selectedWorker) {
      this.ctx.store.run(
        "UPDATE orchestration_tasks SET worker_session=?,worker_name=? WHERE id=?",
        selectedWorker.session_id,
        selectedWorker.name,
        taskId,
      );
      task = this.task(taskId);
    }
    if (!["pending", "queued", "rejected"].includes(task.status))
      fail(409, "orchestration_state", "server-orchestration.state");
    const run = this.run(task.run_id);
    const main = this.session(run.main_session);
    let workerId = task.worker_session;
    if (!workerId) {
      workerId = this.ctx.createSession(
        ownerUser(),
        {
          title: ownerT()("server-orchestration.workerTitle", {
            title: task.title,
          }),
          agent: task.agent,
          workspaceId: run.workspace_id,
          workspaceMode: main.workspaceMode || "shared",
          profileId: task.profile_id,
          task: {
            id: task.id,
            title: task.title,
            description: task.acceptance,
            metadata: { runId: run.id },
          },
        },
        {
          orchestration: { runId: run.id, role: "worker", taskId: task.id },
          settings: {
            permissionPolicy: main.settings?.permissionPolicy || "auto",
          },
        },
      ).id;
    }
    const worker = this.session(workerId);
    if (run.scheduling === "automatic")
      this.ctx.store.run(
        `UPDATE orchestration_messages SET recipient_session=?,delivered_job=NULL,delivery_input=NULL
      WHERE run_id=? AND task_id=? AND read_at IS NULL AND recipient_session<>?`,
        workerId,
        run.id,
        taskId,
        run.main_session,
      );
    const assignmentId = run.scheduling === "automatic" ? id() : undefined;
    const attempt = task.attempt + 1;
    worker.orchestration = {
      runId: run.id,
      role: "worker",
      taskId: task.id,
      scheduling: run.scheduling,
      ...(assignmentId ? { assignmentId, attempt } : {}),
    };
    worker.settings = {
      ...worker.settings,
      permissionPolicy: workerPolicy(main, worker.settings?.permissionPolicy),
    };
    this.ctx.store.save(worker);
    this.ctx.store.run(
      "UPDATE orchestration_tasks SET worker_session=?,status=?,attempt=?,updated=?,wait_reason=?,wait_detail=NULL,notified_reason=NULL,review_outputs='[]',review_output_version=NULL,review_recovery=NULL WHERE id=?",
      workerId,
      assignmentId ? "queued" : "running",
      attempt,
      Date.now(),
      assignmentId ? "runner" : null,
      taskId,
    );
    const latestRejection = this.ctx.store.one(
      "SELECT summary,evidence FROM orchestration_reports WHERE task_id=? AND attempt=? AND status='rejected' ORDER BY rowid DESC LIMIT 1",
      taskId,
      task.attempt,
    );
    const persistent = task.worker_name
      ? this.ctx.store.one(
          "SELECT instructions FROM orchestration_workers WHERE run_id=? AND name=?",
          run.id,
          task.worker_name,
        )
      : null;
    const t = ownerT();
    const prompt = [
      ...(persistent?.instructions ? [persistent.instructions] : []),
      t("server-orchestration.taskId", { taskId }),
      t("server-orchestration.taskTitle", { title: task.title }),
      ...workScope(task, false),
      ...(outputContext(task).length
        ? [
            t("server-review.subset", {
              files: JSON.stringify(outputContext(task)),
            }),
          ]
        : []),
      ...(jsonList(task.reference_tasks).length
        ? [
            t("server-review.references", {
              summaries: JSON.stringify(
                referenceSummaries(this.ctx.store, task),
              ).slice(0, 12000),
            }),
          ]
        : []),
      ...(task.review_enabled && jsonList(task.review_inputs).length
        ? [
            t("server-review.sharedWorker", {
              inputs: JSON.stringify(this.reviews.inputs(task.id)),
            }),
          ]
        : []),
      ...(assignmentId
        ? [
            t("server-orchestration.scheduler.scope", {
              resources: jsonList(task.resources).join(", "),
              tree: task.worktree_path || ".",
            }),
          ]
        : []),
      task.rework_scope
        ? t("server-review.reworkScope", { scope: task.rework_scope })
        : latestRejection
          ? t(
              "server-orchestration.workerRejection",
              this.reviews.defects(task.id) ?? latestRejection,
            )
          : "",
      this.directInputs(task),
      task.review_enabled
        ? task.standard_review
          ? t("server-review.standardReady")
          : task.review_policy === "adaptive"
            ? t("server-review.adaptiveReady")
            : t("server-orchestration.workerReady")
        : t("server-orchestration.scheduler.directWorker", {
            criteria: task.review_criteria || task.acceptance,
          }),
      ...(task.review_enabled &&
      !task.standard_review &&
      task.review_level !== "legacy"
        ? [
            t(
              task.review_policy === "adaptive"
                ? "server-review.adaptiveWorker"
                : "server-review.worker",
              {
                level: task.review_level,
                paths: task.review_paths || "[]",
                criteria: task.review_criteria,
              },
            ),
          ]
        : []),
      ...(assignmentId
        ? [
            t(
              task.standard_review
                ? "server-review.standardWorkerAssignment"
                : "server-orchestration.scheduler.assignment",
              {
                assignmentId,
                attempt,
              },
            ),
          ]
        : []),
    ]
      .filter(Boolean)
      .join("\n\n");
    this.send(
      workerId,
      prompt,
      `orchestration:${taskId}:${attempt}`,
      undefined,
      (jobId) => {
        if (assignmentId)
          this.ctx.store.run(
            "INSERT INTO orchestration_assignments(id,task_id,attempt,role,actor_session,job_id,status,created) VALUES(?,?,?,?,?,?,?,?)",
            assignmentId,
            taskId,
            attempt,
            "worker",
            workerId,
            jobId,
            "queued",
            Date.now(),
          );
      },
    );
    return this.task(taskId);
  }

  private review(taskId: string) {
    const task = this.task(taskId);
    if (!task.review_enabled)
      fail(409, "orchestration_state", "server-orchestration.state");
    if (this.automatic(task.run_id)) {
      if (!["ready", "reviewing"].includes(task.status))
        fail(409, "orchestration_state", "server-orchestration.state");
      this.tick();
      return this.taskView(taskId);
    }
    return this.startReview(taskId);
  }

  private startReview(taskId: string, actor?: string) {
    const task = this.task(taskId);
    const review =
      task.review_level === "legacy" ? null : this.reviews.latest(task);
    if (!task.review_enabled || task.status !== "ready")
      fail(409, "orchestration_state", "server-orchestration.state");
    const run = this.run(task.run_id);
    const report = this.ctx.store.one(
      "SELECT id,summary,evidence,files FROM orchestration_reports WHERE task_id=? AND status='ready' AND attempt=? ORDER BY created DESC,rowid DESC LIMIT 1",
      taskId,
      task.attempt,
    );
    if (
      !report ||
      (task.review_level !== "legacy" &&
        (!review ||
          review.ready_id !== report.id ||
          !["planning", "verdict"].includes(review.status)))
    )
      fail(409, "orchestration_state", "server-orchestration.state");
    this.ctx.store.run(
      "UPDATE orchestration_tasks SET status=?,updated=?,wait_reason=? WHERE id=?",
      run.scheduling === "automatic" ? "ready" : "reviewing",
      Date.now(),
      run.scheduling === "automatic" ? "reviewer" : null,
      taskId,
    );
    const reviewer = this.session(
      review?.round === 2
        ? run.second_reviewer
        : (review?.reviewer_session ?? actor ?? run.reviewer_session),
    );
    if (review)
      this.ctx.store.run(
        "UPDATE orchestration_reviews SET reviewer_session=? WHERE id=? AND reviewer_session IS NULL",
        reviewer.id,
        review.id,
      );
    const assignmentId = run.scheduling === "automatic" ? id() : undefined;
    reviewer.orchestration = {
      runId: run.id,
      role: "reviewer",
      ...(review
        ? {
            independentReview: true,
            adaptiveReview: task.review_policy === "adaptive",
            standardReview: !!task.standard_review,
          }
        : {}),
      scheduling: run.scheduling,
      ...(assignmentId ? { taskId, assignmentId, attempt: task.attempt } : {}),
    };
    this.ctx.store.save(reviewer);
    const t = ownerT();
    const prompt = [
      this.directInputs(task),
      ...(review
        ? [
            t(
              task.standard_review
                ? "server-review.standardRole"
                : task.review_policy === "adaptive"
                  ? "server-review.adaptiveRole"
                  : "server-review.role",
            ),
          ]
        : [t("server-orchestration.reviewRole")]),
      t("server-orchestration.runId", { runId: run.id }),
      t("server-orchestration.taskId", { taskId }),
      t("server-orchestration.taskTitle", { title: task.title }),
      ...workScope(task, true),
      ...(task.standard_review && task.attempt > 1
        ? [
            t("server-review.recheck", {
              scope:
                task.rework_scope ||
                this.ctx.store.one(
                  "SELECT summary FROM orchestration_reports WHERE task_id=? AND attempt=? AND status='rejected' ORDER BY rowid DESC LIMIT 1",
                  taskId,
                  task.attempt - 1,
                )?.summary ||
                "",
            }),
          ]
        : []),
      ...(outputContext(task).length
        ? [
            t("server-review.subset", {
              files: JSON.stringify(outputContext(task)),
            }),
          ]
        : []),
      ...(review
        ? [this.reviews.prompt(review)]
        : [
            t("server-orchestration.workerSummary", {
              summary: report.summary,
            }),
            t("server-orchestration.workerEvidence", {
              evidence: report.evidence,
            }),
            t("server-orchestration.files", { files: report.files }),
            t("server-orchestration.reviewInstructions"),
          ]),
      ...(assignmentId
        ? [
            t(
              task.standard_review
                ? "server-review.standardAssignment"
                : review
                  ? "server-review.assignment"
                  : "server-orchestration.scheduler.assignment",
              {
                assignmentId: review ? "current" : assignmentId,
                attempt: task.attempt,
              },
            ),
          ]
        : []),
    ].join("\n\n");
    const jobId = this.send(
      reviewer.id,
      prompt,
      `orchestration-review:${taskId}:${task.attempt}${assignmentId ? `:${assignmentId}` : ""}`,
    );
    if (assignmentId)
      this.ctx.store.run(
        "INSERT INTO orchestration_assignments(id,task_id,attempt,role,actor_session,job_id,status,report_id,created,review_id,ready_report_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        assignmentId,
        taskId,
        task.attempt,
        "reviewer",
        reviewer.id,
        jobId,
        "queued",
        review ? null : report.id,
        Date.now(),
        review?.id ?? null,
        report.id,
      );
    return this.task(taskId);
  }

  private report(actorId: string, args: any) {
    let task = this.task(String(args.taskId || ""));
    const run = this.run(task.run_id);
    const status = String(args.status || "");
    const summary = String(args.summary || "").trim();
    const evidence = String(args.evidence || "").trim();
    if (!summary)
      fail(400, "orchestration_state", "server-orchestration.state");
    let assignment: any;
    if (run.scheduling === "automatic") {
      if (!String(args.assignmentId || "").trim())
        fail(
          400,
          "orchestration_assignment_required",
          "server-orchestration.scheduler.assignmentRequired",
        );
      assignment = this.ctx.store.one(
        "SELECT a.*,j.status job_status,j.cancel FROM orchestration_assignments a LEFT JOIN jobs j ON j.id=a.job_id WHERE a.id=? AND a.task_id=? AND a.actor_session=?",
        String(args.assignmentId || ""),
        task.id,
        actorId,
      );
      if (!assignment)
        fail(
          409,
          "orchestration_stale",
          "server-orchestration.scheduler.stale",
        );
      const prior =
        status !== "progress" &&
        this.ctx.store.one(
          "SELECT * FROM orchestration_reports WHERE assignment_id=? AND status=?",
          assignment.id,
          status,
        );
      if (
        prior &&
        prior.summary === summary &&
        prior.evidence === evidence &&
        prior.files ===
          JSON.stringify(
            Array.isArray(args.files)
              ? args.files.map(String).slice(0, 100)
              : [],
          )
      )
        return { ...this.taskView(task.id), duplicate: true };
      if (
        run.status !== "active" ||
        assignment.attempt !== task.attempt ||
        assignment.status === "ended" ||
        assignment.job_status !== "running" ||
        assignment.cancel ||
        ORCHESTRATION_TERMINAL.has(task.status)
      )
        fail(
          409,
          "orchestration_stale",
          "server-orchestration.scheduler.stale",
        );
      if (
        assignment.role === "worker" &&
        status !== "progress" &&
        this.ctx.store.one(
          "SELECT 1 FROM orchestration_messages WHERE recipient_session=? AND run_id=? AND task_id=? AND read_at IS NULL AND kind<>'status' LIMIT 1",
          actorId,
          run.id,
          task.id,
        )
      )
        fail(
          409,
          "orchestration_inbox_unread",
          "server-orchestration.scheduler.unread",
        );
      // A report is itself a Runner-backed execution fact; do not wait for the periodic reconciliation.
      task = {
        ...task,
        status: assignment.role === "worker" ? "running" : "reviewing",
      };
    }
    if (actorId === task.worker_session) {
      if (
        status === "ready" &&
        task.review_enabled &&
        !task.standard_review &&
        task.review_level !== "legacy"
      )
        this.reviews.delivery(task, args.files);
      if (
        !["progress", "ready", "blocked", "failed"].includes(status) ||
        task.status !== "running"
      )
        fail(409, "orchestration_state", "server-orchestration.state");
    } else if (
      actorId === run.reviewer_session ||
      ((actorId === run.second_reviewer ||
        jsonList(run.review_pool).includes(actorId)) &&
        assignment?.review_id)
    ) {
      if (task.review_level !== "legacy") {
        this.reviews.verdict(actorId, args);
        return this.task(task.id);
      }
      if (
        !["approved", "rejected"].includes(status) ||
        task.status !== "reviewing"
      )
        fail(409, "orchestration_state", "server-orchestration.state");
    } else {
      fail(403, "orchestration_role", "server-orchestration.role");
    }
    const next = status === "progress" ? "running" : status;
    const reportId = id();
    this.ctx.store.run(
      "INSERT INTO orchestration_reports(id,task_id,attempt,actor_session,status,summary,evidence,files,created,assignment_id) VALUES(?,?,?,?,?,?,?,?,?,?)",
      reportId,
      task.id,
      task.attempt,
      actorId,
      status,
      summary,
      evidence,
      JSON.stringify(
        Array.isArray(args.files) ? args.files.map(String).slice(0, 100) : [],
      ),
      Date.now(),
      assignment?.id || null,
    );
    this.ctx.store.run(
      "UPDATE orchestration_tasks SET status=?,updated=? WHERE id=?",
      next,
      Date.now(),
      task.id,
    );
    if (assignment && status !== "progress") {
      this.ctx.store.run(
        "UPDATE orchestration_assignments SET status='ended',report_id=?,ended=?,report_error=NULL,report_error_at=NULL WHERE id=?",
        reportId,
        Date.now(),
        assignment.id,
      );
      if (status === "rejected")
        this.ctx.store.run(
          "UPDATE orchestration_tasks SET status='queued',wait_reason='repair',repair_count=repair_count+1 WHERE id=?",
          task.id,
        );
      if (
        (status !== "ready" || task.review_enabled) &&
        ["ready", "approved", "rejected", "blocked", "failed"].includes(status)
      )
        this.notify({
          ...this.task(task.id),
          repairAdvisory: status === "rejected" && task.attempt % 3 === 0,
        });
    }
    if (status === "ready" && task.worker_name) {
      this.ctx.store.run(
        "UPDATE orchestration_workers SET context_summary=?,updated=? WHERE run_id=? AND name=?",
        summary,
        Date.now(),
        run.id,
        task.worker_name,
      );
    }
    if (
      !assignment &&
      ["ready", "blocked", "failed", "approved", "rejected"].includes(status)
    ) {
      this.send(
        run.main_session,
        ownerT()("server-orchestration.reportNotification", {
          taskId: task.id,
          title: task.title,
          status,
          summary,
          evidence,
        }),
        `orchestration-report:${task.id}:${task.attempt}:${status}`,
      );
    }
    return this.task(task.id);
  }

  private complete(runId: string) {
    if (this.hasWork(runId))
      fail(409, "orchestration_no_tasks", "server-orchestration.noTasks");
    this.ctx.store.run(
      "UPDATE orchestration_runs SET status='idle',updated=? WHERE id=?",
      Date.now(),
      runId,
    );
    return this.view(runId);
  }

  private workerView(runId: string, tasks: any[]) {
    const brief = (task: any) => {
      const report = [...(task.reports || [])]
        .reverse()
        .find((item: any) => item.status === "ready");
      let files: string[] = [];
      try {
        files = report ? JSON.parse(report.files || "[]") : [];
      } catch {}
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        ...(report ? { summary: report.summary } : {}),
        ...(files.length ? { files } : {}),
      };
    };
    return this.ctx.store
      .all(
        "SELECT * FROM orchestration_workers WHERE run_id=? ORDER BY created",
        runId,
      )
      .map((worker: any) => {
        const owned = tasks.filter(
          (task) => task.worker_session === worker.session_id,
        );
        const active = this.ctx.store.one(
          "SELECT task_id FROM orchestration_assignments WHERE actor_session=? AND status IN ('queued','running')",
          worker.session_id,
        );
        const current = active
          ? owned.find((task) => task.id === active.task_id)
          : owned.find((task) => task.status === "running") ||
            (this.automatic(runId) ? null : owned.at(-1));
        const session = this.ctx.store.session(worker.session_id);
        const availability = worker.retired_at
          ? "retired"
          : owned.some((task) => task.status === "running")
            ? "running"
            : owned.some((task) => ["pending", "queued"].includes(task.status))
              ? "queued"
              : !session || session.live?.online === false
                ? "offline"
                : "idle";
        return {
          ...this.workerRecord(runId, worker.name),
          currentTask: current ? brief(current) : null,
          recentTasks: owned.slice(-5).map(brief),
          queuedTasks: tasks.filter(
            (task) =>
              ["pending", "queued"].includes(task.status) &&
              (task.worker_session === worker.session_id ||
                (!task.worker_session &&
                  task.preferred_worker === worker.name)),
          ).length,
          availability,
        };
      });
  }

  private fileCheck(runId: string, args: any) {
    const run = this.run(runId);
    const workspace = this.ctx.store.one(
      "SELECT path FROM workspaces WHERE id=?",
      run.workspace_id,
    );
    if (!workspace)
      fail(404, "orchestration_not_found", "server-orchestration.notFound");
    return checkOrchestrationFile(workspace.path, args);
  }

  view(runId: string, full = true) {
    const run = this.run(runId);
    const tasks = this.ctx.store.all(
      "SELECT * FROM orchestration_tasks WHERE run_id=? ORDER BY created",
      runId,
    );
    const enrichedTasks = tasks.map((task: any) => ({
      ...this.taskView(task.id, full),
      reports: this.ctx.store.all(
        "SELECT * FROM orchestration_reports WHERE task_id=? ORDER BY created",
        task.id,
      ),
    }));
    return {
      ...run,
      review_policy: run.standard_review ? "standard" : run.review_policy,
      review_enabled: !!run.review_enabled,
      cross_review: !!run.cross_review,
      review_pool: jsonList(run.review_pool),
      review_shares: full
        ? this.ctx.store.all(
            "SELECT name,workspace_id,path,revoked_at FROM orchestration_review_shares WHERE run_id=? ORDER BY name",
            runId,
          )
        : [],
      review_inputs: this.ctx.store.all(
        "SELECT name,path,sha256,size FROM orchestration_review_inputs WHERE run_id=?",
        run.id,
      ),
      tasks: enrichedTasks,
      workers: this.workerView(runId, enrichedTasks),
      messages: this.ctx.store.all(
        "SELECT * FROM orchestration_messages WHERE run_id=? ORDER BY created DESC LIMIT 100",
        runId,
      ),
    };
  }

  list() {
    return this.ctx.store
      .all("SELECT id FROM orchestration_runs ORDER BY created DESC")
      .map((run: any) => this.view(run.id, false));
  }

  /** Only an authenticated job may resolve "current". Never infer it from
   * the latest session assignment, a partial UUID, or a caller's jobId.
   * Ended assignments still need exact receipt replay within their own turn. */
  private reviewTurnArgs(actorId: string, jobId: string, args: any) {
    const assignment = this.ctx.store.one(
      `SELECT a.id FROM orchestration_assignments a
       JOIN jobs j ON j.id=a.job_id AND j.session_id=a.actor_session
       WHERE a.job_id=? AND a.actor_session=? AND a.task_id=?
         AND a.role='reviewer' AND a.review_id IS NOT NULL AND j.status='running' AND j.cancel=0`,
      jobId,
      actorId,
      String(args.taskId || ""),
    );
    if (!assignment)
      fail(409, "orchestration_stale", "server-orchestration.scheduler.stale");
    if (
      args.assignmentId === "current" ||
      (args.assignmentId === undefined &&
        this.task(args.taskId).review_policy === "adaptive")
    )
      return { ...args, assignmentId: assignment.id };
    if (args.assignmentId !== assignment.id)
      fail(
        409,
        "orchestration_assignment_mismatch",
        "server-review.wrongAssignment",
      );
    return args;
  }

  call(
    actorId: string,
    tool: string,
    args: any,
    jobId?: string,
    signal?: AbortSignal,
  ) {
    try {
      if (
        jobId &&
        [
          "orchestrator_review_plan",
          "orchestrator_review_clarify",
          "orchestrator_review_read",
          "orchestrator_review_submit",
          "orchestrator_report",
        ].includes(tool) &&
        independentReview(this.ctx.store.session(actorId))
      )
        args = this.reviewTurnArgs(actorId, jobId, args);
      if (tool === "orchestrator_review_clarify") {
        if (!jobId || !independentReview(this.ctx.store.session(actorId)))
          fail(403, "orchestration_role", "server-orchestration.role");
        // No transaction spans generation. Recheck the live assignment on return.
        return this.questions.ask(
          () => this.reviews.clarification(actorId, args),
          signal,
        );
      }
      if (tool === "orchestrator_review_reply") {
        return this.ctx.store.atomic(() => {
          const result = this.reviews.reply(actorId, args, jobId);
          this.tick();
          return result;
        });
      }
      if (tool === "orchestrator_review_read")
        return this.reviews.read(actorId, args) as any;
      if (
        jobId &&
        tool === "orchestrator_report" &&
        !independentReview(this.ctx.store.session(actorId)) &&
        this.task(String(args.taskId || "")).review_policy === "adaptive"
      ) {
        const bound = this.ctx.store.one(
          `SELECT a.id FROM orchestration_assignments a
          JOIN jobs j ON j.id=a.job_id AND j.session_id=a.actor_session
          WHERE a.role='worker' AND a.job_id=? AND a.actor_session=? AND a.task_id=? AND j.status='running' AND j.cancel=0`,
          jobId,
          actorId,
          String(args.taskId || ""),
        );
        if (
          !bound ||
          (args.assignmentId !== undefined &&
            args.assignmentId !== "current" &&
            args.assignmentId !== bound.id)
        )
          fail(
            409,
            "orchestration_stale",
            "server-orchestration.scheduler.stale",
          );
        args = { ...args, assignmentId: bound.id };
      }
      return this.ctx.store.atomic(() => {
        if (
          tool === "orchestrator_decide" &&
          jobId &&
          !this.ctx.store.one(
            "SELECT 1 FROM jobs WHERE id=? AND session_id=? AND status='running' AND cancel=0",
            jobId,
            actorId,
          )
        )
          fail(409, "orchestration_stale", "server-review.decisionStale");
        const result = this.execute(actorId, tool, args);
        if (
          ![
            "orchestrator_status",
            "orchestrator_workers",
            "orchestrator_inbox",
            "orchestrator_report_read",
            "orchestrator_run_create",
          ].includes(tool)
        )
          this.tick();
        if (
          result?.id &&
          this.ctx.store.one(
            "SELECT 1 FROM orchestration_tasks WHERE id=?",
            result.id,
          )
        )
          return { ...result, ...this.taskView(result.id) };
        return result;
      });
    } catch (error) {
      // The rejected report transaction rolled back. Keep only a bounded
      // diagnostic code, never its evidence or an untrusted error string.
      if (tool === "orchestrator_report") {
        const code = (error as any)?.code;
        if (
          [
            "orchestration_assignment_required",
            "orchestration_assignment_mismatch",
            "orchestration_inbox_unread",
            "orchestration_verification",
            "orchestration_stale",
            "orchestration_state",
          ].includes(code)
        ) {
          const a = this.ctx.store.one(
            `SELECT a.id FROM orchestration_assignments a JOIN jobs j ON j.id=a.job_id
            WHERE a.actor_session=? AND a.task_id=? AND a.status IN ('queued','running') AND j.status='running' AND j.cancel=0
              AND (? IS NULL OR a.job_id=?)`,
            actorId,
            String(args.taskId || ""),
            jobId ?? null,
            jobId ?? null,
          );
          if (a)
            this.ctx.store.run(
              "UPDATE orchestration_assignments SET report_error=?,report_error_at=? WHERE id=?",
              code,
              Date.now(),
              a.id,
            );
        }
      }
      throw error;
    }
  }

  private execute(actorId: string, tool: string, args: any) {
    if (
      independentReview(this.ctx.store.session(actorId)) &&
      !isReviewTool(tool)
    )
      fail(403, "orchestration_role", "server-orchestration.role");
    if (
      tool === "orchestrator_review_submit" ||
      tool === "orchestrator_report"
    ) {
      const previous = this.reviews.duplicate(actorId, tool, args);
      if (previous) return previous;
    }
    if (tool === "orchestrator_review_plan")
      return this.reviews.plan(actorId, args);
    if (tool === "orchestrator_review_submit")
      return this.reviews.submit(actorId, args);
    if (tool === "orchestrator_run_create") {
      if (args.mainSessionId && args.mainSessionId !== actorId)
        fail(403, "orchestration_role", "server-orchestration.role");
      const main = this.session(String(args.mainSessionId || actorId));
      return this.createRun(
        ownerUser(),
        main.id,
        args.reviewerProfileId,
        args.workerProfileId,
        args.scheduling || "automatic",
      );
    }
    if (tool === "orchestrator_report") return this.report(actorId, args);
    if (tool === "orchestrator_message_send")
      return this.sendMessage(actorId, args);
    if (["orchestrator_inbox", "orchestrator_inbox_ack"].includes(tool))
      return this.inbox(actorId, args, tool === "orchestrator_inbox_ack");
    const actor = this.ctx.store.session(actorId);
    const runId = String(
      args.runId ||
        actor?.orchestration?.runId ||
        this.ctx.store.one(
          "SELECT id FROM orchestration_runs WHERE main_session=?",
          actorId,
        )?.id ||
        "",
    );
    const run = this.run(runId);
    const isMain = run.main_session === actorId;
    const isWorker =
      (actor?.orchestration?.runId === runId &&
        actor.orchestration?.role === "worker") ||
      !!this.ctx.store.one(
        "SELECT 1 FROM orchestration_workers WHERE run_id=? AND session_id=?",
        runId,
        actorId,
      );
    const isReviewer =
      run.reviewer_session === actorId ||
      run.second_reviewer === actorId ||
      jsonList(run.review_pool).includes(actorId);
    if (isReviewer && actor?.orchestration?.independentReview) {
      const current = this.ctx.store.one(
        `SELECT v.plan,v.ready_id,v.level,t.review_policy FROM orchestration_reviews v JOIN orchestration_tasks t ON t.id=v.task_id JOIN orchestration_assignments a ON a.review_id=v.id WHERE a.actor_session=? AND a.status IN ('queued','running')`,
        actorId,
      );
      if (
        !(tool === "orchestrator_status" && args.self === true) &&
        !(
          tool === "orchestrator_report_read" &&
          (current?.plan ||
            (current?.review_policy === "adaptive" &&
              current?.level !== "L3")) &&
          current.ready_id === args.reportId
        )
      )
        fail(403, "orchestration_role", "server-orchestration.role");
    }
    if (tool === "orchestrator_report_read") {
      const report = this.ctx.store.one(
        "SELECT r.*,t.run_id,t.worker_session FROM orchestration_reports r JOIN orchestration_tasks t ON t.id=r.task_id WHERE r.id=?",
        String(args.reportId || ""),
      );
      if (
        !report ||
        report.run_id !== runId ||
        (!isMain && !isReviewer && report.worker_session !== actorId)
      )
        fail(403, "orchestration_role", "server-orchestration.role");
      const offset =
        Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
      return {
        ...report,
        evidence: report.evidence.slice(offset, offset + 8000),
        nextOffset:
          offset + 8000 < report.evidence.length ? offset + 8000 : null,
      };
    }
    if (tool === "orchestrator_file_check") {
      if (!isMain && !isWorker && !isReviewer)
        fail(403, "orchestration_role", "server-orchestration.role");
      return this.fileCheck(runId, args);
    }
    if (tool === "orchestrator_status" || tool === "orchestrator_workers") {
      if (
        !isMain &&
        !isWorker &&
        (tool !== "orchestrator_status" || !isReviewer)
      )
        fail(403, "orchestration_role", "server-orchestration.role");
      if (tool === "orchestrator_status") {
        if (args.self === true) {
          const assignment =
            this.ctx.store.one(
              "SELECT id,task_id,attempt,role FROM orchestration_assignments WHERE actor_session=? AND status IN ('queued','running')",
              actorId,
            ) || null;
          return {
            id: run.id,
            scheduling: run.scheduling,
            review_policy: assignment
              ? this.task(assignment.task_id).standard_review
                ? "standard"
                : this.task(assignment.task_id).review_policy
              : run.standard_review
                ? "standard"
                : run.review_policy,
            review_enabled: assignment
              ? !!this.task(assignment.task_id).review_enabled
              : !!run.review_enabled,
            role: isMain ? "main" : isReviewer ? "reviewer" : "worker",
            assignment,
          };
        }
        const view = this.view(runId, false);
        if (
          run.scheduling === "automatic" &&
          run.review_policy === "adaptive"
        ) {
          if (args.taskId !== undefined) {
            const chosen = view.tasks.find(
              (item: any) => item.id === args.taskId,
            );
            if (!chosen)
              fail(
                404,
                "orchestration_not_found",
                "server-orchestration.notFound",
              );
            return {
              id: run.id,
              status: run.status,
              tasks: [
                {
                  ...chosen,
                  reports: chosen.reports
                    .slice(-3)
                    .map(({ evidence, ...rest }: any) => rest),
                },
              ],
            };
          }
          const { messages, workers, tasks, ...top } = view;
          return {
            ...top,
            workers: workers.map((w: any) => ({
              name: w.name,
              session_id: w.session_id,
              status: w.status,
              agent: w.agent,
              currentTask: w.currentTask?.id,
            })),
            messages: messages
              .slice(0, 5)
              .map((m: any) => ({ ...m, body: m.body.slice(0, 240) })),
            tasks: tasks.map((item: any) => {
              const report = item.reports.at(-1);
              const {
                id,
                title,
                status,
                attempt,
                repair_count,
                repair_streak,
                wait_reason,
                wait_detail,
                review_retry_at,
                worker_name,
                depends_on,
                review_outputs,
              } = item;
              return {
                id,
                title: title.slice(0, 100),
                ...(isMain
                  ? {
                      decisionToken: item.decisionToken,
                      acceptanceMode: item.acceptance_mode,
                      decision: item.decisions.at(-1)?.action,
                      releasedDependencies: item.released_dependencies,
                    }
                  : {}),
                status,
                attempt,
                repair_count,
                repair_streak,
                wait_reason,
                wait_detail: wait_detail?.slice(0, 160),
                review_retry_at,
                worker_name,
                depends_on,
                review_outputs,
                reportId: report?.id,
                summary: report?.summary?.slice(0, 180),
              };
            }),
          };
        }
        return run.scheduling === "automatic"
          ? {
              ...view,
              workers: view.workers.map((w: any) => ({
                ...w,
                instructions: w.instructions.slice(0, 1000),
                context_summary: (w.context_summary || "").slice(0, 600),
                currentTask: w.currentTask
                  ? {
                      ...w.currentTask,
                      summary: w.currentTask.summary?.slice(0, 600),
                    }
                  : null,
                recentTasks: w.recentTasks.slice(-3).map((t: any) => ({
                  ...t,
                  summary: t.summary?.slice(0, 600),
                })),
              })),
              messages: view.messages.slice(0, 10).map((m: any) => ({
                ...m,
                body: m.body.slice(0, 600),
                chars: m.body.length,
              })),
              tasks: view.tasks.map((t: any) => ({
                ...t,
                prompt: t.prompt.slice(0, 1000),
                assignments: t.assignments.slice(-3),
                reports: t.reports.slice(-3).map((r: any) => ({
                  ...r,
                  summary: r.summary.slice(0, 600),
                  evidence: undefined,
                })),
              })),
            }
          : view;
      }
      return this.view(runId).workers.map((w: any) =>
        run.scheduling === "automatic"
          ? {
              ...w,
              instructions: w.instructions.slice(0, 1000),
              context_summary: (w.context_summary || "").slice(0, 600),
              currentTask: w.currentTask
                ? {
                    ...w.currentTask,
                    summary: w.currentTask.summary?.slice(0, 600),
                  }
                : null,
              recentTasks: w.recentTasks
                .slice(-3)
                .map((t: any) => ({ ...t, summary: t.summary?.slice(0, 600) })),
            }
          : w,
      );
    }
    if (!isMain) fail(403, "orchestration_role", "server-orchestration.role");
    if (tool === "orchestrator_scheduler_enable") {
      if (
        !["active", "idle", "completed"].includes(run.status) ||
        this.ctx.store.one(
          `SELECT 1 FROM jobs j JOIN sessions s ON s.id=j.session_id WHERE json_extract(s.data,'$.orchestration.runId')=?
          AND j.session_id<>? AND j.status IN ('running','queued','pending') LIMIT 1`,
          runId,
          actorId,
        )
      )
        fail(
          409,
          "orchestration_state",
          "server-orchestration.scheduler.upgradeBusy",
        );
      this.ctx.store.run(
        "UPDATE orchestration_runs SET scheduling='automatic',updated=? WHERE id=?",
        Date.now(),
        runId,
      );
      // Only an explicit, quiescent upgrade reconciles old business states. It never replays the old execution.
      this.ctx.store.run(
        "UPDATE orchestration_tasks SET status='failed',wait_reason='missing_report' WHERE run_id=? AND status='running'",
        runId,
      );
      for (const task of this.ctx.store.all(
        "SELECT id,attempt FROM orchestration_tasks WHERE run_id=? AND status='reviewing'",
        runId,
      )) {
        const report = this.ctx.store.one(
          "SELECT 1 FROM orchestration_reports WHERE task_id=? AND attempt=? AND status='ready'",
          task.id,
          task.attempt,
        );
        this.ctx.store.run(
          "UPDATE orchestration_tasks SET status=?,wait_reason=? WHERE id=?",
          report ? "ready" : "failed",
          report ? "reviewer" : "missing_report",
          task.id,
        );
      }
      const main = this.session(actorId);
      main.orchestration = { ...main.orchestration!, scheduling: "automatic" };
      this.ctx.store.save(main);
      return this.view(runId);
    }
    if (
      [
        "orchestrator_dispatch",
        "orchestrator_decide",
        "orchestrator_review",
        "orchestrator_task_cancel",
      ].includes(tool) &&
      this.task(String(args.taskId || "")).run_id !== runId
    )
      fail(403, "orchestration_role", "server-orchestration.role");
    if (tool === "orchestrator_decide") {
      const task = this.task(args.taskId);
      decide(this.ctx.store, run, task, actorId, args);
      return this.taskView(task.id);
    }
    if (tool === "orchestrator_worker_ensure")
      return this.ensureWorker(runId, args);
    if (tool === "orchestrator_task_cancel")
      return this.cancelTask(String(args.taskId || ""), args);
    if (tool === "orchestrator_task_create") {
      const task = this.createTask(runId, args);
      return args.dispatch === false ? task : this.dispatch(task.id);
    }
    if (tool === "orchestrator_dispatch")
      return this.dispatch(String(args.taskId || ""), args);
    if (tool === "orchestrator_review")
      return this.review(String(args.taskId || ""));
    if (tool === "orchestrator_complete") return this.complete(runId);
    fail(400, "orchestration_state", "server-orchestration.state");
  }
}
