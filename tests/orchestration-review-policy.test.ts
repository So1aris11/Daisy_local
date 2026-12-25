import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { api } from "@daisy-ai/contracts";
import { createApp } from "../packages/daisy/src/app.ts";
import { injectedClient } from "./fixtures/injected-client.ts";

test("only an owner can choose a review policy on creation or change it from project settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-policy-"));
  const ctx = await createApp({
    dataDir: dir,
    workspaceHome: dir,
    workspaceRoots: [dir],
    pinGate: false,
  });
  try {
    const owner = ctx.issueToken();
    const client = injectedClient(ctx.app, owner);
    const catalog = await client.catalog();
    const main = await client.create({
      agent: "kimi",
      title: "Policy",
      profileId: catalog.profiles.find((p) => p.agent === "kimi")!.id,
      workspaceId: catalog.workspaces[0]!.id,
    });
    // Simulate an active agent locally. No runner or external harness.
    await client.send(main.id, "Review");
    const job = ctx.store.one(
      "SELECT id FROM jobs WHERE session_id=?",
      main.id,
    );
    ctx.store.run("UPDATE jobs SET status='running' WHERE id=?", job.id);
    const agent = await ctx.access.ai.issue(main.id, job.id);
    const post = (
      url: string,
      auth: string,
      payload: Record<string, unknown>,
    ) =>
      ctx.app.inject({
        method: "POST",
        url,
        headers: { authorization: `Bearer ${auth}` },
        payload,
      });
    const url = "/api/orchestration/runs";
    for (const input of [{ reviewLevel: "L2" }, { reviewMinimum: "L2" }])
      assert.equal(
        (await post(url, agent.token, { mainSessionId: main.id, ...input }))
          .statusCode,
        403,
      );
    const ordinaryMain = await client.create({
      agent: "kimi",
      title: "Ordinary review",
      profileId: catalog.profiles.find((p) => p.agent === "kimi")!.id,
      workspaceId: catalog.workspaces[0]!.id,
    });
    const ordinary = await post(url, owner, { mainSessionId: ordinaryMain.id });
    assert.equal(ordinary.statusCode, 200, ordinary.body);
    assert.equal(ordinary.json().review_policy, "standard");
    const strictMain = await client.create({
      agent: "kimi",
      title: "Strict review",
      profileId: catalog.profiles.find((p) => p.agent === "kimi")!.id,
      workspaceId: catalog.workspaces[0]!.id,
    });
    const strict = await post(url, owner, {
      mainSessionId: strictMain.id,
      reviewPolicy: "adaptive",
      reviewLevel: "L3",
      reviewMinimum: "L3",
    });
    assert.equal(strict.statusCode, 200, strict.body);
    assert.equal(strict.json().review_policy, "adaptive");
    assert.equal(strict.json().review_level, "L3");
    assert.equal(strict.json().review_minimum, "L3");
    const create = { mainSessionId: main.id, reviewPolicy: "classic" };
    assert.equal((await post(url, agent.token, create)).statusCode, 403);
    const created = await post(url, owner, create);
    assert.equal(created.statusCode, 200, created.body);
    const run = created.json();
    assert.equal(run.review_policy, "classic");
    const path = `${url}/${run.id}/actions`;
    const change = {
      action: "review_policy",
      reviewPolicy: "adaptive",
      reviewLevel: "L3",
      reviewMinimum: "L2",
      crossReview: true,
      reviewParallelism: 3,
    };
    assert.equal((await post(path, agent.token, change)).statusCode, 403);
    assert.equal(
      (await post(url, owner, create)).json().review_policy,
      "classic",
    );
    const saved = await post(path, owner, change);
    assert.equal(saved.statusCode, 200, saved.body);
    const updated = saved.json();
    assert.equal(updated.review_policy, "adaptive");
    assert.equal(updated.review_level, "L3");
    assert.equal(updated.review_minimum, "L2");
    assert.equal(updated.cross_review, true);
    assert.equal(updated.review_parallelism, 3);
    assert.equal(
      (await post(url, owner, create)).json().review_policy,
      "adaptive",
    );

    // Local-only edition: sharing a file from another workspace is never
    // available. The AI never grants it; the owner gets 409 share_unavailable,
    // even when another workspace exists.
    const share = {
      action: "review_share",
      sharedFile: { name: "daily", workspaceId: "data", path: "prices/daily.csv" },
    };
    assert.equal((await post(path, agent.token, share)).statusCode, 403);
    const first = await post(path, owner, share);
    assert.equal(first.statusCode, 409, first.body);
    assert.equal(first.json().code, "orchestration_verification");
    ctx.store.run(
      "INSERT INTO workspaces(id,node_id,label,path) VALUES(?,?,?,?)",
      "data", main.nodeId, "Data", join(dir, "data"),
    );
    const again = await post(path, owner, share);
    assert.equal(again.statusCode, 409, "no single-file grant between local workspaces");
    assert.equal(again.json().code, "orchestration_verification");
    const listed = await client.call(api.orchestration.orchestrationList, {});
    assert.deepEqual(listed.find((item) => item.id === run.id)?.review_shares ?? [], []);
    const restore = {
      action: "review_policy",
      reviewPolicy: "standard",
      reviewLevel: "L2",
      reviewMinimum: "L1",
      crossReview: false,
    };
    assert.equal((await post(path, agent.token, restore)).statusCode, 403);
    const result = await post(path, owner, restore);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().review_policy, "standard");
    const savedList = await client.call(api.orchestration.orchestrationList, {});
    assert.equal(savedList.find(item => item.id === run.id)?.review_policy, "standard");
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
