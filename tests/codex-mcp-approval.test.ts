import { test } from "node:test";
import assert from "node:assert/strict";
import { codexMcpApproval } from "../packages/daisy/src/harness/codex-mcp-approval.ts";
import { turnT } from "../packages/daisy/src/harness/model-switch.ts";
import type { Runtime } from "../packages/daisy/src/harness/shared.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCodex } from "../packages/daisy/src/harness/codex.ts";

const request = (
  tool = "orchestrator_report_read",
  server = "orchestrator",
) => ({
  mode: "form",
  serverName: server,
  requestedSchema: { type: "object", properties: {} },
  _meta: {
    codex_approval_kind: "mcp_tool_call",
    tool_name: tool,
    tool_description: "Read a saved report",
    tool_params: { reportId: "report-fixture" },
    persist: ["session", "always"],
  },
});

function runtime(
  overrides: any = {},
  decisions: any[] = [{ optionId: "accept" }],
) {
  const calls: any[][] = [];
  const rt = {
    job: {
      session: {
        agent: "codex",
        settings: { permissionPolicy: "auto" },
        orchestration: { role: "main" },
      },
      workspace: { id: "w1", nodeId: "local", label: "work", path: "/tmp", kind: "local" },
      ...overrides,
    },
    signal: new AbortController().signal,
    approve: async (...args: any[]) => {
      calls.push(args);
      assert.ok(decisions.length, "unexpected repeated approval");
      return decisions.shift();
    },
  } as unknown as Runtime;
  return { rt, calls };
}

test("Codex review clarification uses the reviewer's own automatic or strict setting", async () => {
  const x = request("orchestrator_review_clarify");
  Object.assign(x._meta, {
    tool_params: { taskId: "task-1", assignmentId: "current", question: "Which source file?" },
  });
  for (const reviewVerification of ["auto", "strict"]) {
    const { rt, calls } = runtime({
      session: {
        agent: "codex",
        settings: { reviewVerification },
        orchestration: {
          runId: "run-1",
          role: "reviewer",
          scheduling: "automatic",
          independentReview: true,
          adaptiveReview: true,
          standardReview: true,
          taskId: "task-1",
          assignmentId: "review-1",
        },
      },
    });
    assert.deepEqual(await codexMcpApproval(rt, x, turnT("en")), {
      action: "accept", content: {},
    });
    assert.equal(calls.length, reviewVerification === "auto" ? 0 : 1);
  }
});

test("Codex MCP tool approval reuses the orchestration role and verification policy", async () => {
  const cases = [
    { role: "main", policy: "auto", auto: true },
    { role: "main", policy: "bypass", auto: true },
    { role: "main", policy: "ask", auto: false },
    { role: undefined, policy: "auto", auto: true },
    { role: "worker", policy: "ask", auto: true },
    { role: "worker", tool: "orchestrator_task_create", auto: false },
    {
      role: "reviewer",
      tool: "orchestrator_report_read",
      strict: true,
      auto: true,
    },
    { role: "reviewer", tool: "orchestrator_file_check", auto: true },
    {
      role: "reviewer",
      tool: "orchestrator_file_check",
      strict: true,
      auto: false,
    },
    // No QG/team/other remote MCP tool is auto-approved; only the local
    // orchestrator tools can be.
    { role: "main", tool: "qg_read", server: "qg", auto: false },
    { role: "main", tool: "qg_sh", server: "qg", auto: false },
    { role: "reviewer", tool: "qg_read", server: "qg", auto: false },
    { role: "main", server: "unknown", auto: false },
    { role: "main", tool: "unknown", auto: false },
  ];
  for (const c of cases) {
    const { rt, calls } = runtime({
      session: {
        agent: "codex",
        settings: {
          permissionPolicy: c.policy ?? "auto",
          reviewVerification: c.strict ? "strict" : undefined,
        },
        orchestration: c.role ? { role: c.role } : undefined,
      },
    });
    assert.deepEqual(
      await codexMcpApproval(rt, request(c.tool, c.server), turnT("en")),
      { action: "accept", content: {} },
    );
    assert.equal(calls.length, c.auto ? 0 : 1, JSON.stringify(c));
  }
});

test("Codex MCP manual authorization shows the tool and arguments without an input question", async () => {
  for (const lang of ["en", "zh-CN"]) {
    for (const action of ["accept", "decline", "cancel"]) {
      const { rt, calls } = runtime(
        { session: { agent: "codex", settings: { permissionPolicy: "ask" }, orchestration: { role: "main" } } },
        [{ optionId: action }],
      );
      assert.deepEqual(await codexMcpApproval(rt, request(), turnT(lang)), {
        action,
        content: action === "accept" ? {} : null,
      });
      const [title, input, options, meta] = calls[0]!;
      assert.match(title, /orchestrator_report_read/);
      assert.deepEqual(input, {
        server: "orchestrator",
        tool: "orchestrator_report_read",
        arguments: { reportId: "report-fixture" },
      });
      assert.equal(meta.category, "permission");
      assert.match(meta.reason, /orchestrator/);
      assert.match(meta.reason, /Read a saved report/);
      assert.deepEqual(
        options.map((o: any) => o.id),
        ["accept", "decline", "cancel"],
      );
      assert.ok(
        options.every(
          (o: any) => o.label && !o.label.startsWith("server-harness."),
        ),
      );
    }
  }
});

test("Codex MCP cannot auto-grant sidecars or use message text as a tool identity", async () => {
  const { rt, calls } = runtime({
    session: {
      agent: "codex",
      sidecar: { parent: "parent" },
      settings: { permissionPolicy: "auto" },
    },
  });
  await codexMcpApproval(rt, request(), turnT("en"));
  assert.equal(calls.length, 1);
  const other = runtime();
  const x: any = request();
  delete x._meta.tool_name;
  x.message = "Allow orchestrator_report_read?";
  await codexMcpApproval(other.rt, x, turnT("en"));
  assert.equal(other.calls.length, 1);
});

test("Codex MCP genuine forms retain JSON validation, including forms carrying the tool marker", async () => {
  for (const marked of [false, true]) {
    const x: any = request();
    if (!marked) delete x._meta;
    x.requestedSchema = {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string", default: null } },
    };
    const { rt, calls } = runtime({}, [
      { optionId: "accept", answers: { json: "[1]" } },
      { optionId: "accept", answers: { json: "{}" } },
      { optionId: "accept", answers: { json: '{"name":"fixture"}' } },
    ]);
    assert.deepEqual(await codexMcpApproval(rt, x, turnT("en")), {
      action: "accept",
      content: { name: "fixture" },
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[0]![3].category, "question");
    assert.equal(calls[0]![1].questions[0].id, "json");
    assert.ok(calls[1]![1].validation);
    assert.match(calls[2]![1].validation, /required/);
  }
});

test("Codex MCP unmarked empty forms ask for confirmation without a JSON input", async () => {
  const x: any = request();
  delete x._meta;
  const { rt, calls } = runtime();
  assert.deepEqual(await codexMcpApproval(rt, x, turnT("en")), {
    action: "accept",
    content: {},
  });
  assert.deepEqual(calls[0]![1].questions, []);
  assert.equal(calls[0]![3].category, "question");
});

test("Codex MCP rejects an invalid decision rather than forwarding it", async () => {
  const { rt } = runtime(
    { session: { agent: "codex", settings: { permissionPolicy: "ask" }, orchestration: { role: "main" } } },
    [{ optionId: "always" }],
  );
  await assert.rejects(
    codexMcpApproval(rt, request(), turnT("en")),
    /Invalid native approval option/,
  );
});

test("Codex app-server round trip routes tool elicitation through the approval policy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-codex-mcp-approval-"));
  const previous = process.env.DAISY_CODEX_BIN;
  process.env.DAISY_CODEX_BIN = resolve("tests/fixtures/agent.cjs");
  try {
    for (const policy of ["auto", "ask"]) {
      const { rt, calls } = runtime();
      rt.job = {
        id: "mcp-fixture",
        session: {
          id: "mcp-fixture",
          agent: "codex",
          lang: "en",
          settings: { permissionPolicy: policy },
          orchestration: { runId: "run-fixture", role: "main" },
        },
        profile: {
          authMode: "subscription",
          sandboxMode: "workspace-write",
          permissionMode: "on-request",
        },
        workspace: { path: dir },
        attachments: [],
      } as any;
      rt.cwd = dir;
      rt.prompt = "MCP_TOOL_APPROVAL_TEST";
      rt.files = [];
      const items: any[] = [];
      rt.emit = (_type, item) => {
        items.push(item);
      };
      rt.flush = async () => {};
      await runCodex(rt);
      assert.equal(calls.length, policy === "auto" ? 0 : 1);
      if (calls.length) assert.equal(calls[0]![3].category, "permission");
      assert.ok(
        items.some((item) =>
          item.text?.includes('"action":"accept","content":{}'),
        ),
      );
    }
  } finally {
    if (previous === undefined) delete process.env.DAISY_CODEX_BIN;
    else process.env.DAISY_CODEX_BIN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
