import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { API_ROUTES, api, type RunnerJob } from "../packages/contracts/src/index.ts";
import {
  accessGuard,
  type Principal,
} from "../packages/daisy/src/access/guard.ts";
import {
  DaisyToolHost,
  toolsFor,
} from "../packages/daisy/src/tools/daisy-tools.ts";
import {
  agentEnv,
  preparePrompt,
  type Runtime,
} from "../packages/daisy/src/harness/shared.ts";
import { acpMcpServers } from "../packages/daisy/src/harness/mcp-servers.ts";
import { serveOrchestratorMcp } from "../packages/daisy/src/harness/orchestrator-mcp.ts";
import { liveKey } from "../packages/daisy/src/turns/live.ts";
import { runCodex } from "../packages/daisy/src/harness/codex.ts";
import { runAcp } from "../packages/daisy/src/harness/acp.ts";
import {
  reviewAcpTool,
  reviewMcpTool,
} from "../packages/daisy/src/tools/review-guard.ts";
import {
  helperAvailable,
  resetHelperCache,
} from "../packages/daisy/src/platform/windows/helper.ts";

const review = (independent = true) =>
  ({
    id: "job",
    text: "fixed instructions",
    attachments: [],
    session: {
      id: "review",
      agent: "codex",
      lang: "en",
      orchestration: {
        role: "reviewer",
        scheduling: "automatic",
        runId: "run",
        taskId: "task",
        assignmentId: "assignment",
        independentReview: independent,
      },
    },
    workspace: { id: "w1", nodeId: "local", label: "project", path: "/home/me/project", kind: "local" },
    profile: {
      permissionMode: "auto",
      authMode: "subscription",
      sandboxMode: "read-only",
    },
    aiCredential: {
      url: "http://127.0.0.1:29341",
      file: "not-a-real-credential",
    },
    daisyTools: { version: 2 },
  }) as unknown as RunnerJob;

test("review only advertises the local orchestrator MCP, even on legacy tool hosts", async () => {
  const job = review();
  const legacy = review(false);
  assert.deepEqual(toolsFor(job), []);
  assert.ok(toolsFor(legacy).some((t) => t.name === "bash"));
  const servers = acpMcpServers(job);
  assert.deepEqual(servers.map((s) => s.name), ["orchestrator"]);
  assert.ok(servers[0]!.env.some((x) => x.name === "DAISY_AI_CREDENTIAL_FILE"));
  assert.ok(servers[0]!.env.some((x) => x.name === "DAISY_INDEPENDENT_REVIEW" && x.value === "1"));
  // No team gateway, QG or other remote MCP is wired into any turn.
  assert.deepEqual(acpMcpServers(legacy).map((s) => s.name), ["orchestrator"]);
  assert.equal(agentEnv(job).DAISY_TEAM_MCP_URL, undefined);
  assert.equal(agentEnv(legacy).DAISY_TEAM_MCP_URL, undefined);
  assert.equal(agentEnv(job).DAISY_QG_TOKEN, undefined);
  assert.equal(agentEnv(job).DAISY_QG_URL, undefined);
  assert.equal(preparePrompt(job, ".").prompt, "fixed instructions");
  assert.notEqual(preparePrompt(legacy, ".").prompt, "fixed instructions");
  delete job.daisyTools;
  delete legacy.daisyTools;
  assert.notEqual(liveKey(job, "."), liveKey(legacy, "."));
  const seen: string[] = [];
  const host = new DaisyToolHost(
    async (url) => {
      seen.push(url);
      return {};
    },
    {
      start: () => seen.push("start"),
      kill: () => seen.push("kill"),
      output: () => seen.push("output"),
      refusal: () => {
        seen.push("refusal");
        return "stop";
      },
    } as any,
    ".",
  );
  const rt = { job, cwd: "." } as Runtime;
  for (const name of [
    "daisy_bash",
    "daisy_monitor",
    "cron",
    "wakeup",
    "cancel",
    "say",
    "output",
    "schedules",
  ]) {
    assert.equal((await host.call(rt, name, {})).ok, false, name);
  }
  assert.deepEqual(seen, []);
});

test("independent review working credentials can call their own orchestration RPC only", () => {
  const job = review();
  const guard = accessGuard({ store: { session: () => job.session } } as any);
  const p: Principal = {
    kind: "ai",
    channel: "ai",
    label: "fixture",
    face: "local",
    sessionId: job.session.id,
    scopes: ["daisy:tools", "daisy:session:read"],
  };
  const params = { id: job.session.id };
  assert.equal(
    guard.authorize(p, api.orchestration.orchestrationRpc, params, {}),
    null,
  );
  // Any other route with aiSelf is refused for an independent reviewer: the
  // working credential may call its own orchestration RPC only.
  const ownReads = API_ROUTES.filter((r) => r.aiSelf && r.id !== "session.orchestrationRpc");
  assert.ok(ownReads.length > 0);
  for (const route of ownReads) {
    const d = guard.authorize(p, route, params, {});
    assert.equal(d?.status, 403, route.id);
    assert.equal(d?.code, "orchestration_role", route.id);
  }
  job.session.orchestration!.independentReview = false;
  for (const route of ownReads) assert.equal(guard.authorize(p, route, params, {}), null, route.id);
});

test("independent MCP has its six tools before a credential exists, legacy sessions stay separate", async () => {
  const job = review();
  const name = "DAISY_INDEPENDENT_REVIEW";
  const envOf = (j: RunnerJob) =>
    Object.fromEntries(
      acpMcpServers(j)
        .find((s) => s.name === "orchestrator")!
        .env.map((x) => [x.name, x.value]),
    );
  assert.equal(envOf(review(false))[name], undefined);
  const env = envOf(job);
  assert.equal(env[name], "1");
  delete env.DAISY_AI_CREDENTIAL_FILE;
  const input = new PassThrough(),
    output = new PassThrough();
  let response = "";
  output.on("data", (chunk) => {
    response += chunk;
  });
  const done = serveOrchestratorMcp(env, input, output, async () => {
    throw Error("no network");
  });
  input.end(JSON.stringify({ id: 1, method: "tools/list" }) + "\n");
  await done;
  const list = JSON.parse(response).result.tools;
  assert.deepEqual(list.map((t: any) => t.name).sort(), [
    "orchestrator_report",
    "orchestrator_report_read",
    "orchestrator_review_plan",
    "orchestrator_review_read",
    "orchestrator_review_submit",
    "orchestrator_status",
  ]);
  assert.ok(
    list
      .find((t: any) => t.name === "orchestrator_report")
      .inputSchema.required.includes("assignmentId"),
  );
  const schema = (name: string) =>
    list.find((t: any) => t.name === "orchestrator_" + name).inputSchema;
  assert.equal(schema("review_read").properties.action, undefined);
  assert.equal(schema("review_read").properties.query, undefined);
  assert.ok(
    schema("report").properties.results.items.required.includes("evidenceIds"),
  );
  for (const tool of list.filter((t: any) =>
    t.inputSchema.required.includes("assignmentId"),
  )) {
    assert.deepEqual(tool.inputSchema.properties.assignmentId.enum, [
      "current",
    ]);
  }
});

test("adaptive review tools record audit context without requiring copied identifiers", async () => {
  const job = review();
  job.session.orchestration!.adaptiveReview = true;
  const config = acpMcpServers(job).find((s) => s.name === "orchestrator")!;
  const env = Object.fromEntries(config.env.map((v) => [v.name, v.value]));
  const input = new PassThrough(),
    output = new PassThrough();
  let response = "";
  output.on("data", (chunk) => {
    response += chunk;
  });
  const done = serveOrchestratorMcp(env, input, output, async () => {
    throw Error("no network");
  });
  input.end(JSON.stringify({ id: 1, method: "tools/list" }) + "\n");
  await done;
  const tools = JSON.parse(response).result.tools;
  const schema = (name: string) =>
    tools.find((t: any) => t.name === "orchestrator_" + name).inputSchema;
  assert.deepEqual(schema("review_read").required, ["taskId", "path"]);
  assert.ok(schema("review_read").properties.action.enum.includes("list"));
  assert.ok(!schema("report").required.includes("assignmentId"));
  assert.ok(
    !schema("report").properties.results.items.required.includes("evidenceIds"),
  );
  assert.equal(tools.length, 7);
  assert.ok(schema("review_clarify").required.includes("question"));
  assert.ok(schema("review_read").properties.resolves);
});

test("only known orchestrator review requests may reach an approval card", () => {
  const job = review();
  job.session.settings = { reviewVerification: "strict" };
  for (const tool of [
    "review_plan",
    "review_read",
    "review_submit",
    "report",
    "report_read",
    "status",
  ]) {
    assert.ok(reviewMcpTool(job, "orchestrator", "orchestrator_" + tool));
    assert.ok(reviewAcpTool(job, "mcp__orchestrator__orchestrator_" + tool));
  }
  for (const tool of [
    "Shell",
    "mcp__qg__qg_read",
    "mcp__team__call",
    "mcp__orchestrator__orchestrator_task_create",
    "mcp__orchestrator__orchestrator_message_send",
    "other mcp__orchestrator__orchestrator_report",
  ])
    assert.equal(reviewAcpTool(job, tool), false);
  for (const server of ["team", "qg", "other"])
    for (const tool of ["orchestrator_review_submit", "orchestrator_report"])
      assert.equal(reviewMcpTool(job, server, tool), false, `${server}:${tool}`);
  // A worker replying to a review may use review_reply only.
  job.session.orchestration = { ...job.session.orchestration!, role: "worker", reviewReply: true } as any;
  assert.equal(reviewMcpTool(job, "orchestrator", "orchestrator_review_reply"), true);
  assert.equal(reviewMcpTool(job, "orchestrator", "orchestrator_report"), false);
});

test("Codex and ACP review turns refuse native command escalation and stale dynamic tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-review-guard-"));
  const fixture = resolve("tests/fixtures/agent.cjs");
  const env = {
    DAISY_CODEX_BIN: fixture,
    DAISY_OPENCODE_BIN: fixture,
    DAISY_FIXTURE_RECORD_THREAD: join(dir, "threads"),
    DAISY_FIXTURE_ENV_FILE: join(dir, "spawns"),
    DAISY_FIXTURE_ENV_KEYS: "DAISY_INDEPENDENT_REVIEW",
  };
  const prev = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    // Exercise only the Node fixture transport without invoking any system compiler.
    if (process.platform === "win32") {
      resetHelperCache();
      assert.equal(
        helperAvailable({ SystemRoot: dir, DAISY_WIN_HELPER_DIR: dir }),
        false,
      );
    }
    const calls: string[] = [];
    const rt: Runtime = {
      job: review(),
      prompt: "test",
      cwd: dir,
      files: [],
      signal: new AbortController().signal,
      flush: async () => {},
      emit: () => {},
      approve: async (title) => {
        calls.push(title);
        return { optionId: "decline" };
      },
      tools: {
        call: async () => {
          calls.push("call");
          return { ok: true, text: "" };
        },
      } as any,
    };
    await runCodex(rt);
    rt.job.session.nativeId = "codex-native";
    rt.prompt = 'DAISY_TOOL {"tool":"daisy_call_agent","arguments":{}}';
    await runCodex(rt);
    rt.prompt = "MCP_TOOL_APPROVAL_TEST";
    await runCodex(rt);
    rt.job = review();
    rt.job.session.agent = "opencode";
    // This fake ACP transport doesn't implement session/set_mode.
    delete rt.job.profile.permissionMode;
    rt.prompt = "test";
    await runAcp(rt);
    assert.deepEqual(calls, []);
    const rows = (file: string) =>
      readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
    const threads = rows(env.DAISY_FIXTURE_RECORD_THREAD);
    assert.ok(threads.some((t) => t.via === "thread/start"));
    assert.ok(threads.some((t) => t.via === "thread/resume"));
    for (const cfg of threads) {
      if (cfg.via === "turn/start") {
        assert.notEqual(cfg.approvalsReviewer, "auto_review");
        continue;
      }
      assert.equal(cfg.sandbox, "read-only");
      assert.equal(cfg.approvalsReviewer, "user");
      assert.equal(cfg.approvalPolicy, "on-request");
      assert.deepEqual(cfg.dynamicTools, []);
    }
    const argv = rows(env.DAISY_FIXTURE_ENV_FILE).find(
      (r) => r.argv[0] === "app-server",
    ).argv as string[];
    assert.ok(argv.includes("features.shell_tool=false"));
    assert.ok(argv.includes("features.multi_agent=false"));
    assert.ok(argv.includes("mcp_servers={}"));
    assert.ok(
      argv.findIndex((k) => k.startsWith("mcp_servers.orchestrator.command=")) >
        argv.indexOf("mcp_servers={}"),
    );
    assert.ok(
      argv.some((k) =>
        k.startsWith("mcp_servers.orchestrator.env.DAISY_INDEPENDENT_REVIEW="),
      ),
    );
    assert.ok(!argv.some((k) => k.startsWith("mcp_servers.team.")));
    assert.ok(!argv.some((k) => k.startsWith("mcp_servers.qg.")));
  } finally {
    resetHelperCache();
    for (const [key, value] of prev)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  }
});
