import type {
  Item,
  ItemOrigin,
  OrchestrationItemSource,
} from "../../../contracts/src/items.ts";
import type { Store } from "../store/index.ts";

type Detail = Omit<
  OrchestrationItemSource,
  "runId" | "senderSessionId" | "role" | "agent" | "model"
>;

/** Identity comes from persisted membership and sessions, never tool arguments. */
export function orchestrationOrigin(
  store: Store,
  runId: string,
  senderId: string,
  detail: Detail,
): ItemOrigin | undefined {
  const run = store.one("SELECT * FROM orchestration_runs WHERE id=?", runId);
  const sender = store.session(senderId);
  if (!run || !sender) return;
  const worker = store.one(
    "SELECT name FROM orchestration_workers WHERE run_id=? AND session_id=?",
    runId,
    senderId,
  );
  const role =
    run.main_session === senderId
      ? "main"
      : run.reviewer_session === senderId ||
          run.second_reviewer === senderId ||
          JSON.parse(run.review_pool ?? "[]").includes(senderId)
        ? "reviewer"
        : "worker";
  if (
    role === "worker" &&
    !worker &&
    !store.one(
      "SELECT 1 FROM orchestration_tasks WHERE run_id=? AND worker_session=?",
      runId,
      senderId,
    )
  )
    return;
  const profile = store.one(
    "SELECT data FROM profiles WHERE id=?",
    sender.profileId,
  );
  const model =
    sender.runtime?.model ||
    sender.settings?.model ||
    (profile ? JSON.parse(profile.data).model : "");
  return {
    type: "peer-reply",
    senderKind: "agent",
    senderName: worker?.name || (role === "worker" ? sender.title : role),
    ownerName: "",
    place: "",
    messageId: detail.taskId || senderId,
    question: detail.summary,
    orchestration: {
      ...detail,
      runId,
      senderSessionId: senderId,
      role,
      agent: sender.agent,
      ...(model ? { model } : {}),
    },
  };
}

/** Read old injected items through trusted request IDs; never rewrite history or replay a job. */
export function orchestrationItem(
  store: Store,
  sid: string,
  item: Item,
  requestId?: string,
): Item {
  if (item.origin || item.kind !== "user" || !item.id.startsWith("user:"))
    return item;
  const job =
    requestId === undefined
      ? store.one(
          "SELECT request_id FROM jobs WHERE id=? AND session_id=?",
          item.id.slice(5),
          sid,
        )
      : undefined;
  const request = requestId ?? String(job?.request_id || "");
  if (!request.startsWith("orchestration")) return item;
  let origin: ItemOrigin | undefined;
  const report = /^orchestration-report:([^:]+):(\d+):([a-z]+)$/.exec(request);
  const message = /^orchestration-message:([^:]+)$/.exec(request);
  const task = /^orchestration(-review)?:([^:]+):(\d+)$/.exec(request);
  if (report) {
    const row = store.one(
      "SELECT r.*,t.run_id,t.title FROM orchestration_reports r JOIN orchestration_tasks t ON t.id=r.task_id WHERE r.task_id=? AND r.attempt=? AND r.status=? ORDER BY r.created DESC LIMIT 1",
      report[1],
      Number(report[2]),
      report[3],
    );
    if (
      row &&
      store.one(
        "SELECT 1 FROM orchestration_runs WHERE id=? AND main_session=?",
        row.run_id,
        sid,
      )
    )
      origin = orchestrationOrigin(store, row.run_id, row.actor_session, {
        kind: "report",
        taskId: row.task_id,
        reportId: row.id,
        title: row.title,
        status: row.status,
        summary: row.summary,
        evidence: row.evidence,
        files: JSON.parse(row.files || "[]"),
        attempt: row.attempt,
      });
  } else if (message) {
    const row = store.one(
      "SELECT * FROM orchestration_messages WHERE id=? AND recipient_session=?",
      message[1],
      sid,
    );
    if (row)
      origin = orchestrationOrigin(store, row.run_id, row.sender_session, {
        kind: "message",
        status: "message",
        summary: row.body,
      });
  } else if (task) {
    const row = store.one(
      "SELECT t.*,r.main_session,r.reviewer_session,r.second_reviewer,r.review_pool FROM orchestration_tasks t JOIN orchestration_runs r ON r.id=t.run_id WHERE t.id=?",
      task[2],
    );
    if (
      row &&
      (task[1]
        ? row.reviewer_session === sid ||
          row.second_reviewer === sid ||
          JSON.parse(row.review_pool ?? "[]").includes(sid)
        : row.worker_session === sid)
    )
      origin = orchestrationOrigin(store, row.run_id, row.main_session, {
        kind: task[1] ? "review" : "task",
        taskId: row.id,
        title: row.title,
        status: task[1] ? "reviewing" : "running",
        summary: row.prompt,
        evidence: row.acceptance,
        attempt: Number(task[3]),
      });
  }
  return origin ? { ...item, origin } : item;
}

/** One job lookup per transcript page, including ordinary conversations. */
export function orchestrationItems(
  store: Store,
  sid: string,
  items: Item[],
): Item[] {
  const ids = items
    .filter(
      (item) =>
        !item.origin && item.kind === "user" && item.id.startsWith("user:"),
    )
    .map((item) => item.id.slice(5));
  if (!ids.length) return items;
  const requests = new Map<string, string>(
    store
      .all(
        "SELECT id,request_id FROM jobs WHERE session_id=? AND request_id GLOB 'orchestration*' AND id IN (SELECT value FROM json_each(?))",
        sid,
        JSON.stringify(ids),
      )
      .map((row) => [row.id, row.request_id]),
  );
  if (!requests.size) return items;
  return items.map((item) => {
    const request = requests.get(item.id.slice(5));
    return request ? orchestrationItem(store, sid, item, request) : item;
  });
}
