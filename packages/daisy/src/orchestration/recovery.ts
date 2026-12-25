import { hash, type Store } from "../store/index.ts";
import { redact } from "../observe/redact.ts";
import {
  activeClaims,
  jsonList,
  outputClaims,
  overlaps,
  writeClaims,
} from "./allocation.ts";
import { id } from "../store/index.ts";
import type {
  VerificationRequest,
  VerificationResult,
} from "./verification-backend.ts";

// The persisted receipt identifies the delivery, not a reviewer session. A
// later worker attempt, cancelled job or superseded order cannot inherit it.
export const receipt = `FROM orchestration_tasks t
  JOIN orchestration_assignments a ON a.task_id=t.id AND a.attempt=t.attempt
    AND a.role='worker' AND a.actor_session=t.worker_session AND a.status='ended'
  JOIN jobs j ON j.id=a.job_id AND j.session_id=a.actor_session AND j.status='completed' AND j.cancel=0
  JOIN orchestration_reports p ON p.id=a.report_id AND p.assignment_id=a.id
    AND p.task_id=t.id AND p.attempt=t.attempt AND p.actor_session=a.actor_session AND p.status='ready'`;
const withdrawn = `EXISTS(SELECT 1 FROM orchestration_review_shares g
  WHERE g.run_id=t.run_id AND g.revoked_at IS NOT NULL
    AND g.name IN (SELECT value FROM json_each(t.review_inputs)))`;

export function settledReadyId(s: Store, taskId: string): string | null {
  return s.one(`SELECT p.id ${receipt} WHERE t.id=?`, taskId)?.id ?? null;
}

// Reference edges carry text only. They never reserve input files, satisfy
// depends_on or transfer an upstream approval to the receiving assignment.
export function referenceSummaries(s: Store, task: any) {
  const summaries: { taskId: string; reportId: string; summary: string }[] = [];
  for (const key of new Set(jsonList(task.reference_tasks))) {
    if (key === task.id) continue;
    const row = s.one(
      `SELECT p.id,p.summary ${receipt} WHERE t.run_id=? AND t.id=?
       AND t.status IN ('ready','reviewing','review_wait','approved','accepted','decision','delivered')`,
      task.run_id,
      key,
    );
    if (row)
      summaries.push({
        taskId: key,
        reportId: row.id,
        summary: redact(row.summary).slice(0, 600),
      });
  }
  return summaries;
}

type Phase = { id: string; status: "planning" | "verdict" | "validating" };
type Pin = { name: string; sha256: string | null };
type Recovery = {
  attempt: number;
  ready: string | null;
  retries: number;
  notified?: string;
  next?: number;
  phase?: Phase;
  inputs?: Pin[];
  manual?: boolean;
};
export const retryDelays = [30_000, 120_000];
export const transientVerification = new Set([
  "verification_unavailable",
  "verification_backend_error",
]);
function pins(s: Store, task: any) {
  return s.all(
    `SELECT name,path,sha256,size FROM orchestration_review_inputs
     WHERE run_id=? AND name IN (SELECT value FROM json_each(?)) ORDER BY name`,
    task.run_id,
    task.review_inputs,
  );
}

// Called in the same transaction as closing a reviewer assignment or a
// verification attempt. Never derive retries from model-authored prose.
export function parkReview(
  s: Store,
  taskId: string,
  code: string,
  detail?: string,
  notify?: (task: any) => void,
  options: { cause?: string; phase?: Phase } = {},
) {
  const task = s.one(
    `SELECT t.*,${withdrawn} AS withdrawn FROM orchestration_tasks t WHERE t.id=? AND review_enabled=1
     AND review_policy='adaptive' AND status IN ('ready','reviewing')`,
    taskId,
  );
  if (!task) return;
  const now = Date.now();
  const ready = settledReadyId(s, taskId);
  const prior: Recovery | null = JSON.parse(task.review_recovery || "null");
  const same =
    prior?.attempt === task.attempt && prior?.ready === ready ? prior : null;
  const state: Recovery = {
    attempt: task.attempt,
    ready,
    retries: same?.retries ?? 0,
    notified: same?.notified,
  };
  const cause = task.withdrawn ? "share_unavailable" : (options.cause ?? code);
  const temporary = transientVerification.has(cause);
  const reason = temporary
    ? "environment_error"
    : code === "snapshot_invalid" || cause === "share_unavailable"
      ? "snapshot_stale"
      : code;
  let issue = reason;
  if (ready && reason === "input_missing") {
    const rows = pins(s, task);
    const unbound = rows.filter((row) => row.size == null);
    if (unbound.length) {
      state.inputs = rows.map(({ name, sha256 }) => ({ name, sha256 }));
      issue = hash(JSON.stringify([reason, options.cause, unbound]));
      for (const input of unbound)
        s.run(
          "UPDATE orchestration_review_inputs SET input_recovery=? WHERE run_id=? AND name=? AND size IS NULL AND input_recovery IS NULL",
          JSON.stringify({ next: now + retryDelays[0], tries: 0 }),
          task.run_id,
          input.name,
        );
    }
  }
  if (ready && reason !== "snapshot_stale" && (temporary || options.phase)) {
    const run = s.one(
      "SELECT review_cooldown FROM orchestration_runs WHERE id=?",
      task.run_id,
    );
    if (state.retries < retryDelays.length)
      state.next = Math.max(
        now + retryDelays[state.retries],
        run.review_cooldown,
      );
    state.phase = options.phase;
    // A transient comparison failure must not repeat a successful check.
    if (temporary && !state.phase) {
      const v = s.one(
        `SELECT id,submission,verdict_id FROM orchestration_reviews
         WHERE task_id=? AND ready_id=? ORDER BY rowid DESC LIMIT 1`,
        taskId,
        ready,
      );
      if (v?.submission && !v.verdict_id)
        state.phase = { id: v.id, status: "validating" };
    }
  }
  // An outstanding wait is visible on the task. Wake the coordinator only
  // for actionable gaps or once the automatic retry budget is exhausted.
  const signal = !state.next && state.notified !== issue;
  const coalescedReviewWait = !!(
    state.inputs &&
    s.one(
      `SELECT 1 FROM orchestration_tasks WHERE run_id=? AND id<>? AND status='review_wait'
       AND wait_reason=? AND json_extract(review_recovery,'$.notified')=? LIMIT 1`,
      task.run_id,
      task.id,
      reason,
      issue,
    )
  );
  if (signal) state.notified = issue;
  const value =
    cause === "share_unavailable" ? cause : detail?.slice(0, 240) || null;
  s.run(
    `UPDATE orchestration_tasks SET status='review_wait',wait_reason=?,wait_detail=?,
       review_recovery=?,updated=? WHERE id=?`,
    reason,
    value,
    reason === "snapshot_stale" ? null : JSON.stringify(state),
    now,
    taskId,
  );
  if (signal)
    notify?.({
      ...task,
      status: "review_wait",
      wait_reason: reason,
      wait_detail: value,
      coalescedReviewWait,
    });
}

// Explicit user/coordinator repair requests still need a current receipt
// and the same write exclusion as automatic recovery. Never enqueue a worker.
export function requestReviewRetry(s: Store, task: any) {
  if (task.status !== "review_wait" || task.wait_reason === "snapshot_stale")
    return false;
  const state: Recovery | null = JSON.parse(task.review_recovery || "null");
  if (
    !state?.ready ||
    state.attempt !== task.attempt ||
    !s.one(
      `SELECT 1 ${receipt} WHERE t.id=? AND p.id=? AND NOT ${withdrawn}`,
      task.id,
      state.ready,
    )
  )
    return false;
  return !!s.run(
    `UPDATE orchestration_tasks SET review_recovery=?,updated=?
       WHERE id=? AND status='review_wait' AND review_recovery=? AND attempt=?`,
    JSON.stringify({ ...state, manual: true }),
    Date.now(),
    task.id,
    task.review_recovery,
    task.attempt,
  ).changes;
}

// A registration or filename alone is not a signal. Only a completed
// freeze sets size and the full content hash in the project's input registry.
function available(s: Store, task: any, expected: Pin[]) {
  const rows = pins(s, task);
  return (
    rows.length === expected.length &&
    rows.length === jsonList(task.review_inputs).length &&
    rows.every(
      (row, i) =>
        row.name === expected[i].name &&
        row.size != null &&
        /^[0-9a-f]{64}$/.test(row.sha256) &&
        (!expected[i].sha256 || expected[i].sha256 === row.sha256),
    )
  );
}

// The scheduler holds BEGIN IMMEDIATE. Claim a wake and restore its phase
// atomically so duplicate ticks and process restarts cannot double-submit.
export function resumeReviews(
  s: Store,
  run: any,
  busy: (task: any) => boolean,
  notify: (task: any) => void,
) {
  const now = Date.now();
  // A revoked grant is permanent. A replacement must explicitly select a
  // different authorized version, even if a prior check already finished.
  for (const task of s.all(
    `SELECT t.* FROM orchestration_tasks t WHERE t.run_id=? AND t.status='review_wait'
     AND t.review_policy='adaptive' AND t.wait_reason<>'snapshot_stale' AND ${withdrawn}`,
    run.id,
  )) {
    s.run(
      `UPDATE orchestration_tasks SET review_recovery=NULL,wait_reason='snapshot_stale',
      wait_detail='share_unavailable',updated=? WHERE id=?`,
      now,
      task.id,
    );
    notify({
      ...task,
      review_recovery: null,
      wait_reason: "snapshot_stale",
      wait_detail: "share_unavailable",
    });
  }
  // A clarification has its own worker turn, not an assignment to rerun.
  // Notify on the latest unanswered question only, including after restart.
  for (const task of s.all(
    `SELECT t.*,q.id questionId ${receipt}
     JOIN orchestration_clarifications q ON q.task_id=t.id AND q.worker_session=t.worker_session AND q.ready_id=p.id
     JOIN jobs asked ON asked.session_id=q.worker_session AND asked.request_id='review-question:'||q.id
     WHERE t.run_id=? AND t.status='review_wait' AND t.wait_reason='clarification'
       AND q.review_id=json_extract(t.review_recovery,'$.phase.id') AND p.id=json_extract(t.review_recovery,'$.ready')
       AND json_extract(t.review_recovery,'$.manual') IS NULL AND q.answer IS NULL
       AND q.id IS NOT json_extract(t.review_recovery,'$.alerted')
       AND q.rowid=(SELECT max(rowid) FROM orchestration_clarifications x WHERE x.review_id=q.review_id)
       AND asked.status NOT IN ('queued','pending','running','appended')`,
    run.id,
  )) {
    s.run(
      "UPDATE orchestration_tasks SET review_recovery=json_set(review_recovery,'$.alerted',?),updated=? WHERE id=?",
      task.questionId,
      now,
      task.id,
    );
    notify(task);
  }
  for (const task of s.all(
    `SELECT t.*,p.id ready_id ${receipt} WHERE t.run_id=? AND t.status='review_wait'
     AND t.review_enabled=1 AND t.review_policy='adaptive'
     AND (json_extract(t.review_recovery,'$.manual')=1 OR json_extract(t.review_recovery,'$.next')<=?
          OR json_extract(t.review_recovery,'$.inputs') IS NOT NULL)
     AND NOT EXISTS(SELECT 1 FROM orchestration_assignments a WHERE a.task_id=t.id AND a.status IN ('queued','running'))
     AND NOT EXISTS(SELECT 1 FROM orchestration_reviews v WHERE v.task_id=t.id AND v.status IN ('freezing','planning','checking','verdict','validating'))`,
    run.id,
    now,
  )) {
    const state: Recovery = JSON.parse(task.review_recovery);
    if (state.ready !== task.ready_id || state.attempt !== task.attempt)
      continue;
    if (!state.manual) {
      if (state.inputs) {
        if (
          task.wait_reason !== "input_missing" ||
          !available(s, task, state.inputs)
        )
          continue;
      } else if (
        !state.next ||
        state.next > now ||
        run.review_cooldown > now ||
        state.retries >= retryDelays.length
      )
        continue;
    }
    if (busy(task)) continue;
    const phase = state.phase;
    if (
      phase &&
      !s.run(
        `UPDATE orchestration_reviews SET status=?,updated=?,reason=NULL
       WHERE id=? AND task_id=? AND attempt=? AND ready_id=? AND status='blocked' AND verdict_id IS NULL
       AND id=(SELECT id FROM orchestration_reviews WHERE task_id=? AND attempt=? ORDER BY rowid DESC LIMIT 1)`,
        phase.status,
        now,
        phase.id,
        task.id,
        task.attempt,
        state.ready,
        task.id,
        task.attempt,
      ).changes
    )
      continue;
    if (state.next && !state.manual) state.retries++;
    delete state.manual;
    delete state.next;
    delete state.inputs;
    delete state.phase;
    const comparing = phase?.status === "validating";
    s.run(
      `UPDATE orchestration_tasks SET status=?,wait_reason=?,wait_detail=NULL,notified_reason=NULL,
       review_recovery=?,updated=? WHERE id=? AND status='review_wait'`,
      comparing ? "reviewing" : "ready",
      comparing ? "validating" : "reviewer",
      JSON.stringify(state),
      now,
      task.id,
    );
  }
}

// A probe is scoped to one unresolved input, even if the waiting task uses
// many aliases. Claim it under the same transaction as resource checks. A
// dead host leaves only a bounded read lease, never a running assignment.
const subscription = `SELECT t.id task_id,t.attempt,p.id ready_id,i.*,
    coalesce(g.workspace_id,r.workspace_id) workspace,coalesce(g.path,i.path) sourcePath
  ${receipt}
  JOIN orchestration_runs r ON r.id=t.run_id AND r.scheduling='automatic' AND r.status='active'
  JOIN json_each(t.review_recovery,'$.inputs') pin
  JOIN orchestration_review_inputs i ON i.run_id=t.run_id AND i.name=json_extract(pin.value,'$.name')
  LEFT JOIN orchestration_review_shares g ON g.run_id=i.run_id AND g.name=i.name
  WHERE t.status='review_wait' AND t.review_policy='adaptive' AND t.review_enabled=1 AND t.wait_reason='input_missing'
    AND t.attempt=json_extract(t.review_recovery,'$.attempt') AND p.id=json_extract(t.review_recovery,'$.ready')
    AND json_extract(t.review_recovery,'$.manual') IS NULL
    AND i.size IS NULL AND i.input_recovery IS NOT NULL AND NOT ${withdrawn}
    AND (json_extract(pin.value,'$.sha256') IS NULL OR json_extract(pin.value,'$.sha256')=i.sha256)`;

export function probeConflict(s: Store, workspace: string, writes: string[]) {
  return s
    .all(
      `SELECT run_id,json_extract(input_recovery,'$.path') path FROM orchestration_review_inputs
    WHERE size IS NULL AND json_extract(input_recovery,'$.workspace')=? AND json_extract(input_recovery,'$.lease')>?`,
      workspace,
      Date.now(),
    )
    .find((row) => overlaps(writes, outputClaims([row.path])));
}

type ProbeInvoke = (
  review: any,
  operation: VerificationRequest["op"],
  extra?: Partial<VerificationRequest>,
) => Promise<VerificationResult>;
export function probeMissingInput(s: Store, invoke: ProbeInvoke) {
  const now = Date.now();
  if (
    !s.one(
      "SELECT 1 FROM orchestration_review_inputs WHERE size IS NULL AND json_extract(input_recovery,'$.next')<=? LIMIT 1",
      now,
    )
  )
    return;
  const claim = s.atomic(() => {
    const row = s.one(
      subscription +
        " AND json_extract(i.input_recovery,'$.next')<=? ORDER BY json_extract(i.input_recovery,'$.next'),i.rowid LIMIT 1",
      now,
    );
    if (!row) return;
    const { tries } = JSON.parse(row.input_recovery);
    const path = outputClaims([row.sourcePath]);
    if (
      activeClaims(s, row.workspace).some(
        (t) => !t.frozen && overlaps(writeClaims(t), path),
      )
    ) {
      s.run(
        "UPDATE orchestration_review_inputs SET input_recovery=? WHERE run_id=? AND name=?",
        JSON.stringify({ next: now + retryDelays[0], tries }),
        row.run_id,
        row.name,
      );
      return;
    }
    const source = id(),
      lease = now + 660_000;
    const pending = JSON.stringify({
      next: lease,
      lease,
      tries,
      source,
      workspace: row.workspace,
      path: row.sourcePath,
    });
    s.run(
      "UPDATE orchestration_review_inputs SET input_recovery=? WHERE run_id=? AND name=?",
      pending,
      row.run_id,
      row.name,
    );
    return { row, source, pending, tries };
  });
  if (!claim) return;
  const { row, source, pending, tries } = claim;
  return invoke(
    {
      task_id: row.task_id,
      source_id: source,
      level: "L1",
      probeName: row.name,
    },
    "freeze",
    { paths: [], probeRuntime: false, runtime: undefined },
  ).then((result) =>
    s.atomic(() => {
      const file = result.files?.[0];
      const valid =
        result.state === "done" &&
        result.digest &&
        /^[a-f0-9]{64}$/.test(result.digest) &&
        result.files?.length === 1 &&
        file &&
        file.path === row.path &&
        /^[a-f0-9]{64}$/.test(file.sha256) &&
        Number.isSafeInteger(file.size) &&
        file.size >= 0 &&
        (!row.sha256 || row.sha256 === file.sha256);
      const current =
        valid &&
        s.one(
          subscription +
            " AND i.run_id=? AND i.name=? AND t.id=? AND p.id=? AND i.input_recovery=? AND i.path=? AND i.sha256 IS ?",
          row.run_id,
          row.name,
          row.task_id,
          row.ready_id,
          pending,
          row.path,
          row.sha256,
        );
      if (current && file) {
        s.run(
          "UPDATE orchestration_review_inputs SET size=?,sha256=?,input_recovery=NULL WHERE run_id=? AND name=? AND size IS NULL",
          file.size,
          file.sha256,
          row.run_id,
          row.name,
        );
      } else {
        const next = Date.now() + (tries === 0 ? retryDelays[1] : 600_000);
        s.run(
          "UPDATE orchestration_review_inputs SET input_recovery=? WHERE run_id=? AND name=? AND input_recovery=? AND size IS NULL",
          JSON.stringify({ next, tries: tries + 1 }),
          row.run_id,
          row.name,
          pending,
        );
      }
    }),
  );
}
