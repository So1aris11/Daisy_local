import type { OrchestrationRun, Session, Workspace } from "@daisy-ai/contracts";

export type WorkItemRole =
  "main" | "worker" | "reviewer" | "subagent" | "standalone";

export interface WorkItemView {
  id: string;
  workspaceId: string;
  title: string;
  mainSessionId: string;
  sessionIds: string[];
  runId?: string;
}

export interface WorkItemSessionView {
  session: Session;
  role: WorkItemRole;
}

export function workItemOpen(
  overrides: Readonly<Record<string, boolean>>,
  itemId: string,
  currentId?: string,
) {
  return overrides[itemId] ?? currentId === itemId;
}

export function toggleWorkItemOpen(
  overrides: Readonly<Record<string, boolean>>,
  itemId: string,
  currentId?: string,
) {
  return {
    ...overrides,
    [itemId]: !workItemOpen(overrides, itemId, currentId),
  };
}

const ROLE_RANK: Record<WorkItemRole, number> = {
  main: 0,
  worker: 1,
  reviewer: 2,
  subagent: 3,
  standalone: 3,
};

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareSessions(a: Session, b: Session): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return compareIds(a.id, b.id);
}

function newest(members: Session[]): number {
  let value = -Infinity;
  for (const session of members) {
    if (session.updatedAt > value) value = session.updatedAt;
  }
  return value;
}

interface Draft {
  item: WorkItemView;
  members: Session[];
}

function draft(
  members: Session[],
  fields: Omit<WorkItemView, "sessionIds">,
): Draft {
  const unique = new Map<string, Session>();
  for (const session of members) {
    if (!unique.has(session.id)) unique.set(session.id, session);
  }
  const ordered = [...unique.values()].sort(compareSessions);
  return {
    item: { ...fields, sessionIds: ordered.map((session) => session.id) },
    members: ordered,
  };
}

function runFor(
  item: WorkItemView,
  runs: OrchestrationRun[],
): OrchestrationRun | undefined {
  if (!item.runId) return undefined;
  return runs.find((run) => run.id === item.runId);
}

function roleFor(
  session: Session,
  item: WorkItemView,
  run: OrchestrationRun | undefined,
): WorkItemRole {
  if (item.runId) {
    if (run) {
      if (run.main_session === session.id) return "main";
      if ((run.tasks ?? []).some((task) => task.worker_session === session.id))
        return "worker";
      if (
        run.reviewer_session === session.id ||
        run.second_reviewer === session.id ||
        run.review_pool?.includes(session.id)
      )
        return "reviewer";
    }
    const declared = session.orchestration?.role;
    if (declared) return declared;
    return item.mainSessionId === session.id ? "main" : "subagent";
  }
  if (item.id.startsWith("task:"))
    return item.mainSessionId === session.id ? "main" : "subagent";
  if (item.id.startsWith("session:")) return "standalone";
  return item.mainSessionId === session.id ? "standalone" : "subagent";
}

/**
 * Flat sessions grouped into workspaces of work items: one item per
 * orchestration run, one per shared external task, one per old session.
 * Archived sessions are left out, except a run whose every session is
 * archived — that one stays as history.
 */
export function groupWorkItems(
  sessions: Session[],
  runs: OrchestrationRun[],
): { workspaceId: string; items: WorkItemView[] }[] {
  const byId = new Map<string, Session>();
  for (const session of sessions) {
    if (!byId.has(session.id)) byId.set(session.id, session);
  }

  const runById = new Map<string, OrchestrationRun>();
  for (const run of runs) {
    if (!runById.has(run.id)) runById.set(run.id, run);
  }

  // A session naming a run belongs to it even when another run's record also
  // names it: session.orchestration wins over orchestration_runs.
  const preferred = new Map<string, string>();
  const preferredMembers = new Map<string, Session[]>();
  for (const session of byId.values()) {
    const runId = session.orchestration?.runId;
    if (!runId) continue;
    preferred.set(session.id, runId);
    const list = preferredMembers.get(runId);
    if (list) list.push(session);
    else preferredMembers.set(runId, [session]);
  }

  const claimed = new Set<string>();
  const drafts: Draft[] = [];

  for (const run of runById.values()) {
    const referenced = new Set<string>();
    if (run.main_session) referenced.add(run.main_session);
    if (run.reviewer_session) referenced.add(run.reviewer_session);
    if (run.second_reviewer) referenced.add(run.second_reviewer);
    for (const reviewer of run.review_pool ?? []) referenced.add(reviewer);
    for (const task of run.tasks ?? []) {
      if (task.worker_session) referenced.add(task.worker_session);
    }

    const members: Session[] = [];
    const seen = new Set<string>();
    for (const id of referenced) {
      const session = byId.get(id);
      if (!session || seen.has(id)) continue;
      const wanted = preferred.get(id);
      if (wanted && wanted !== run.id) continue;
      members.push(session);
      seen.add(id);
    }
    for (const session of preferredMembers.get(run.id) ?? []) {
      if (seen.has(session.id)) continue;
      members.push(session);
      seen.add(session.id);
    }
    if (members.length === 0) continue;

    const visible = members.filter((session) => !session.archived);
    // Every session archived: keep the finished run as its history.
    const kept = visible.length > 0 ? visible : members;
    for (const session of members) claimed.add(session.id);

    const ordered = [...kept].sort(compareSessions);
    const main = members.find((session) => session.id === run.main_session);
    const entry =
      main ??
      ordered.find((session) => session.orchestration?.role === "main") ??
      ordered.find((session) =>
        (run.tasks ?? []).some((task) => task.worker_session === session.id),
      ) ??
      ordered[0];
    drafts.push(
      draft(kept, {
        id: run.id,
        workspaceId: main?.workspaceId || run.workspace_id || entry.workspaceId,
        title: entry.title,
        mainSessionId: entry.id,
        runId: run.id,
      }),
    );
  }

  // Session fields naming a run that is absent from orchestration_runs.
  for (const [runId, group] of preferredMembers) {
    if (runById.has(runId)) continue;
    const members = group.filter((session) => !claimed.has(session.id));
    if (members.length === 0) continue;
    const visible = members.filter((session) => !session.archived);
    const kept = visible.length > 0 ? visible : members;
    for (const session of members) claimed.add(session.id);
    const ordered = [...kept].sort(compareSessions);
    const main =
      ordered.find((session) => session.orchestration?.role === "main") ??
      ordered[0];
    drafts.push(
      draft(kept, {
        id: runId,
        workspaceId: main.workspaceId,
        title: main.title,
        mainSessionId: main.id,
        runId,
      }),
    );
  }

  // Sessions with the same external task in the same workspace.
  const tasks = new Map<string, Session[]>();
  for (const session of byId.values()) {
    if (session.archived || claimed.has(session.id)) continue;
    const taskId = session.task?.id;
    if (!taskId) continue;
    const key = `${session.workspaceId}\u0000${taskId}`;
    const list = tasks.get(key);
    if (list) list.push(session);
    else tasks.set(key, [session]);
  }
  for (const group of tasks.values()) {
    const ordered = [...group].sort(compareSessions);
    const main = ordered[0];
    const task = main.task;
    if (!task) continue;
    for (const session of ordered) claimed.add(session.id);
    drafts.push(
      draft(ordered, {
        id: `task:${main.workspaceId}:${task.id}`,
        workspaceId: main.workspaceId,
        title: task.title,
        mainSessionId: main.id,
      }),
    );
  }

  // Everything else stands alone.
  for (const session of byId.values()) {
    if (session.archived || claimed.has(session.id)) continue;
    claimed.add(session.id);
    drafts.push(
      draft([session], {
        id: `session:${session.id}`,
        workspaceId: session.workspaceId,
        title: session.title,
        mainSessionId: session.id,
      }),
    );
  }

  const groups = new Map<string, Draft[]>();
  for (const item of drafts) {
    const list = groups.get(item.item.workspaceId);
    if (list) list.push(item);
    else groups.set(item.item.workspaceId, [item]);
  }

  const ordered = [...groups].map(([workspaceId, items]) => {
    items.sort(
      (a, b) =>
        newest(b.members) - newest(a.members) ||
        compareIds(a.item.id, b.item.id),
    );
    return {
      workspaceId,
      items,
      latest: newest(items.flatMap((item) => item.members)),
    };
  });
  ordered.sort(
    (a, b) => b.latest - a.latest || compareIds(a.workspaceId, b.workspaceId),
  );
  return ordered.map(({ workspaceId, items }) => ({
    workspaceId,
    items: items.map((item) => item.item),
  }));
}

export function workItemForSession(
  sessionId: string,
  sessions: Session[],
  runs: OrchestrationRun[],
): WorkItemView | undefined {
  if (!sessions.some((session) => session.id === sessionId)) return undefined;
  for (const { items } of groupWorkItems(sessions, runs)) {
    for (const item of items) {
      if (item.sessionIds.includes(sessionId)) return item;
    }
  }
  return undefined;
}

/** Members of one item, in display order: main, workers, reviewer, the rest. */
export function workItemSessions(
  item: WorkItemView,
  sessions: Session[],
  runs: OrchestrationRun[],
): WorkItemSessionView[] {
  const byId = new Map<string, Session>();
  for (const session of sessions) {
    if (!byId.has(session.id)) byId.set(session.id, session);
  }
  const run = runFor(item, runs);
  const views: WorkItemSessionView[] = [];
  for (const id of item.sessionIds) {
    const session = byId.get(id);
    if (session) views.push({ session, role: roleFor(session, item, run) });
  }
  views.sort(
    (a, b) =>
      ROLE_RANK[a.role] - ROLE_RANK[b.role] ||
      compareSessions(a.session, b.session),
  );
  return views;
}

export function visibleWorkGroups(
  sessions: Session[],
  runs: OrchestrationRun[],
  archived: boolean,
  search: string,
) {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const query = search.trim().toLowerCase();
  return groupWorkItems(sessions, runs)
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        const members = item.sessionIds
          .map((id) => byId.get(id))
          .filter((session): session is Session => !!session);
        const isArchived =
          members.length > 0 && members.every((session) => session.archived);
        if (isArchived !== archived) return false;
        return (
          !query ||
          item.title.toLowerCase().includes(query) ||
          members.some((session) => session.title.toLowerCase().includes(query))
        );
      }),
    }))
    .filter((group) => group.items.length > 0);
}

/** Projects as the navigation lists them: groups with work, then empty visible projects. */
export function projectGroups(
  groups: ReturnType<typeof visibleWorkGroups>,
  workspaces: Workspace[],
) {
  return [
    ...groups,
    ...workspaces
      .filter(
        (workspace) =>
          !groups.some((group) => group.workspaceId === workspace.id),
      )
      .map((workspace) => ({
        workspaceId: workspace.id,
        items: [] as WorkItemView[],
      })),
  ];
}

export function workItemMainSession(item: WorkItemView, sessions: Session[]) {
  return (
    sessions.find((session) => session.id === item.mainSessionId) ??
    sessions.find((session) => session.id === item.sessionIds[0])
  );
}

export function workItemActivitySession(
  item: WorkItemView,
  sessions: Session[],
) {
  const members = item.sessionIds
    .map((id) => sessions.find((session) => session.id === id))
    .filter((session): session is Session => !!session);
  for (const status of ["waiting", "running", "queued", "error"] as const) {
    const found = members.find((session) => session.status === status);
    if (found) return found;
  }
  return workItemMainSession(item, sessions);
}
