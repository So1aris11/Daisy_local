import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  OrchestrationRun,
  OrchestrationTask,
  Session,
} from "@daisy-ai/contracts";
import {
  groupWorkItems,
  toggleWorkItemOpen,
  workItemForSession,
  workItemOpen,
  workItemSessions,
} from "../packages/ui/src/work-items.ts";

function session(overrides: Partial<Session> & Pick<Session, "id">): Session {
  const createdAt = overrides.createdAt ?? 0;
  return {
    ownerId: "owner",
    title: overrides.id,
    agent: "claude",
    nodeId: "node",
    workspaceId: "ws-1",
    profileId: "profile",
    nativeId: null,
    task: null,
    status: "idle",
    archived: false,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  } as Session;
}

function runTask(
  overrides: Partial<OrchestrationTask> & Pick<OrchestrationTask, "id">,
): OrchestrationTask {
  return {
    run_id: "run-1",
    title: overrides.id,
    prompt: "",
    acceptance: "",
    agent: "deepseek",
    profile_id: "profile",
    worker_session: null,
    status: "pending",
    attempt: 0,
    created: 0,
    updated: 0,
    reports: [],
    ...overrides,
  };
}

function run(
  overrides: Partial<OrchestrationRun> & Pick<OrchestrationRun, "id">,
): OrchestrationRun {
  return {
    main_session: "",
    reviewer_session: "",
    reviewer_profile: "",
    workspace_id: "ws-1",
    status: "active",
    created: 0,
    updated: 0,
    tasks: [],
    ...overrides,
  };
}

test("a selected work item can collapse and reopen from its title or arrow", () => {
  const collapsed = toggleWorkItemOpen({}, "run-1", "run-1");
  assert.equal(workItemOpen(collapsed, "run-1", "run-1"), false);

  const reopened = toggleWorkItemOpen(collapsed, "run-1", "run-1");
  assert.equal(workItemOpen(reopened, "run-1", "run-1"), true);

  const expandedElsewhere = toggleWorkItemOpen({}, "run-2", "run-1");
  assert.equal(workItemOpen(expandedElsewhere, "run-2", "run-1"), true);
  assert.equal(workItemOpen(expandedElsewhere, "run-1", "run-1"), true);
});

test("one run becomes one item: main, workers and reviewer keep their roles", () => {
  const main = session({
    id: "main",
    title: "Main task",
    createdAt: 10,
    updatedAt: 40,
  });
  const workerB = session({
    id: "worker-b",
    createdAt: 2,
    updatedAt: 30,
    orchestration: { runId: "run-1", role: "worker" },
  });
  const workerA = session({
    id: "worker-a",
    createdAt: 2,
    updatedAt: 20,
    orchestration: { runId: "run-1", role: "worker" },
  });
  const reviewer = session({
    id: "reviewer",
    createdAt: 1,
    updatedAt: 10,
    orchestration: { runId: "run-1", role: "reviewer" },
  });
  const record = run({
    id: "run-1",
    main_session: "main",
    reviewer_session: "reviewer",
    tasks: [
      runTask({ id: "t1", worker_session: "worker-a" }),
      runTask({ id: "t2", worker_session: "worker-b" }),
    ],
  });
  const sessions = [main, workerB, workerA, reviewer];

  assert.deepEqual(groupWorkItems(sessions, [record]), [
    {
      workspaceId: "ws-1",
      items: [
        {
          id: "run-1",
          workspaceId: "ws-1",
          title: "Main task",
          mainSessionId: "main",
          sessionIds: ["reviewer", "worker-a", "worker-b", "main"],
          runId: "run-1",
        },
      ],
    },
  ]);

  const item = groupWorkItems(sessions, [record])[0].items[0];
  assert.deepEqual(workItemForSession("main", sessions, [record]), item);
  assert.deepEqual(workItemForSession("worker-b", sessions, [record]), item);
  assert.deepEqual(workItemForSession("reviewer", sessions, [record]), item);
  assert.equal(workItemForSession("plain-id", sessions, [record]), undefined);

  assert.deepEqual(
    workItemSessions(item, sessions, [record]).map((view) => [
      view.session.id,
      view.role,
    ]),
    [
      ["main", "main"],
      ["worker-a", "worker"],
      ["worker-b", "worker"],
      ["reviewer", "reviewer"],
    ],
  );
});

test("an old run recorded only in orchestration_runs still groups its sessions", () => {
  const main = session({ id: "m", title: "Legacy", createdAt: 1 });
  const worker = session({ id: "w", createdAt: 3 });
  const reviewer = session({ id: "r", createdAt: 2 });
  const record = run({
    id: "old",
    main_session: "m",
    reviewer_session: "r",
    tasks: [runTask({ id: "t", worker_session: "w" })],
  });
  const sessions = [main, worker, reviewer];

  const item = groupWorkItems(sessions, [record])[0].items[0];
  assert.deepEqual(item, {
    id: "old",
    workspaceId: "ws-1",
    title: "Legacy",
    mainSessionId: "m",
    sessionIds: ["m", "r", "w"],
    runId: "old",
  });
  assert.deepEqual(
    workItemSessions(item, sessions, [record]).map((view) => [
      view.session.id,
      view.role,
    ]),
    [
      ["m", "main"],
      ["w", "worker"],
      ["r", "reviewer"],
    ],
  );
});

test("an old run whose main was removed opens a surviving worker", () => {
  const worker = session({ id: "w", title: "Preserved worker", createdAt: 3 });
  const reviewer = session({ id: "r", createdAt: 2 });
  const record = run({
    id: "old",
    main_session: "removed-main",
    reviewer_session: "r",
    tasks: [runTask({ id: "t", worker_session: "w" })],
  });
  const sessions = [worker, reviewer];

  const item = groupWorkItems(sessions, [record])[0].items[0];
  assert.deepEqual(item, {
    id: "old",
    workspaceId: "ws-1",
    title: "Preserved worker",
    mainSessionId: "w",
    sessionIds: ["r", "w"],
    runId: "old",
  });
  assert.equal(item.mainSessionId, "w");
});

test("a run id only on sessions still groups them", () => {
  const main = session({
    id: "m",
    title: "Session-only",
    createdAt: 1,
    orchestration: { runId: "run-x", role: "main" },
  });
  const worker = session({
    id: "w",
    createdAt: 2,
    orchestration: { runId: "run-x", role: "worker" },
  });
  const sessions = [main, worker];

  const item = groupWorkItems(sessions, [])[0].items[0];
  assert.deepEqual(item, {
    id: "run-x",
    workspaceId: "ws-1",
    title: "Session-only",
    mainSessionId: "m",
    sessionIds: ["m", "w"],
    runId: "run-x",
  });
  assert.deepEqual(
    workItemSessions(item, sessions, []).map((view) => [
      view.session.id,
      view.role,
    ]),
    [
      ["m", "main"],
      ["w", "worker"],
    ],
  );
});

test("a session's own run id wins over another run's record", () => {
  const mainA = session({
    id: "a-main",
    title: "A",
    orchestration: { runId: "run-a", role: "main" },
  });
  const mainB = session({
    id: "b-main",
    title: "B",
    orchestration: { runId: "run-b", role: "main" },
  });
  const shared = session({
    id: "shared",
    orchestration: { runId: "run-a", role: "worker" },
  });
  const workerB = session({ id: "b-worker" });
  const runA = run({
    id: "run-a",
    main_session: "a-main",
    tasks: [runTask({ id: "a1", worker_session: "shared" })],
  });
  const runB = run({
    id: "run-b",
    main_session: "b-main",
    tasks: [
      runTask({ id: "b1", worker_session: "shared" }),
      runTask({ id: "b2", worker_session: "b-worker" }),
    ],
  });
  const sessions = [mainA, mainB, shared, workerB];

  const items = groupWorkItems(sessions, [runA, runB])[0].items;
  assert.deepEqual(
    items.map((item) => item.id),
    ["run-a", "run-b"],
  );
  assert.deepEqual(items[0].sessionIds, ["a-main", "shared"]);
  assert.deepEqual(items[1].sessionIds, ["b-main", "b-worker"]);
  assert.deepEqual(
    workItemSessions(items[1], sessions, [runA, runB]).map((view) => [
      view.session.id,
      view.role,
    ]),
    [
      ["b-main", "main"],
      ["b-worker", "worker"],
    ],
  );
});

test("sessions sharing an external task in one workspace become one task item", () => {
  const late = session({
    id: "c",
    task: { id: "T-1", title: "Shared task" },
    createdAt: 9,
    updatedAt: 20,
  });
  const tieB = session({
    id: "b",
    task: { id: "T-1", title: "Shared task" },
    createdAt: 5,
    updatedAt: 10,
  });
  const tieA = session({
    id: "a",
    task: { id: "T-1", title: "Shared task" },
    createdAt: 5,
    updatedAt: 15,
  });
  const otherWorkspace = session({
    id: "o",
    workspaceId: "ws-2",
    task: { id: "T-1", title: "Other task" },
    createdAt: 1,
    updatedAt: 5,
  });
  const sessions = [late, tieB, tieA, otherWorkspace];

  const groups = groupWorkItems(sessions, []);
  assert.deepEqual(
    groups.map((group) => group.workspaceId),
    ["ws-1", "ws-2"],
  );

  const item = groups[0].items[0];
  assert.deepEqual(item, {
    id: "task:ws-1:T-1",
    workspaceId: "ws-1",
    title: "Shared task",
    mainSessionId: "a",
    sessionIds: ["a", "b", "c"],
  });
  assert.equal(groups[1].items[0].id, "task:ws-2:T-1");
  assert.equal(groups[1].items[0].mainSessionId, "o");

  assert.deepEqual(
    workItemSessions(item, sessions, []).map((view) => [
      view.session.id,
      view.role,
    ]),
    [
      ["a", "main"],
      ["b", "subagent"],
      ["c", "subagent"],
    ],
  );
});

test("old sessions stand alone; an empty external task id does not group", () => {
  const first = session({ id: "s1", createdAt: 1, updatedAt: 3 });
  const second = session({ id: "s2", createdAt: 2, updatedAt: 2 });
  const emptyTask = session({
    id: "s3",
    createdAt: 3,
    updatedAt: 1,
    task: { id: "", title: "Ignored" },
  });
  const sessions = [first, second, emptyTask];

  assert.deepEqual(groupWorkItems(sessions, []), [
    {
      workspaceId: "ws-1",
      items: [
        {
          id: "session:s1",
          workspaceId: "ws-1",
          title: "s1",
          mainSessionId: "s1",
          sessionIds: ["s1"],
        },
        {
          id: "session:s2",
          workspaceId: "ws-1",
          title: "s2",
          mainSessionId: "s2",
          sessionIds: ["s2"],
        },
        {
          id: "session:s3",
          workspaceId: "ws-1",
          title: "s3",
          mainSessionId: "s3",
          sessionIds: ["s3"],
        },
      ],
    },
  ]);

  const item = groupWorkItems(sessions, [])[0].items[0];
  assert.deepEqual(
    workItemSessions(item, sessions, []).map((view) => [
      view.session.id,
      view.role,
    ]),
    [["s1", "standalone"]],
  );
});

test("workspaces and items sort by newest session, id breaking ties", () => {
  const zItem = session({
    id: "z-item",
    workspaceId: "ws-a",
    createdAt: 1,
    updatedAt: 50,
  });
  const aItem = session({
    id: "a-item",
    workspaceId: "ws-a",
    createdAt: 2,
    updatedAt: 50,
  });
  const bItem = session({
    id: "b1",
    workspaceId: "ws-b",
    createdAt: 3,
    updatedAt: 50,
  });
  const cItem = session({
    id: "c1",
    workspaceId: "ws-c",
    createdAt: 4,
    updatedAt: 10,
  });

  const groups = groupWorkItems([zItem, aItem, bItem, cItem], []);
  assert.deepEqual(
    groups.map((group) => group.workspaceId),
    ["ws-a", "ws-b", "ws-c"],
  );
  assert.deepEqual(
    groups[0].items.map((item) => item.id),
    ["session:a-item", "session:z-item"],
  );
});

test("archived sessions leave normal groups out", () => {
  const archived = session({
    id: "archived",
    archived: true,
    createdAt: 1,
    updatedAt: 100,
  });
  const live = session({ id: "live", createdAt: 2, updatedAt: 5 });
  const gone = session({
    id: "gone",
    workspaceId: "ws-gone",
    archived: true,
    createdAt: 3,
    updatedAt: 200,
  });

  assert.deepEqual(groupWorkItems([archived, live, gone], []), [
    {
      workspaceId: "ws-1",
      items: [
        {
          id: "session:live",
          workspaceId: "ws-1",
          title: "live",
          mainSessionId: "live",
          sessionIds: ["live"],
        },
      ],
    },
  ]);
});

test("an archived session is dropped from a shared task", () => {
  const earlyArchived = session({
    id: "a",
    archived: true,
    task: { id: "T", title: "Task" },
    createdAt: 1,
  });
  const main = session({
    id: "b",
    task: { id: "T", title: "Task" },
    createdAt: 2,
  });
  const later = session({
    id: "c",
    task: { id: "T", title: "Task" },
    createdAt: 3,
  });
  const sessions = [earlyArchived, main, later];

  const item = groupWorkItems(sessions, [])[0].items[0];
  assert.deepEqual(item.sessionIds, ["b", "c"]);
  assert.equal(item.mainSessionId, "b");
  assert.deepEqual(
    workItemSessions(item, sessions, []).map((view) => [
      view.session.id,
      view.role,
    ]),
    [
      ["b", "main"],
      ["c", "subagent"],
    ],
  );
});

test("a partly archived run keeps its live sessions only", () => {
  const main = session({
    id: "main",
    archived: true,
    createdAt: 1,
    updatedAt: 100,
  });
  const worker = session({
    id: "worker",
    createdAt: 2,
    updatedAt: 10,
    orchestration: { runId: "r", role: "worker" },
  });
  const record = run({
    id: "r",
    main_session: "main",
    tasks: [runTask({ id: "t", worker_session: "worker" })],
  });
  const sessions = [main, worker];

  const item = groupWorkItems(sessions, [record])[0].items[0];
  assert.equal(item.id, "r");
  assert.equal(item.mainSessionId, "main");
  assert.deepEqual(item.sessionIds, ["worker"]);
  assert.deepEqual(
    workItemSessions(item, sessions, [record]).map((view) => [
      view.session.id,
      view.role,
    ]),
    [["worker", "worker"]],
  );
});

test("a run whose sessions are all archived stays as history", () => {
  const main = session({
    id: "main",
    archived: true,
    createdAt: 1,
    updatedAt: 2,
  });
  const worker = session({
    id: "worker",
    archived: true,
    createdAt: 2,
    updatedAt: 3,
    orchestration: { runId: "r", role: "worker" },
  });
  const reviewer = session({
    id: "reviewer",
    archived: true,
    createdAt: 3,
    updatedAt: 4,
  });
  const record = run({
    id: "r",
    main_session: "main",
    reviewer_session: "reviewer",
    tasks: [runTask({ id: "t", worker_session: "worker" })],
  });
  const sessions = [main, worker, reviewer];

  const item = groupWorkItems(sessions, [record])[0].items[0];
  assert.deepEqual(item.sessionIds, ["main", "worker", "reviewer"]);
  assert.deepEqual(
    workItemSessions(item, sessions, [record]).map((view) => [
      view.session.id,
      view.role,
    ]),
    [
      ["main", "main"],
      ["worker", "worker"],
      ["reviewer", "reviewer"],
    ],
  );
  assert.equal(workItemForSession("worker", sessions, [record])?.id, "r");
});

test("visible groups filter by whole-item archive state and search every member", async () => {
  const { visibleWorkGroups, workItemActivitySession } =
    await import("../packages/ui/src/work-items.ts");
  const main = session({
    id: "main",
    title: "Main",
    archived: false,
    status: "idle",
    updatedAt: 2,
  });
  const worker = session({
    id: "worker",
    title: "Special worker",
    archived: false,
    status: "waiting",
    updatedAt: 3,
  });
  const reviewer = session({
    id: "reviewer",
    title: "Reviewer",
    archived: false,
    status: "running",
    updatedAt: 4,
  });
  const record = run({
    id: "run",
    main_session: "main",
    reviewer_session: "reviewer",
    tasks: [runTask({ id: "task", worker_session: "worker" })],
  });
  const sessions = [main, worker, reviewer];
  assert.equal(
    visibleWorkGroups(sessions, [record], false, "special")[0]?.items[0]?.id,
    "run",
  );
  assert.equal(visibleWorkGroups(sessions, [record], true, "")[0], undefined);
  assert.equal(
    workItemActivitySession(
      visibleWorkGroups(sessions, [record], false, "")[0]!.items[0]!,
      sessions,
    )?.id,
    "worker",
  );
  const archived = sessions.map((item) => ({ ...item, archived: true }));
  assert.equal(
    visibleWorkGroups(archived, [record], true, "main")[0]?.items[0]?.id,
    "run",
  );
  assert.equal(visibleWorkGroups(archived, [record], false, "")[0], undefined);
});

test("a partly archived run remains active and search still sees live members", async () => {
  const { visibleWorkGroups } =
    await import("../packages/ui/src/work-items.ts");
  const main = session({ id: "main", title: "Archived main", archived: true });
  const worker = session({
    id: "worker",
    title: "Live worker",
    archived: false,
    status: "running",
  });
  const record = run({
    id: "run",
    main_session: "main",
    tasks: [runTask({ id: "task", worker_session: "worker" })],
  });
  assert.equal(
    visibleWorkGroups([main, worker], [record], false, "live")[0]?.items[0]?.id,
    "run",
  );
});

test("pooled review sessions stay under their project without session hints", () => {
  const record = run({
    id: "run",
    main_session: "main",
    reviewer_session: "r1",
    review_pool: ["r2"],
    second_reviewer: "cross",
  });
  const sessions = ["main", "r1", "r2", "cross"].map((id) => session({ id }));
  const item = workItemForSession("main", sessions, [record]);
  assert.equal(item?.runId, "run");
  assert.deepEqual(workItemForSession("r2", sessions, [record]), item);
  assert.deepEqual(workItemForSession("cross", sessions, [record]), item);
});
