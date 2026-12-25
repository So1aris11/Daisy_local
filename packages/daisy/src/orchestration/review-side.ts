import { id, type Store } from "../store/index.ts";
import { LocalizedError } from "../app/errors.ts";
import { ownerT } from "../platform/language.ts";
import { redact } from "../observe/redact.ts";
import { receipt } from "./recovery.ts";
import type { IndependentReview } from "./independent-review.ts";
import type { Session, Profile } from "../../../contracts/src/index.ts";

export interface SideInput {
  jobId: string;
  assignmentId: string;
  taskId: string;
  prompt: string;
  worker: Pick<Session, "agent" | "nativeId" | "ownerId" | "nodeId" | "lang">;
  runId: string;
  profile: Profile;
}
export interface ReviewSide {
  respond(
    input: SideInput,
    signal: AbortSignal,
  ): Promise<{ via: "context" | "fork"; answer: string } | null>;
}
type Check = () => ReturnType<IndependentReview["clarification"]>;
function stale(): never {
  throw new LocalizedError(
    409,
    "orchestration_stale",
    "server-orchestration.scheduler.stale",
  );
}
function result(row?: { id: string; answer?: string | null; via: string }) {
  return row?.answer
    ? {
        questionId: row.id,
        answered: true,
        via: row.via,
        answer: row.answer,
        next: ownerT()("server-review.sideContinue"),
      }
    : {
        answered: false,
        reason: row?.via ?? "unavailable",
        next: ownerT()("server-review.sideUnavailable"),
      };
}

type Pending = {
  question: string;
  assignment: string;
  controller: AbortController;
  waiters: number;
  promise: Promise<ReturnType<typeof result>>;
};

// A disconnected duplicate cannot cancel a question another reviewer call
// still needs. Stop the generation as soon as its last caller goes away.
function joinQuestion(pending: Pending, signal?: AbortSignal) {
  pending.waiters++;
  const detach = () => {
    if (--pending.waiters === 0) pending.controller.abort();
  };
  if (signal?.aborted) detach();
  else signal?.addEventListener("abort", detach, { once: true });
  return pending.promise.finally(() =>
    signal?.removeEventListener("abort", detach),
  );
}

export class ReviewQuestions {
  private active = new Map<string, Pending>();
  constructor(
    private store: Store,
    private side?: ReviewSide,
  ) {}
  private source(r: any) {
    const row = this.store.one(
      `SELECT t.run_id,t.profile_id,t.worker_session,t.agent,t.title,t.prompt,t.acceptance,t.review_criteria,
     a.id,a.job_id,a.side_identity,p.summary,p.files,p.evidence ${receipt}
     WHERE t.id=? AND p.id=?`,
      r.task_id,
      r.ready_id,
    );
    if (!row) stale();
    const w = this.store.session(row.worker_session);
    if (
      !w ||
      w.archived ||
      w.deleting ||
      w.orchestration?.role !== "worker" ||
      w.orchestration.runId !== row.run_id ||
      w.profileId !== row.profile_id ||
      w.agent !== row.agent
    )
      stale();
    const pin = row.side_identity ? JSON.parse(row.side_identity) : undefined;
    if (
      pin &&
      (pin.profileId !== w.profileId || pin.workspaceId !== w.workspaceId)
    )
      stale();
    const p = this.store.one(
      "SELECT id,data FROM profiles WHERE id=? AND owner_id=? AND node_id=?",
      w.profileId,
      w.ownerId,
      w.nodeId,
    );
    if (!p) stale();
    const profile = JSON.parse(p.data);
    if (profile.agent !== w.agent) stale();
    profile.id = p.id;
    profile.model = pin?.model ?? w.settings?.model ?? profile.model;
    return { row, worker: w, profile };
  }

  ask(check: Check, signal?: AbortSignal) {
    const { review: r, question, dialog } = check();
    if (signal?.aborted)
      return Promise.resolve(result({ id: "", via: "cancelled" }));
    const { row, worker, profile } = this.source(r);
    const previous = this.store.one(
      `SELECT id,answer,via FROM orchestration_side_answers
        WHERE ready_id=? AND question=? AND answer IS NOT NULL
        UNION ALL SELECT id,answer,'legacy' FROM orchestration_clarifications
        WHERE ready_id=? AND question=? AND answer IS NOT NULL LIMIT 1`,
      r.ready_id,
      question,
      r.ready_id,
      question,
    );
    if (previous) return Promise.resolve(result(previous));
    const pending = this.active.get(r.ready_id);
    if (pending && !pending.controller.signal.aborted) {
      if (pending.assignment !== r.assignment_id) pending.controller.abort();
      else if (pending.question === question)
        return joinQuestion(pending, signal);
      else return Promise.resolve(result({ id: "", via: "busy" }));
    }
    if (!this.side) return Promise.resolve(result());
    // Items are keyed by jobId:key. Never read "latest" session items, tool
    // payloads, reasoning, live input for a subsequent assignment, or secrets.
    const notes = this.store
      .all(
        `SELECT substr(json_extract(data,'$.text'),1,1600) AS note FROM items
    WHERE session_id=? AND id GLOB ? AND json_extract(data,'$.kind')='assistant'
    AND coalesce(json_extract(data,'$.retracted'),0)=0 ORDER BY rowid DESC LIMIT 6`,
        worker.id,
        row.job_id + ":*",
      )
      .reverse()
      .map((x) => x.note);
    const context = redact(
      JSON.stringify({
        title: row.title,
        goal: row.prompt.slice(0, 5000),
        acceptance: row.acceptance.slice(0, 3000),
        criteria: row.review_criteria?.slice(0, 3000),
        summary: row.summary.slice(0, 4000),
        files: row.files.slice(0, 3000),
        evidence: row.evidence.slice(0, 3000),
        notes,
        dialog: dialog(),
      }),
    );
    const input: SideInput = {
      taskId: r.task_id,
      assignmentId: row.id,
      jobId: row.job_id,
      runId: row.run_id,
      worker: {
        agent: worker.agent,
        nativeId: worker.nativeId,
        nodeId: worker.nodeId,
        ownerId: worker.ownerId,
        lang: worker.lang,
      },
      profile,
      prompt: ownerT()("server-review.sidePrompt", {
        context,
        question: JSON.stringify(question),
      }),
    };
    const assertCurrent = () => {
      const now = check().review;
      if (
        now.id !== r.id ||
        now.ready_id !== r.ready_id ||
        now.assignment_id !== r.assignment_id ||
        this.source(now).row.id !== row.id
      )
        stale();
    };
    const controller = new AbortController();
    const promise = this.run(
      this.side,
      input,
      assertCurrent,
      r,
      question,
      controller,
    ).finally(() => {
      if (this.active.get(r.ready_id)?.controller === controller)
        this.active.delete(r.ready_id);
    });
    const entry = {
      question,
      assignment: r.assignment_id,
      controller,
      waiters: 0,
      promise,
    };
    this.active.set(r.ready_id, entry);
    return joinQuestion(entry, signal);
  }

  private async run(
    side: ReviewSide,
    input: SideInput,
    assertCurrent: () => void,
    r: any,
    question: string,
    ctrl: AbortController,
  ) {
    const watch = setInterval(() => {
      try {
        assertCurrent();
      } catch {
        ctrl.abort();
      }
    }, 750);
    try {
      const response = await Promise.race([
        new Promise<null>((resolve) =>
          ctrl.signal.addEventListener("abort", () => resolve(null), {
            once: true,
          }),
        ),
        Promise.resolve()
          .then(() =>
            ctrl.signal.aborted ? null : side.respond(input, ctrl.signal),
          )
          .catch(() => null),
      ]);
      const answer =
        redact(response?.answer?.trim().slice(0, 3500) || "") || null;
      const via = answer ? response!.via : "unavailable";
      return this.store.atomic(() => {
        assertCurrent();
        if (ctrl.signal.aborted) return result({ id: "", via: "cancelled" });
        const key = id();
        this.store.run(
          `INSERT INTO orchestration_side_answers(id,task_id,review_id,ready_id,assignment_id,question,answer,via,created)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(ready_id,question) DO UPDATE SET
          id=excluded.id,review_id=excluded.review_id,assignment_id=excluded.assignment_id,
          answer=excluded.answer,via=excluded.via,created=excluded.created
        WHERE orchestration_side_answers.answer IS NULL`,
          key,
          r.task_id,
          r.id,
          r.ready_id,
          r.assignment_id,
          question,
          answer,
          via,
          Date.now(),
        );
        return result({ id: key, answer, via });
      });
    } finally {
      clearInterval(watch);
    }
  }
}
