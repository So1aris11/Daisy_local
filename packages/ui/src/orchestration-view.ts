import {
  type Me,
  type Item,
  type OrchestrationItemSource,
  type OrchestrationReport,
  type OrchestrationRun,
  type OrchestrationTask,
} from "@daisy-ai/contracts";

export function reportBadge(source: OrchestrationItemSource) {
  if (source.kind !== "report") return source.status;
  if (source.status === "failed") {
    if (source.failureReason === "report_rejected") return "reportRejected";
    if (source.failureReason === "missing_report") return "missingReport";
  }
  return source.role === "reviewer" && source.status === "blocked"
    ? "reviewPending"
    : source.status;
}

const eventPrefix = "orchestration-event:";

function sameNotification(event: Item, wake: Item) {
  const id = event.id.slice(eventPrefix.length);
  const a = event.origin!.orchestration!;
  const b = wake.origin!.orchestration!;
  if (!id || (a.reportId && a.reportId !== id)) return false;
  if (b.reportId) return b.reportId === id;
  if (a.assignmentId || b.assignmentId)
    return (
      a.assignmentId === id &&
      b.assignmentId === id &&
      a.failureReason === b.failureReason
    );
  if (a.summary !== b.summary) return false;
  if (a.reportId || a.status !== "failed") return wake.text.includes(id);
  // Old failed submissions had neither id. Only pair the exact host text
  // emitted in the same tick, never a later retry with a similar summary.
  const delay = wake.createdAt - event.createdAt;
  return (
    !!event.text && event.text === wake.text && delay >= 0 && delay <= 1000
  );
}

/** Keep the wake as the real turn head. One wake replaces at most one
 * event, even when repeated attempts failed with identical diagnostics. */
export function visibleReportItems(items: Item[]) {
  const events = new Map<string, Item[]>();
  const hidden = new Set<Item>();
  const key = (s: OrchestrationItemSource) =>
    JSON.stringify([
      s.runId,
      s.taskId,
      s.attempt,
      s.senderSessionId,
      s.role,
      s.status,
    ]);
  for (const item of items) {
    const s = item.origin?.orchestration;
    if (!item.id.startsWith(eventPrefix) || s?.kind !== "report") continue;
    const k = key(s);
    if (!events.has(k)) events.set(k, []);
    events.get(k)!.push(item);
  }
  if (!events.size) return items;
  for (const item of items) {
    const s = item.origin?.orchestration;
    if (!item.id.startsWith("user:") || s?.kind !== "report") continue;
    const candidates = events.get(key(s));
    if (!candidates) continue;
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (!sameNotification(candidates[i], item)) continue;
      hidden.add(candidates[i]);
      candidates.splice(i, 1);
      break;
    }
  }
  return hidden.size ? items.filter((item) => !hidden.has(item)) : items;
}

export const REVIEW_LEVELS = ["legacy", "L1", "L2", "L3"] as const;
export const REVIEW_MINIMUMS = ["L1", "L2", "L3"] as const;
export type ReviewPolicy = NonNullable<OrchestrationRun["review_policy"]>;
export type ReviewMode = ReviewPolicy | "strict";
export type Review = NonNullable<OrchestrationTask["reviews"]>[number];
export type ReviewCheck = Review["checks"][number];

export function reviewPolicyOwner(
  ownerId: string,
  me: Pick<Me, "id" | "channel">,
) {
  return !!ownerId && me.id === ownerId && (me.channel === "web" || me.channel === "cli");
}

// Mirror the host's stricter, transactional check at save time.
export function reviewToggleCounts(run: OrchestrationRun, target: boolean) {
  let eligible = 0,
    remaining = 0;
  for (const task of run.tasks) {
    if (
      (task.review_enabled !== false) === target ||
      ["approved", "accepted", "delivered", "cancelled", "superseded"].includes(task.status)
    )
      continue;
    remaining++;
    if (
      ["pending", "queued"].includes(task.status) &&
      task.attempt === 0 &&
      !task.assignments?.length
    )
      eligible++;
  }
  return { eligible, remaining };
}

export function reviewPolicy(
  reviewLevel: (typeof REVIEW_LEVELS)[number] = "legacy",
  minimum: (typeof REVIEW_MINIMUMS)[number] = "L1",
  crossReview = false,
  mode?: ReviewPolicy,
) {
  const reviewMinimum =
    reviewLevel === "legacy"
      ? "L1"
      : REVIEW_MINIMUMS.indexOf(minimum) > REVIEW_MINIMUMS.indexOf(reviewLevel)
        ? reviewLevel
        : minimum;
  const reviewPolicy: ReviewPolicy | undefined =
    mode && reviewLevel === "legacy" ? "classic" : mode;
  return {
    reviewLevel,
    reviewMinimum,
    crossReview: reviewLevel !== "legacy" && !!crossReview,
    ...(reviewPolicy ? { reviewPolicy } : {}),
  };
}

// Strict is a preset of the existing policy. A higher default alone still
// allows the main agent to pick a lower level for a particular task.
export function reviewMode(settings: ReturnType<typeof reviewPolicy>) {
  return settings.reviewPolicy === "adaptive" && settings.reviewMinimum === "L3"
    ? "strict"
    : settings.reviewPolicy;
}

export function changeReviewMode(
  settings: ReturnType<typeof reviewPolicy>,
  mode: ReviewMode,
) {
  if (mode === "standard") return reviewPolicy("L2", "L1", false, mode);
  if (mode === "strict")
    return reviewPolicy("L3", "L3", settings.crossReview, "adaptive");
  if (mode === "adaptive" && settings.reviewMinimum === "L3")
    return reviewPolicy("L2", "L1", settings.crossReview, mode);
  return { ...settings, reviewPolicy: mode };
}

export function reviewCountdown(task: OrchestrationTask, now = Date.now()) {
  if (task.status !== "review_wait" || !task.review_retry_at) return null;
  return {
    seconds: Math.max(0, Math.ceil((task.review_retry_at - now) / 1000)),
    count:
      task.review_retry_count == null ? undefined : task.review_retry_count + 1,
  };
}

// Count task outcomes once, even for two reviewers or retries. Rejections and
// successful checks are cumulative events, including earlier worker attempts.
export function reviewStatistics(run: OrchestrationRun) {
  let submitted = 0,
    approved = 0,
    blocked = 0,
    rejections = 0,
    passed = 0;
  for (const task of run.tasks) {
    const reviews = task.reviews;
    if (!reviews?.length && task.status !== "review_wait") continue;
    submitted++;
    if (task.status === "approved") approved++;
    const last = reviews?.at(-1);
    if (
      task.status === "review_wait" ||
      (last?.status === "blocked" &&
        last.attempt === task.attempt &&
        ["failed", "blocked"].includes(task.status))
    )
      blocked++;
    for (const review of reviews ?? []) {
      if (review.status === "rejected") rejections++;
      for (const check of review.checks)
        if (check.status === "passed") passed++;
    }
  }
  return { submitted, approved, blocked, rejections, passed };
}

// The first L3 verdict is persisted as a progress report so it cannot release
// dependencies. Show the review state without implying final task approval.
export function reviewReportState(
  run: OrchestrationRun,
  task: OrchestrationTask,
  report: Pick<OrchestrationReport, "actor_session" | "attempt"> & {
    status: OrchestrationReport["status"] | "progress";
  },
) {
  if (task.review_enabled === false && report.status === "ready") {
    if (report.attempt !== task.attempt) return "failed";
    return task.status === "ready" ? "settling" : task.status;
  }
  if (
    report.status === "blocked" &&
    (report.actor_session === run.reviewer_session ||
      report.actor_session === run.second_reviewer ||
      run.review_pool?.includes(report.actor_session))
  )
    return task.review_policy === "standard" ? "reviewHelp" : "reviewPending";
  if (
    report.status === "progress" &&
    (report.actor_session === run.reviewer_session ||
      run.review_pool?.includes(report.actor_session)) &&
    task.reviews?.some(
      (r) => r.attempt === report.attempt && r.status === "confirmed",
    )
  )
    return "confirmed";
  return report.status;
}

export function reviewWaitReason(task: OrchestrationTask) {
  const reason = task.wait_reason;
  if (task.status === "review_wait" && reason === "review_blocked" && task.review_policy === "standard") return "reviewHelp";
  return task.status === "review_wait" &&
    (reason === "missing_report" || reason === "report_rejected")
    ? `review_${reason}`
    : reason;
}

export function reviewRetryAction(task: OrchestrationTask) {
  if (task.wait_reason === "snapshot_stale") return null;
  if (task.status === "review_wait")
    return task.wait_reason !== "dependency_stale" &&
      task.reports.some(
        (r) => r.attempt === task.attempt && r.status === "ready",
      )
      ? "retryReview"
      : null;
  if (!["blocked", "failed", "rejected"].includes(task.status)) return null;
  if (task.wait_reason === "dependency_stale") return "retryDependency";
  if (
    task.status === "failed" &&
    (task.wait_reason === "review_blocked" ||
      task.assignments?.at(-1)?.role === "reviewer") &&
    task.reports.some((r) => r.attempt === task.attempt && r.status === "ready")
  )
    return "retryReview";
  return "retry";
}

// Criteria are numbered from 1. Neither result order nor a successful process
// exit establishes which acceptance criteria the reviewer actually verified.
export function reviewCriteria(review: Review) {
  const results = new Map(review.results?.map((r) => [r.criterion, r]));
  const checks = new Map(review.checks.map((c, i) => [c.id, i + 1]));
  return review.criteria.map((text, index) => {
    const criterion = index + 1;
    const result = results.get(criterion);
    return {
      criterion,
      text,
      status: result?.status || "unverified",
      note: result?.note,
      ...(result?.issue ? { issue: result.issue } : {}),
      references: result?.evidenceIds
        .map((id) => (checks.has(id) ? `#${checks.get(id)}` : id))
        .join(", "),
    };
  });
}

// A review can be retried against the very same worker attempt. Never display
// evidence from a later review in a historical check's detail panel.
export function reviewCheckDetails(
  run: OrchestrationRun,
  taskId: string,
  reviewId: string,
  checkId: string,
) {
  return run.tasks
    .find((task) => task.id === taskId)
    ?.reviews?.find((review) => review.id === reviewId)
    ?.checks.find((check) => check.id === checkId);
}

export function reviewLoad(run: OrchestrationRun, now = Date.now()) {
  let waiting = 0,
    scripts = 0,
    oldest = now;
  const actors = new Set<string>();
  for (const task of run.tasks) {
    const job = task.assignments?.find(
      (a) => a.role === "reviewer" && ["queued", "running"].includes(a.status),
    );
    const v = task.reviews?.at(-1);
    if (job) actors.add(job.actor_session);
    else if (task.status === "reviewing" && v?.status === "checking") scripts++;
    else if (
      task.status === "ready" &&
      task.review_enabled !== false &&
      (task.review_level === "legacy" ||
        v?.status === "planning" ||
        v?.status === "verdict")
    ) {
      waiting++;
      oldest = Math.min(oldest, v?.updated ?? task.updated ?? now);
    }
  }
  return {
    busy: actors.size,
    waiting,
    scripts,
    seconds: Math.floor((now - oldest) / 1000),
  };
}

export function orchestrationRunForSession(
  runs: OrchestrationRun[],
  sessionId: string,
) {
  return runs.find(
    (run) =>
      run.main_session === sessionId ||
      run.reviewer_session === sessionId ||
      run.second_reviewer === sessionId ||
      run.review_pool?.includes(sessionId) ||
      run.tasks.some((task) => task.worker_session === sessionId),
  );
}

export function orchestrationRole(
  run: OrchestrationRun,
  task: OrchestrationTask | undefined,
  sessionId: string,
) {
  if (run.main_session === sessionId) return "main";
  if (
    run.reviewer_session === sessionId ||
    run.second_reviewer === sessionId ||
    run.review_pool?.includes(sessionId)
  )
    return "reviewer";
  if (
    task?.worker_session === sessionId ||
    run.tasks.some((item) => item.worker_session === sessionId)
  )
    return "worker";
  return "unknown";
}

export function orchestrationProgress(run: OrchestrationRun) {
  const accepted=run.tasks.filter(task=>task.status==="accepted").length;
  return {
    ...(accepted?{accepted}:{}),
    approved: run.tasks.filter((task) => task.status === "approved").length,
    delivered: run.tasks.filter((task) => task.status === "delivered").length,
    total: run.tasks.filter(
      (task) => !["cancelled", "superseded"].includes(task.status),
    ).length,
  };
}

export function orchestrationFiles(run: OrchestrationRun) {
  const files: string[] = [];
  for (const task of run.tasks) {
    for (const report of task.reports) {
      try {
        const value = JSON.parse(report.files);
        if (!Array.isArray(value)) continue;
        for (const file of value) {
          if (typeof file === "string" && file && !files.includes(file))
            files.push(file);
        }
      } catch {}
    }
  }
  return files;
}
