import type { GoalState } from "../../../contracts/src/message.ts";
import type { JsonProcess } from "../turns/transport.ts";

/** One explicit user goal spans a sequence of native root turns. Codex owns
 * continuation. We never synthesize "keep going" messages or retry mutations. */
export class CodexGoal {
  private state?: GoalState;
  private pausing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private epoch = 0;
  private closed = false;
  private pending = false;
  private revision = 0;
  constructor(
    private process: Pick<JsonProcess, "request">,
    private threadId: string,
    private publish: (g: GoalState) => void,
    private changed: () => void,
    private fail: (err: Error) => void,
    private stalled: () => Error,
  ) {}
  get active() {
    return this.pending || this.state?.status === "active";
  }
  private update(goal: any) {
    if (this.closed || (goal?.threadId && goal.threadId !== this.threadId))
      return;
    this.revision++;
    this.state = {
      objective: String(goal?.objective ?? "").slice(0, 4000),
      status: goal?.status ?? "cleared",
      tokensUsed: goal?.tokensUsed ?? 0,
      tokenBudget: goal?.tokenBudget ?? null,
      timeUsedSeconds: goal?.timeUsedSeconds ?? 0,
    };
    this.publish(this.state);
    this.changed();
  }
  notification(method: string, data: any) {
    if (data.threadId !== this.threadId) return;
    if (method === "thread/goal/updated" && data.goal) this.update(data.goal);
    if (method === "thread/goal/cleared") this.update(null);
  }
  async read() {
    const r = await this.process.request(
      "thread/goal/get",
      { threadId: this.threadId },
      8000,
    );
    return r.goal;
  }
  showExisting(goal: unknown) {
    this.update(goal);
  }
  async clear() {
    await this.process.request(
      "thread/goal/clear",
      { threadId: this.threadId, origin: "user" },
      8000,
    );
    if (this.state?.status !== "cleared") this.update(null);
  }
  arm() {
    this.pending = true;
  }
  async activate(objective?: string, tokenBudget?: number) {
    this.pending = true;
    const rev = this.revision;
    const result = await this.process.request(
      "thread/goal/set",
      {
        threadId: this.threadId,
        origin: "user",
        status: "active",
        ...(objective ? { objective, tokenBudget: tokenBudget ?? null } : {}),
      },
      10000,
    );
    if (!result.goal?.status) throw this.stalled();
    this.pending = false;
    if (this.revision === rev) this.update(result.goal);
    else this.changed();
  }
  started() {
    this.epoch++;
    clearTimeout(this.timer);
  }
  /** A missing continuation must not leave an idle Runner occupied forever. */
  waiting() {
    this.started();
    const epoch = this.epoch;
    this.timer = setTimeout(async () => {
      try {
        const goal = await this.read();
        if (epoch !== this.epoch || this.closed) return;
        this.update(goal);
        if (this.active) this.fail(this.stalled());
      } catch {
        if (epoch === this.epoch && !this.closed) this.fail(this.stalled());
      }
    }, 15000);
  }
  pause(user: boolean) {
    return (this.pausing ??= this.process
      .request(
        "thread/goal/set",
        {
          threadId: this.threadId,
          origin: user ? "user" : "automatic",
          status: "paused",
        },
        4000,
      )
      .then((r) => {
        if (r.goal) this.update(r.goal);
      }));
  }
  close() {
    this.closed = true;
    this.started();
  }
}
