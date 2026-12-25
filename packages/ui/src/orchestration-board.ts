import type { OrchestrationRun, OrchestrationTask } from "@daisy-ai/contracts";
import type { KeyValueStore } from "./storage-keys";

export const BOARD_PAGE = 10;
const defaults = { active: true, waiting: true, done: false, workers: false };
export type BoardSections = typeof defaults;

export function readBoardSections(
  key: string,
  store?: Pick<KeyValueStore, "getItem">,
): BoardSections {
  const sections = { ...defaults };
  try {
    const saved = JSON.parse(
      (store ?? window.localStorage).getItem(key) || "{}",
    );
    for (const name of Object.keys(defaults) as (keyof BoardSections)[])
      if (typeof saved?.[name] === "boolean") sections[name] = saved[name];
  } catch {
    // No storage in native, SSR or some private browsing contexts.
  }
  return sections;
}

// These waits request a decision from the main agent even though the scheduler
// keeps the task queued. A normal wait for capacity or resources is different.
const decisions = new Set([
  "profile",
  "tools",
  "worktree",
  "original_unavailable",
  "capability",
  "retention",
  "launch_failed",
]);

function taskIds(raw?: string): string[] {
  if (!raw || raw === "[]") return [];
  let ids: unknown;
  try {
    ids = JSON.parse(raw);
  } catch {
    return [];
  }
  return Array.isArray(ids)
    ? ids.map((id) => (typeof id === "string" ? id : ""))
    : [];
}

function prerequisites(ids: string[], tasks: Map<string, OrchestrationTask>) {
  return ids.map((id) => {
    let current = tasks.get(id);
    const seen = new Set<string>();
    while (current?.status === "superseded" && current.superseded_by) {
      if (seen.has(current.id)) return undefined;
      seen.add(current.id);
      current = tasks.get(current.superseded_by);
    }
    return current;
  });
}

export function releasedOutputs(task?: OrchestrationTask) {
  if (
    !task ||
    task.review_enabled === false ||
    task.wait_reason === "snapshot_stale"
  )
    return [];
  return ["approved", "review_wait", "rejected", "queued"].includes(task.status)
    ? (task.review_outputs ?? [])
    : [];
}

function classify(
  task: OrchestrationTask,
  repair: boolean,
  pendingDependency: boolean,
) {
  const status = task.status;
  const wait = task.wait_reason;
  const last = task.assignments?.at(-1);
  const assigned =
    last && last.attempt === task.attempt && last.status !== "ended";
  const queued = status === "queued" || status === "pending";
  if (status === "cancelled" || status === "superseded")
    return { group: "history", badge: status, rank: 0 } as const;
  if (
    status === "decision" ||
    (status === "review_wait" &&
      task.review_policy === "standard" &&
      wait === "review_blocked")
  )
    return { group: "active", badge: "decision", rank: 0 } as const;
  if (status === "approved" || status === "accepted" || status === "delivered")
    return { group: "done", badge: status, rank: 0 } as const;
  if (status === "review_wait" && wait === "clarification")
    return { group: "active", badge: "clarification", rank: 3 } as const;
  if (status === "review_wait")
    return task.review_retry_at
      ? ({ group: "active", badge: "autoReview", rank: 3 } as const)
      : ({ group: "active", badge: status, rank: 0 } as const);
  if (wait === "replan")
    return { group: "active", badge: "replan", rank: 0 } as const;
  if (
    status === "failed" ||
    status === "blocked" ||
    (queued && decisions.has(wait || "")) ||
    (assigned && (wait === "runner_offline" || wait === "activity_quiet")) ||
    (assigned && last.report_error)
  ) {
    const badge =
      wait === "review_blocked"
        ? "needsVerification"
        : wait === "report_rejected" || (assigned && last.report_error)
          ? "reportRejected"
          : wait === "missing_report"
            ? "missingReport"
            : "attention";
    return { group: "active", badge, rank: 0 } as const;
  }
  if (status === "rejected" || (repair && (queued || status === "running")))
    return {
      group: "active",
      badge: status === "running" ? "repairing" : "repair",
      rank: 1,
    } as const;
  if (status === "running")
    return { group: "active", badge: status, rank: 2 } as const;
  if (status === "reviewing")
    return { group: "active", badge: status, rank: 3 } as const;
  if (status === "ready")
    return {
      group: "active",
      badge:
        task.review_enabled === false || wait === "worker_end"
          ? "settling"
          : status,
      rank: 4,
    } as const;
  if (assigned || wait === "runner")
    return { group: "active", badge: "assigned", rank: 2 } as const;
  if (task.attempt > 0 || task.assignments?.length)
    return { group: "active", badge: "retrying", rank: 1 } as const;
  const badge =
    pendingDependency || wait === "dependency"
      ? "dependency"
      : wait === "resource"
        ? "resource"
        : wait === "original_busy"
          ? "worker"
          : wait === "capacity"
            ? "capacity"
            : wait === "validating"
              ? "validating"
              : status;
  return {
    group: "waiting",
    badge,
    rank: wait || pendingDependency ? 1 : 0,
  } as const;
}

function boardItem(
  task: OrchestrationTask,
  tasks: Map<string, OrchestrationTask>,
) {
  const ids = taskIds(task.depends_on);
  const dependencies = prerequisites(ids, tasks);
  // A replacement must supply the same paths requested of the original.
  const dependencyOutputs = ids.map((id) => task.output_dependencies?.[id]);
  const satisfied = dependencies.filter((d, i) => {
    const paths = dependencyOutputs[i];
    if (paths?.length)
      return (
        task.satisfied_output_dependencies?.includes(ids[i]) ??
        paths.every((path) => releasedOutputs(d).includes(path))
      );
    return (
      d?.status === "approved" ||
      d?.status === "accepted" ||
      task.released_dependencies?.includes(ids[i]) ||
      (d?.status === "delivered" && d.review_enabled === false)
    );
  }).length;
  const repairs = Math.max(
    task.repair_count || 0,
    task.reports.filter((r) => r.status === "rejected").length,
  );
  return {
    task,
    dependencies,
    dependencyOutputs,
    references: taskIds(task.reference_tasks).map((id) => tasks.get(id)),
    satisfied,
    repairs,
    ...classify(
      task,
      !!repairs || task.wait_reason === "repair",
      satisfied < dependencies.length,
    ),
  };
}
export type BoardItem = ReturnType<typeof boardItem>;

/** A read-only projection. Ordering here never changes the host's dispatch order. */
export function orchestrationBoard(run: OrchestrationRun) {
  const tasks = new Map(run.tasks.map((task) => [task.id, task]));
  const groups: Record<BoardItem["group"], BoardItem[]> = {
    active: [],
    waiting: [],
    done: [],
    history: [],
  };
  let issues = 0;
  for (const task of run.tasks) {
    const item = boardItem(task, tasks);
    groups[item.group].push(item);
    if (item.group === "active" && item.rank === 0) issues++;
  }
  const oldest = (a: BoardItem, b: BoardItem) =>
    a.task.created - b.task.created || a.task.id.localeCompare(b.task.id);
  const recent = (a: BoardItem, b: BoardItem) =>
    b.task.updated - a.task.updated || oldest(b, a);
  groups.active.sort((a, b) => a.rank - b.rank || oldest(a, b));
  groups.waiting.sort(
    (a, b) =>
      a.rank - b.rank ||
      (b.task.priority || 0) - (a.task.priority || 0) ||
      oldest(a, b),
  );
  groups.done.sort(recent);
  groups.history.sort(recent);
  return { ...groups, issues };
}
