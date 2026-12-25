import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { DaisyClient } from "../packages/client/src/index.ts";
import {
  runNode,
  type NodeConfig,
} from "../packages/daisy/src/turns/worker.ts";

test(
  "a Codex goal survives a tail refresh, rejects queued activation and clears without a new user message",
  { timeout: 35000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "daisy-goal-e2e-"));
    const ctx = await createApp({
      pinGate: false,
      bootstrap: true,
      workspaceHome: dir,
      workspaceRoots: [dir],
      dataDir: dir,
    });
    const url = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const c = new DaisyClient(url, ctx.issueToken());
    const config: NodeConfig = JSON.parse(
      readFileSync(join(dir, "runner.json"), "utf8"),
    );
    config.api = ctx.runnerApi(config.nodeId);
    config.identityRoot ??= join(dir, "runner-state-root");
    const controller = new AbortController();
    const saved = new Map<string, string | undefined>();
    for (const [agent, file] of Object.entries({
      CODEX: resolve("tests/fixtures/agent.cjs"),
      KIMI: join(dir, "none"),
      DEEPSEEK: join(dir, "none"),
      CLAUDE: join(dir, "none"),
      OPENCODE: join(dir, "none"),
      ANTIGRAVITY: join(dir, "none"),
    })) {
      const key = "DAISY_" + agent + "_BIN";
      saved.set(key, process.env[key]);
      process.env[key] = file;
    }
    process.env.DAISY_FIXTURE_GOALS = "1";
    const worker = runNode(config, controller.signal);
    try {
      const cat = await c.catalog();
      const create = (agent: "codex" | "claude") =>
        c.create({
          agent,
          title: "goals",
          workspaceId: cat.workspaces[0]!.id,
          profileId: cat.profiles.find((p) => p.agent === agent)!.id,
        });
      const s = await create("codex");
      const other = await create("claude");
      const until = async (
        ok: (x: Awaited<ReturnType<typeof c.snapshot>>) => boolean,
      ) => {
        for (let i = 0; i < 100; i++) {
          const x = await c.snapshot(s.id, { tail: 1 });
          if (ok(x)) return x;
          await new Promise((r) => setTimeout(r, 80));
        }
        const x = await c.snapshot(s.id);
        throw Error(
          JSON.stringify({
            state: x.session.status,
            goal: x.codexGoals,
            issues: x.items
              .filter((i) => i.status === "error")
              .map((i) => i.text)
              .slice(-2),
          }),
        );
      };
      const start = (id: string, rid: string) =>
        c.send(id, "test objective", [], rid, "normal", null, [], {
          action: "start",
          tokenBudget: 8888,
        });
      await until((x) => !!x.codexGoals);
      await assert.rejects(start(other.id, "goal-reject"));
      const first = await start(s.id, "goal-request");
      assert.equal((await start(s.id, "goal-request")).id, first.id);
      await assert.rejects(start(s.id, "goal-running"));
      const done = await until(
        (x) =>
          x.session.status === "idle" &&
          x.codexGoals?.current?.status === "complete",
      );
      assert.equal(done.codexGoals?.current?.tokensUsed, 42);
      await c.send(s.id, "", [], "goal-clear", "normal", null, [], {
        action: "clear",
      });
      await until(
        (x) => x.session.status === "idle" && x.codexGoals?.current === null,
      );
      assert.equal(
        (await c.snapshot(s.id)).items.filter((i) => i.kind === "user").length,
        1,
      );
    } finally {
      controller.abort();
      await worker;
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      delete process.env.DAISY_FIXTURE_GOALS;
      await ctx.app.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  },
);
