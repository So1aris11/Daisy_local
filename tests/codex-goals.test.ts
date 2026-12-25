import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SendSchema, goalEligible } from "../packages/contracts/src/index.ts";
import { codexAgent } from "../packages/daisy/src/harness/codex.ts";
import { noHooks, type Runtime } from "../packages/daisy/src/harness/shared.ts";
import { checkHarness } from "../packages/daisy/src/harness/compatibility.ts";

test("goals require explicit, nonqueued controls and an eligible Codex chat", async () => {
  const msg = { requestId: "request-1", text: "check the tests" };
  assert.equal(SendSchema.parse(msg).goal, undefined);
  assert.deepEqual(
    SendSchema.parse({ ...msg, goal: { action: "start", tokenBudget: 9000 } })
      .goal,
    { action: "start", tokenBudget: 9000 },
  );
  for (const fields of [
    { goal: { action: "start", tokenBudget: 0 } },
    { goal: { action: "start" }, delivery: "queue" },
    { goal: { action: "start" }, text: " " },
    { goal: { action: "resume" } },
    { goal: { action: "clear" }, text: "", attachmentIds: ["oops"] },
    { goal: { action: "clear", tokenBudget: 1 }, text: "" },
  ])
    assert.equal(SendSchema.safeParse({ ...msg, ...fields }).success, false);
  assert.ok(
    SendSchema.safeParse({ ...msg, text: "", goal: { action: "resume" } })
      .success,
  );
  const main: any = { agent: "codex", orchestration: { role: "main" } };
  assert.ok(goalEligible(main));
  assert.ok(goalEligible({ agent: "codex" } as any));
  for (const s of [
    { agent: "kimi" },
    { agent: "deepseek" },
    { sidecar: {} },
    { resident: {} },
    { orchestration: { role: "reviewer" } },
    { orchestration: { role: "worker" } },
  ])
    assert.equal(goalEligible({ ...main, ...s }), false);
  const cap = await checkHarness("codex", "0.179", async (a) =>
    a[0] === "features" ? "goals     stable   true\n" : "app-server",
  );
  assert.equal(cap.goals, true);
  assert.equal(
    (
      await checkHarness(
        "codex",
        "0.179",
        async () => "defer_goal_tools stable true\ngoals stable false",
      )
    ).goals,
    false,
  );
});

async function fixture(
  run: (
    turn: (
      id: string,
      action?: string,
      abort?: AbortController,
    ) => Promise<any>,
    events: any[],
  ) => Promise<void>,
) {
  const original = process.env.DAISY_CODEX_BIN;
  process.env.DAISY_CODEX_BIN = resolve("tests/fixtures/agent.cjs");
  process.env.DAISY_FIXTURE_GOALS = "1";
  const job = (id: string, action?: string): any => ({
    id,
    session: { id: "session", agent: "codex", nativeId: null },
    profile: { id: "profile", label: "test", authMode: "subscription" },
    attachments: [],
    text: action === "start" ? "test objective" : action ? "" : "ordinary",
    ...(action
      ? {
          goal: {
            action,
            ...(action === "start" ? { tokenBudget: 8888 } : {}),
          },
        }
      : {}),
  });
  const agent = codexAgent(job("first"), process.cwd(), noHooks, true);
  const events: any[] = [];
  try {
    await run(async (id, action, abort = new AbortController()) => {
      const j = job(id, action);
      if (id === "recovered") {
        j.checkPreviousGoal = true;
      }
      const r: Runtime = {
        job: j,
        cwd: process.cwd(),
        prompt: j.text,
        files: [],
        signal: abort.signal,
        emit(type, item) {
          if (type === "item") events.push(item);
        },
        flush: async () => {},
        approve: async () => ({ optionId: "decline" }),
      };
      return agent.turn(r);
    }, events);
  } finally {
    agent.stop();
    delete process.env.DAISY_FIXTURE_GOALS;
    if (original === undefined) delete process.env.DAISY_CODEX_BIN;
    else process.env.DAISY_CODEX_BIN = original;
  }
}
test(
  "a goal covers two native turns, ignores another thread and leaves ordinary messages alone",
  { timeout: 12000 },
  () =>
    fixture(async (turn, events) => {
      await turn("a", "start");
      const goals = events.filter((i) => i.id === "a:codex-goal");
      assert.equal(goals.at(-1)?.input.status, "complete");
      assert.equal(goals.at(-1)?.input.tokenBudget, 8888);
      assert.equal(goals.at(-1)?.input.tokensUsed, 42);
      assert.equal(goals.at(-1)?.input.objective, "test objective");
      assert.ok(events.some((i) => i.text === "second turn"));
      await turn("b");
      assert.ok(events.some((i) => i.text === "ordinary reply"));
      assert.ok(!events.some((i) => i.id === "b:codex-goal"));
      await turn("c", "clear");
      assert.equal(
        events.filter((i) => i.id === "c:codex-goal").at(-1)?.input.status,
        "cleared",
      );
    }),
);
test(
  "a stale active goal is paused before an ordinary post-crash message",
  { timeout: 9000 },
  () =>
    fixture(async (turn, events) => {
      process.env.DAISY_FIXTURE_GOALS = "recover";
      await turn("recovered");
      assert.ok(events.some((i) => i.text === "ordinary reply"));
      assert.ok(!events.some((i) => i.text === "second turn"));
    }),
);
test(
  "stop pauses a goal and interrupts the current continuation, then resumes once",
  { timeout: 12000 },
  () =>
    fixture(async (turn, events) => {
      const stop = new AbortController();
      const pending = turn("s", "start", stop);
      pending.catch(() => {});
      for (
        let i = 0;
        i < 200 && !events.some((i) => i.text === "second turn");
        i++
      )
        await new Promise((r) => setTimeout(r, 15));
      stop.abort();
      await assert.rejects(pending);
      assert.equal(
        events.filter((i) => i.id === "s:codex-goal").at(-1)?.input.status,
        "paused",
      );
      await turn("r", "resume");
      assert.equal(
        events.filter((i) => i.id === "r:codex-goal").at(-1)?.input.status,
        "complete",
      );
      assert.equal(events.filter((i) => i.text === "resumed reply").length, 1);
    }),
);
