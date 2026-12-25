import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../packages/daisy/src/app.ts";
import { sessionHelpers } from "../packages/daisy/src/app/sessions.ts";
import { OrchestrationService } from "../packages/daisy/src/orchestration/service.ts";
import { ownerUser } from "../packages/daisy/src/access/owner.ts";
import { runCodex } from "../packages/daisy/src/harness/codex.ts";
import { jobPayloadHelpers } from "../packages/daisy/src/app/job-payload.ts";
import { profileHelpers } from "../packages/daisy/src/app/profiles.ts";
import { acpMcpServers } from "../packages/daisy/src/harness/mcp-servers.ts";
import { preparePrompt } from "../packages/daisy/src/harness/shared.ts";
import type { Runtime } from "../packages/daisy/src/harness/shared.ts";

test("GPT main, persistent worker and independent read-only reviewer complete an audited run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-gpt-roles-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const helpers = sessionHelpers({
      store: ctx.store,
      opts: { dataDir: dir },
      usableNode: () => {},
    } as any);
    const service = new OrchestrationService({
      store: ctx.store,
      createSession: helpers.createSession,
      broadcast: (event) => event,
    });
    const profile = JSON.parse(
      ctx.store.one(
        "SELECT data FROM profiles WHERE json_extract(data,'$.agent')='codex' LIMIT 1",
      ).data,
    );
    const workspace = ctx.store.one("SELECT id FROM workspaces LIMIT 1");
    const create = (title: string) =>
      helpers.createSession(ownerUser(), {
        agent: "codex",
        profileId: profile.id,
        workspaceId: workspace.id,
        workspaceMode: "shared",
        title,
      });
    const main = create("GPT coordinator");
    const run = service.createRun(
      ownerUser(),
      main.id,
      profile.id,
      profile.id,
      "manual",
    );
    const reviewer = ctx.store.session(run.reviewer_session)!;
    const reviewProfile = JSON.parse(
      ctx.store.one("SELECT data FROM profiles WHERE id=?", reviewer.profileId)
        .data,
    );
    assert.equal(reviewer.agent, "codex");
    assert.notEqual(reviewer.id, main.id);
    assert.equal(reviewProfile.sandboxMode, "read-only");
    assert.equal(reviewProfile.permissionMode, "auto");
    assert.equal(reviewProfile.kind, "orchestration-reviewer");
    assert.equal(
      JSON.parse(
        ctx.store.one("SELECT data FROM profiles WHERE id=?", profile.id).data,
      ).sandboxMode,
      undefined,
    );
    const worker = service.call(main.id, "orchestrator_worker_ensure", {
      name: "gpt-builder",
      responsibilities: "Build the artifact",
    });
    assert.equal(worker.agent, "codex");
    assert.equal(
      service.call(main.id, "orchestrator_worker_ensure", {
        name: "gpt-builder",
      }).session_id,
      worker.session_id,
    );
    const task = service.call(main.id, "orchestrator_task_create", {
      title: "Artifact",
      prompt: "Write a small artifact",
      acceptance: "Exact content verified",
      workerName: "gpt-builder",
    });
    assert.equal(task.worker_session, worker.session_id);
    writeFileSync(join(dir, "proof.txt"), "verified\n");
    const report = (actor: string, status: string) =>
      service.call(actor, "orchestrator_report", {
        taskId: task.id,
        status,
        summary: "Artifact checked",
        evidence: "Exact bytes",
        files: ["proof.txt"],
      });
    assert.equal(report(worker.session_id, "ready").status, "ready");
    assert.equal(
      ctx.store.one(
        "SELECT count(*) AS n FROM jobs WHERE session_id=? AND request_id LIKE 'orchestration-report:%'",
        main.id,
      ).n,
      1,
    );
    service.call(main.id, "orchestrator_review", { taskId: task.id });
    // Even a writable policy and bypass resolver cannot loosen the reviewer.
    reviewer.settings = { ...reviewer.settings, permissionPolicy: "bypass" };
    ctx.store.save(reviewer);
    const payload = jobPayloadHelpers({
      store: ctx.store,
      ...profileHelpers({ store: ctx.store } as any),
      scheduler: { claimReports: (job: any) => job },
      sidecars: { carry: (job: any) => job },
      access: { ownerStartedTurn: () => true, issuer: { get: () => null } },
      promptLayers: { guideFor: () => null },
      bypass: {
        forLaunch: (_session: any, p: any) => ({
          ...p,
          permissionMode: "never",
          sandboxMode: "danger-full-access",
        }),
      },
    } as any).jobPayload(
      ctx.store.one(
        "SELECT * FROM jobs WHERE session_id=? LIMIT 1",
        reviewer.id,
      ),
    );
    assert.equal(payload.profile.sandboxMode, "read-only");
    assert.equal(payload.profile.permissionMode, "auto");
    assert.equal(
      service.call(reviewer.id, "orchestrator_file_check", {
        path: "proof.txt",
        expectedText: "verified\n",
      }).matches,
      true,
    );
    assert.throws(() => report(worker.session_id, "approved"));
    assert.throws(() =>
      service.call(reviewer.id, "orchestrator_task_create", {
        title: "Forbidden",
      }),
    );
    report(reviewer.id, "rejected");
    const retry = service.call(main.id, "orchestrator_dispatch", {
      taskId: task.id,
    });
    assert.equal(retry.worker_session, worker.session_id);
    assert.equal(retry.attempt, 2);
    report(worker.session_id, "ready");
    service.call(main.id, "orchestrator_review", { taskId: task.id });
    report(reviewer.id, "approved");
    ctx.store.run("UPDATE jobs SET status='completed' WHERE session_id IN (?,?)",
      worker.session_id, reviewer.id);
    assert.equal(
      service.call(main.id, "orchestrator_complete", {}).status,
      "idle",
    );
    const other = create("Other GPT coordinator");
    const otherRun = service.createRun(
      ownerUser(),
      other.id,
      profile.id,
      profile.id,
      "manual",
    );
    const pending = service.call(other.id, "orchestrator_task_create", {
      title: "Other run task",
      prompt: "Scoped work",
      acceptance: "Verified",
      dispatch: false,
    });
    for (const tool of ["orchestrator_dispatch", "orchestrator_review"])
      assert.throws(
        () =>
          service.call(main.id, tool, { runId: run.id, taskId: pending.id }),
        (error: any) => error.code === "orchestration_role",
      );
    assert.equal(service.view(otherRun.id).tasks[0]!.status, "pending");
    assert.throws(() =>
      service.call(worker.session_id, "orchestrator_run_create", {
        mainSessionId: other.id,
      }),
    );
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GPT and Kimi can be mixed independently in every orchestration role", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-mixed-roles-"));
  const ctx = await createApp({
    pinGate: false,
    workspaceHome: dir,
    workspaceRoots: [dir],
    dataDir: dir,
  });
  try {
    const helpers = sessionHelpers({
      store: ctx.store,
      opts: { dataDir: dir },
      usableNode: () => {},
    } as any);
    const service = new OrchestrationService({
      store: ctx.store,
      createSession: helpers.createSession,
      broadcast: (event) => event,
    });
    const profiles = Object.fromEntries(
      ["codex", "kimi"].map((agent) => [
        agent,
        ctx.store.one(
          "SELECT id FROM profiles WHERE json_extract(data,'$.agent')=? LIMIT 1",
          agent,
        ).id,
      ]),
    );
    const workspace = ctx.store.one("SELECT id FROM workspaces LIMIT 1");
    for (const mainAgent of ["codex", "kimi"] as const)
      for (const workerAgent of ["codex", "kimi"] as const)
        for (const reviewerAgent of ["codex", "kimi"] as const) {
          const main = helpers.createSession(ownerUser(), {
            agent: mainAgent,
            profileId: profiles[mainAgent],
            workspaceId: workspace.id,
            workspaceMode: "shared",
            title: "Mixed team",
          });
          const run = service.createRun(
            ownerUser(),
            main.id,
            profiles[reviewerAgent],
            profiles[workerAgent],
            "manual",
          );
          const task = service.call(main.id, "orchestrator_task_create", {
            title: "Work",
            prompt: "Work",
            acceptance: "Checked",
          });
          assert.equal(
            ctx.store.session(task.worker_session)!.agent,
            workerAgent,
          );
          assert.equal(
            ctx.store.session(run.reviewer_session)!.agent,
            reviewerAgent,
          );
          assert.equal(
            new Set([main.id, task.worker_session, run.reviewer_session]).size,
            3,
          );
          service.call(task.worker_session, "orchestrator_report", {
            taskId: task.id,
            status: "ready",
            summary: "Ready",
          });
          service.call(main.id, "orchestrator_review", { taskId: task.id });
          service.call(run.reviewer_session, "orchestrator_report", {
            taskId: task.id,
            status: "approved",
            summary: "Checked",
          });
          ctx.store.run("UPDATE jobs SET status='completed' WHERE session_id IN (?,?)",
            task.worker_session, run.reviewer_session);
          assert.equal(
            service.call(main.id, "orchestrator_complete", {}).status,
            "idle",
          );
        }
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex launches the same local orchestrator MCP server as ACP without global config writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-gpt-mcp-"));
  const record = join(dir, "spawns.jsonl");
  const keys = [
    "DAISY_CODEX_BIN",
    "DAISY_FIXTURE_ENV_FILE",
    "DAISY_FIXTURE_ENV_KEYS",
    "DAISY_FIXTURE_RECORD_THREAD",
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.DAISY_CODEX_BIN = resolve("tests/fixtures/agent.cjs");
  process.env.DAISY_FIXTURE_ENV_FILE = record;
  process.env.DAISY_FIXTURE_RECORD_THREAD = join(dir, "threads.jsonl");
  process.env.DAISY_FIXTURE_ENV_KEYS =
    "DAISY_URL,DAISY_SESSION_ID,DAISY_AI_CREDENTIAL_FILE,DAISY_INDEPENDENT_REVIEW";
  try {
    for (const role of ["main", "worker", "reviewer"] as const) {
      const job: any = {
        id: role,
        session: {
          id: role,
          agent: "codex",
          lang: "en",
          orchestration: { runId: "run", role },
        },
        profile: {
          authMode: "subscription",
          sandboxMode: role === "reviewer" ? "read-only" : "workspace-write",
          permissionMode: role === "reviewer" ? "auto" : "on-request",
        },
        workspace: { id: "w1", nodeId: "local", label: "project", path: dir, kind: "local" },
        aiCredential: {
          url: "http://127.0.0.1:29341",
          file: join(dir, "credential"),
        },
        attachments: [],
      };
      const rt: Runtime = {
        job,
        cwd: dir,
        prompt: "hello",
        files: [],
        signal: new AbortController().signal,
        emit: () => {},
        flush: async () => {},
        approve: async () => ({ optionId: "accept" }),
      };
      await runCodex(rt);
      const spawn = readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((x) => x.argv[0] === "app-server")
        .at(-1)!;
      assert.ok(
        spawn.argv.some((arg: string) =>
          arg.startsWith("mcp_servers.orchestrator.command="),
        ),
      );
      assert.ok(!spawn.argv.some((arg: string) => arg.startsWith("mcp_servers.qg.")));
      assert.ok(!spawn.argv.some((arg: string) => arg.startsWith("mcp_servers.team.")));
      assert.equal(spawn.DAISY_SESSION_ID, role);
      assert.equal(spawn.DAISY_AI_CREDENTIAL_FILE, job.aiCredential.file);
      assert.ok(spawn.argv.some((arg: string) => arg === `mcp_servers.orchestrator.env.DAISY_SESSION_ID=${JSON.stringify(role)}`));
      const thread = readFileSync(join(dir, "threads.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((x) => x.via === "thread/start")
        .at(-1)!;
      assert.equal(
        thread.sandbox,
        role === "reviewer" ? "read-only" : "workspace-write",
      );
      assert.equal(thread.approvalPolicy, "on-request");
      assert.equal(
        thread.approvalsReviewer,
        role === "reviewer" ? "auto_review" : "user",
      );
      assert.match(
        preparePrompt({ ...job, text: "hello" }, dir).prompt,
        /orchestrator_/,
      );
    }
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local MCP wiring: orchestrator only, sidecars and turns without a credential receive none, and never QG or team", () => {
  const job: any = {
    session: {
      id: "review",
      agent: "codex",
      orchestration: { role: "reviewer" },
    },
    profile: {},
    workspace: { id: "w1", nodeId: "local", label: "project", path: "/home/me/project", kind: "local" },
    aiCredential: { url: "http://127.0.0.1:29341", file: "credential" },
  };
  const servers = acpMcpServers(job);
  assert.deepEqual(servers.map((server) => server.name), ["orchestrator"]);
  const env = Object.fromEntries(servers[0]!.env.map((entry) => [entry.name, entry.value]));
  assert.equal(env.DAISY_URL, "http://127.0.0.1:29341");
  assert.equal(env.DAISY_AI_CREDENTIAL_FILE, "credential");
  assert.equal(env.DAISY_SESSION_ID, "review");
  // No credential (no running turn to act for): no MCP server at all.
  assert.deepEqual(acpMcpServers({ ...job, aiCredential: undefined }), []);
  assert.deepEqual(acpMcpServers({ ...job, aiCredential: { url: null, file: "credential" } }), []);
  // Side questions are separate from orchestration and get no tool surface.
  assert.ok(
    !acpMcpServers({
      ...job,
      session: { ...job.session, sidecar: { parent: "main" } },
    }).some((server) => server.name === "orchestrator"),
  );
  // Whatever the role, the only server is the local orchestrator.
  for (const role of ["main", "worker", "reviewer"])
    assert.deepEqual(
      acpMcpServers({ ...job, session: { ...job.session, orchestration: { role } } }).map((server) => server.name),
      ["orchestrator"],
      role,
    );
});
