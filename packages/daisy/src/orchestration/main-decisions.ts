import { z } from "zod";
import { id, hash, type Store } from "../store/index.ts";
import { LocalizedError } from "../app/errors.ts";
import { jsonList } from "./allocation.ts";
import { settledReadyId } from "./recovery.ts";
import { redact } from "../observe/redact.ts";

const taskIds = z.array(z.string().min(1).max(200)).max(50);
const input = z
  .object({
    runId: z.string().optional(),
    taskId: z.string().min(1),
    decisionToken: z.string().min(1),
    action: z.enum(["accept", "partial", "rework", "revise"]),
    reason: z.string().trim().min(1).max(3000),
    releaseTasks: taskIds.min(1).optional(),
    dependsOn: taskIds.optional(),
    acceptanceMode: z.enum(["auto", "main"]).optional(),
    prompt: z.string().trim().min(1).max(16000).optional(),
    acceptance: z.string().trim().min(1).max(8000).optional(),
  })
  .strict();

function invalid(): never {
  throw new LocalizedError(
    409,
    "orchestration_state",
    "server-review.decisionInvalid",
  );
}
function stale(): never {
  throw new LocalizedError(
    409,
    "orchestration_stale",
    "server-review.decisionStale",
  );
}

function current(s: Store, task: any) {
  const review =
    task.attempt &&
    s.one(
      "SELECT id,status,ready_id,verdict_id FROM orchestration_reviews WHERE task_id=? AND attempt=? ORDER BY rowid DESC LIMIT 1",
      task.id,
      task.attempt,
    );
  const ready = task.attempt ? settledReadyId(s, task.id) : null;
  const token = hash(
    JSON.stringify([
      task.run_id,
      task.id,
      task.attempt,
      task.status,
      task.decision_revision,
      task.review_enabled,
      task.depends_on,
      ready,
      review?.id,
      review?.status,
      review?.verdict_id,
    ]),
  ).slice(0, 20);
  return { review, ready, token };
}

export function decisionView(s: Store, task: any, full: boolean) {
  const history = task.decision_revision
    ? s
        .all(
          "SELECT action,reason,actor_session,attempt,ready_id,verdict_id,changes,created FROM orchestration_decisions WHERE task_id=? ORDER BY rowid DESC" +
            (full ? "" : " LIMIT 1"),
          task.id,
        )
        .reverse()
    : [];
  const closed = [
    "approved",
    "accepted",
    "delivered",
    "cancelled",
    "superseded",
  ].includes(task.status);
  return {
    decisionToken: closed ? undefined : current(s, task).token,
    decisions: history.map(({ changes, ...entry }: any) => ({
      ...entry,
      ...(entry.action === "partial"
        ? { releaseTasks: JSON.parse(changes).releaseTasks }
        : {}),
      ...(full ? { changes } : {}),
    })),
  };
}

function assigned(s: Store, key: string) {
  return s.one(
    "SELECT 1 FROM orchestration_assignments WHERE task_id=? AND status IN ('queued','running')",
    key,
  );
}
function validateGraph(s: Store, task: any, keys: string[]) {
  // Follow replacements too. A reference supplies context only, never a dependency.
  const seen = new Set<string>();
  const todo = [...keys];
  if (keys.some((k) => jsonList(task.reference_tasks).includes(k))) invalid();
  while (todo.length) {
    const key = todo.pop()!;
    if (key === task.id) invalid();
    if (seen.has(key)) continue;
    seen.add(key);
    const d = s.one(
      "SELECT status,depends_on,superseded_by FROM orchestration_tasks WHERE id=? AND run_id=?",
      key,
      task.run_id,
    );
    if (!d || d.status === "cancelled") invalid();
    if (d.status === "superseded" && d.superseded_by)
      todo.push(d.superseded_by);
    else todo.push(...jsonList(d.depends_on));
  }
}

// Called inside the authenticated service transaction. The scheduler only
// consumes explicit instructions. Review rows and worker receipts stay intact.
export function decide(
  s: Store,
  run: any,
  task: any,
  actor: string,
  raw: unknown,
) {
  const parsed = input.safeParse(raw);
  if (
    !parsed.success ||
    run.main_session !== actor ||
    run.id !== task.run_id ||
    run.scheduling !== "automatic" ||
    run.status !== "active"
  )
    invalid();
  const { action, reason, decisionToken, taskId, runId, ...change } =
    parsed.data;
  const { ready, review, token } = current(s, task);
  if (token !== decisionToken) stale();
  const note = redact(reason);
  const now = Date.now();
  const waiting =
    ["pending", "queued"].includes(task.status) && !assigned(s, taskId);
  const fresh = waiting && !task.attempt;
  const automaticRepair =
    waiting && task.attempt > 0 && review?.status === "rejected";
  const canSettle =
    ["decision", "review_wait", "rejected"].includes(task.status) ||
    automaticRepair;
  const hasScope =
    change.prompt !== undefined || change.acceptance !== undefined;
  if ((action === "partial") !== !!change.releaseTasks) invalid();
  if (
    (action === "accept" || action === "partial") &&
    (change.dependsOn || hasScope || change.acceptanceMode)
  )
    invalid();
  if (action === "revise") {
    if (
      !Object.keys(change).length ||
      (!fresh &&
        !(
          change.acceptanceMode &&
          !hasScope &&
          !change.dependsOn &&
          (["running", "ready", "reviewing"].includes(task.status) ||
            automaticRepair)
        ))
    )
      invalid();
  } else {
    if (
      !canSettle ||
      !ready ||
      assigned(s, taskId) ||
      task.wait_reason === "snapshot_stale" ||
      (task.review_enabled &&
        (!review ||
          review.ready_id !== ready ||
          !["blocked", "approved", "rejected"].includes(review.status)))
    )
      stale();
    // An explicit strict review contract still needs its independent pass.
    if (
      action !== "rework" &&
      task.review_enabled &&
      !task.standard_review &&
      (task.review_policy !== "adaptive" ||
        task.review_level === "L3" ||
        task.review_runtime ||
        ["read", "run"].includes(task.review_requirement) ||
        jsonList(task.review_inputs).length) &&
      (action === "partial" || review.status !== "approved")
    )
      invalid();
  }
  if (hasScope && !task.standard_review && task.review_enabled) invalid();
  if (
    change.acceptanceMode &&
    task.review_level === "legacy" &&
    task.review_enabled
  )
    invalid();
  if (change.dependsOn) {
    const keys = [...new Set(change.dependsOn)];
    validateGraph(s, task, keys);
    const selected = JSON.parse(task.output_dependencies);
    const remaining = Object.fromEntries(
      Object.entries(selected).filter(([k]) => keys.includes(k)),
    );
    s.run(
      "UPDATE orchestration_tasks SET depends_on=?,output_dependencies=?,main_releases='{}',dependency_gate=NULL,dependency_recovery=NULL,wait_reason=NULL,wait_detail=NULL,notified_reason=NULL WHERE id=?",
      JSON.stringify(keys),
      JSON.stringify(remaining),
      taskId,
    );
  }
  if (hasScope) {
    // Replacing the acceptance text also retires the prior expandable criteria.
    s.run(
      "UPDATE orchestration_tasks SET prompt=?,acceptance=?,review_criteria=?,review_brief=NULL,optional_checks=NULL,main_releases='{}',dependency_gate=NULL,dependency_recovery=NULL WHERE id=?",
      change.prompt ?? task.prompt,
      change.acceptance ?? task.acceptance,
      change.acceptance
        ? JSON.stringify([change.acceptance])
        : task.review_criteria,
      taskId,
    );
  }
  if (change.acceptanceMode)
    s.run(
      "UPDATE orchestration_tasks SET acceptance_mode=? WHERE id=?",
      change.acceptanceMode,
      taskId,
    );
  if (action === "partial") {
    for (const target of new Set(change.releaseTasks)) {
      const d = s.one(
        "SELECT * FROM orchestration_tasks WHERE id=? AND run_id=?",
        target,
        run.id,
      );
      if (
        !d ||
        d.attempt ||
        !["queued", "pending"].includes(d.status) ||
        assigned(s, target) ||
        !jsonList(d.depends_on).includes(taskId) ||
        Object.hasOwn(JSON.parse(d.output_dependencies), taskId)
      )
        invalid();
      const releases = JSON.parse(d.main_releases);
      releases[taskId] = {
        taskId,
        attempt: task.attempt,
        readyId: ready,
        reason: note,
      };
      s.run(
        "UPDATE orchestration_tasks SET main_releases=?,decision_revision=decision_revision+1,dependency_gate=NULL,dependency_recovery=NULL,wait_reason=NULL,wait_detail=NULL,notified_reason=NULL,updated=? WHERE id=?",
        JSON.stringify(releases),
        now,
        target,
      );
    }
    // Let readers get their reservations before a repair can overwrite inputs.
    if (automaticRepair)
      s.run(
        "UPDATE orchestration_tasks SET status='decision',wait_reason='main_decision',wait_detail=NULL WHERE id=?",
        taskId,
      );
  } else if (action === "accept") {
    const status = !task.review_enabled
      ? "delivered"
      : !task.standard_review && review.status === "approved"
        ? "approved"
        : "accepted";
    s.run(
      "UPDATE orchestration_tasks SET status=?,wait_reason=NULL,wait_detail=NULL,notified_reason=NULL,review_recovery=NULL,dependency_gate=NULL WHERE id=?",
      status,
      taskId,
    );
  } else if (action === "rework") {
    s.run(
      "UPDATE orchestration_tasks SET status='queued',wait_reason='repair',wait_detail=NULL,notified_reason=NULL,review_recovery=NULL,dependency_gate=NULL,dependency_recovery=NULL,rework_scope=?,repair_count=repair_count+? WHERE id=?",
      note,
      Number(review?.status !== "rejected"),
      taskId,
    );
  }
  const previous =
    hasScope || change.dependsOn
      ? {
          prompt: task.prompt,
          acceptance: task.acceptance,
          criteria: task.review_criteria,
          dependsOn: task.depends_on,
        }
      : undefined;
  s.run(
    "INSERT INTO orchestration_decisions(id,task_id,actor_session,attempt,ready_id,verdict_id,action,reason,changes,created) VALUES(?,?,?,?,?,?,?,?,?,?)",
    id(),
    taskId,
    actor,
    task.attempt,
    ready,
    review?.verdict_id ?? null,
    action,
    note,
    JSON.stringify({ ...change, previous }),
    now,
  );
  s.run(
    "UPDATE orchestration_tasks SET decision_revision=decision_revision+1,updated=? WHERE id=?",
    now,
    taskId,
  );
}
