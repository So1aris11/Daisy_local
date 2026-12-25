import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import Ajv from "ajv";
import {
  callOrchestration,
  orchestrationMcpError,
  serveOrchestratorMcp,
} from "../packages/daisy/src/harness/orchestrator-mcp.ts";

test("orchestration stdio MCP lists every role tool and returns valid structured roster content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestrator-stdio-"));
  const credential = join(dir, "credential");
  writeFileSync(credential, "fixture-credential");
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => {
    text += chunk;
  });
  try {
    const done = serveOrchestratorMcp(
      {
        DAISY_URL: "http://127.0.0.1:29341",
        DAISY_SESSION_ID: "main",
        DAISY_AI_CREDENTIAL_FILE: credential,
      },
      input,
      output,
      async () =>
        new Response(
          JSON.stringify([{ name: "gpt-builder", agent: "codex" }]),
          { status: 200 },
        ),
    );
    for (const message of [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      {
        id: 3,
        method: "tools/call",
        params: { name: "orchestrator_workers", arguments: {} },
      },
    ])
      input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    input.end();
    await done;
    const replies = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      replies.map((r) => r.id),
      [1, 2, 3],
    );
    assert.equal(replies[0].result.protocolVersion, "2025-03-26");
    const names = replies[1].result.tools.map((t: any) => t.name);
    assert.ok(!names.includes("orchestrator_review_submit"));
    for (const name of [
      "run_create",
      "worker_ensure",
      "task_create",
      "report",
      "review",
      "file_check",
      "status",
      "message_send",
      "complete",
    ])
      assert.ok(names.includes(`orchestrator_${name}`));
    const roster = replies[2].result;
    assert.equal(
      Array.isArray(roster.structuredContent),
      false,
      "MCP structuredContent must be an object",
    );
    assert.equal(JSON.parse(roster.content[0].text)[0].agent, "codex");
    assert.equal(roster.structuredContent.result[0].name, "gpt-builder");
  } finally {
    input.destroy();
    output.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("orchestration MCP keeps actionable diagnostics without exposing credentials", () => {
  assert.match(
    orchestrationMcpError(
      Object.assign(Error("missing file"), { code: "ENOENT" }),
    ),
    /credential_unavailable/,
  );
  const message = orchestrationMcpError(Error("Bearer secret-token"));
  assert.doesNotMatch(message, /secret-token/);
  assert.match(message, /orchestrator_status/);
});

test("independent review mismatch directs every call to the authenticated assignment", () => {
  const error = Object.assign(Error("bad assignment"), {
    code: "orchestration_assignment_mismatch",
  });
  for (const action of [
    "review_plan",
    "review_read",
    "review_submit",
    "report",
  ]) {
    const message = orchestrationMcpError(error, "orchestrator_" + action);
    assert.match(message, /assignmentId.*current/);
    assert.doesNotMatch(message, /orchestrator_status|inbox|收件箱/);
  }
});

test("automatic MCP schemas require assignment identity while manual schemas stay compatible", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestrator-schema-"));
  const credential = join(dir, "credential");
  writeFileSync(credential, "fixture-credential");
  try {
    for (const [scheduling, role] of [
      ["automatic", "worker"],
      ["automatic", "main"],
      ["automatic", "reviewer"],
      ["manual", "worker"],
    ]) {
      const input = new PassThrough();
      const output = new PassThrough();
      let text = "";
      output.on("data", (chunk) => {
        text += chunk;
      });
      const done = serveOrchestratorMcp(
        {
          DAISY_URL: "http://127.0.0.1:29341",
          DAISY_SESSION_ID: "worker",
          DAISY_AI_CREDENTIAL_FILE: credential,
        },
        input,
        output,
        async () => new Response(JSON.stringify({ scheduling, role })),
      );
      input.end(JSON.stringify({ id: 1, method: "tools/list" }) + "\n");
      await done;
      const list = JSON.parse(text).result.tools;
      const schema = (name: string) =>
        list.find((t: any) => t.name === name).inputSchema.properties;
      for (const tool of ["review_plan", "review_read", "review_submit"])
        assert.equal(
          list.some((t: any) => t.name === `orchestrator_${tool}`),
          role === "reviewer",
        );
      if (role === "reviewer") checkReviewSchemas(list);
      assert.equal(
        list.some((t: any) => t.name === "orchestrator_decide"),
        role === "main" && scheduling === "automatic",
      );
      if (role === "main") {
        assert.deepEqual(schema("orchestrator_decide").action.enum, [
          "accept",
          "partial",
          "rework",
          "revise",
        ]);
        assert.deepEqual(
          schema("orchestrator_task_create").acceptanceMode.enum,
          ["auto", "main"],
        );
      }
      assert.deepEqual(schema("orchestrator_task_create").workerPolicy.enum, [
        "prefer",
        "require",
      ]);
      assert.equal(schema("orchestrator_dispatch").reassignTo.type, "string");
      for (const name of ["orchestrator_report", "orchestrator_inbox_ack"])
        assert.equal(
          list
            .find((t: any) => t.name === name)
            .inputSchema.required.includes("assignmentId"),
          scheduling === "automatic" &&
            (name === "orchestrator_report" || role !== "main"),
        );
      input.destroy();
      output.destroy();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function checkReviewSchemas(tools: any[]) {
  const ajv = new Ajv();
  const schema = (name: string) => {
    const tool = tools.find((item) => item.name === `orchestrator_${name}`);
    assert.doesNotMatch(tool.description, /server-verification\./);
    return ajv.compile(tool.inputSchema);
  };
  const create = schema("task_create");
  const task = { title: "T", prompt: "P", acceptance: "A" };
  assert.ok(create(task));
  assert.ok(
    create({
      ...task,
      reviewInputs: [{ name: "csv", path: "src/day.csv" }],
      reviewRuntime: "sql",
    }),
  );
  assert.ok(
    !create({ ...task, reviewInputs: [{ name: "csv", path: "../a" }] }),
  );
  assert.ok(
    !create({
      ...task,
      reviewInputs: [{ name: "csv", sha256: "a".repeat(12) }],
    }),
  );
  assert.ok(
    create({
      ...task,
      reviewLevel: "L3",
      reviewCriteria: ["A"],
      reviewPaths: ["src/a.csv"],
    }),
  );
  for (const path of [
    "/etc",
    "C:/tmp",
    "../data",
    "src/../data",
    "./file",
    "src\\file",
    "a//f",
    "file:stream",
  ])
    assert.ok(!create({ ...task, reviewPaths: [path] }));
  assert.ok(!create({ ...task, reviewCriteria: Array(13).fill("A") }));
  const context = { taskId: "t", assignmentId: "a" };
  const plan = schema("review_plan");
  assert.ok(plan({ ...context, level: "L2", plan: "Check totals by date" }));
  assert.ok(!plan({ taskId: "t", plan: "Check totals by date" }));
  assert.ok(!plan({ ...context, level: "L0", plan: "Check totals by date" }));
  const read = schema("review_read");
  assert.ok(read({ ...context, criterion: 1, path: "src/a.csv", offset: 0 }));
  assert.ok(!read({ ...context, criterion: 0, path: "src/a.csv" }));
  assert.ok(!read({ ...context, criterion: 1, path: "../a.csv" }));
  const submit = schema("review_submit");
  assert.ok(
    create({
      ...task,
      phase: "explore",
      reviewBrief: "known at cutoff",
      optionalChecks: "extra plots",
    }),
  );
  assert.ok(!create({ ...task, phase: "skip" }));
  assert.ok(
    submit({
      ...context,
      snapshotId: "a".repeat(64),
      repairReason: "Correct a typo in the query",
      checks: [
        {
          criterion: 1,
          kind: "test",
          language: "sql",
          script: "SELECT size>0 FROM files",
          replacesCheckId: "evidence-1",
        },
      ],
    }),
  );
  const check = {
    criterion: 1,
    kind: "recompute",
    language: "sql",
    script: "SELECT COUNT(*) > 0 FROM files",
  };
  const checks = (items: unknown[]) => submit({ ...context, checks: items });
  assert.ok(
    checks([
      check,
      { ...check, kind: "counterexample", language: "python", timeoutSec: 600 },
    ]),
  );
  assert.ok(!checks([]));
  assert.ok(!checks(Array(13).fill(check)));
  for (const invalid of [
    { criterion: 0 },
    { language: "bash" },
    { timeoutSec: 601 },
    { timeoutSec: 0 },
    { script: "x".repeat(12289) },
    { cwd: "../work" },
  ])
    assert.ok(!checks([{ ...check, ...invalid }]));
  const instructions = tools.find(
    (tool) => tool.name === "orchestrator_review_submit",
  ).description;
  for (const text of ["/work", "/input", "csv_rows", "sha256", "SELECT"])
    assert.ok(instructions.includes(text));
  const report = schema("report");
  const basic = { ...context, summary: "test", status: "approved" };
  assert.ok(report(basic));
  const result = {
    criterion: 1,
    status: "pass",
    evidenceIds: ["record"],
    note: "ok",
  };
  assert.ok(
    report({ ...basic, snapshotId: "a".repeat(64), results: [result] }),
  );
  assert.ok(
    !report({ ...basic, results: [{ ...result, status: "approved" }] }),
  );
  assert.ok(
    report({
      ...basic,
      status: "blocked",
      results: [{ ...result, status: "unverified", evidenceIds: [] }],
    }),
  );
}

test("orchestration MCP returns the real control-plane error to the main agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestrator-mcp-"));
  const credential = join(dir, "credential");
  writeFileSync(credential, "secret-token");
  const env = {
    DAISY_URL: "http://127.0.0.1:29341",
    DAISY_SESSION_ID: "main-session",
    DAISY_AI_CREDENTIAL_FILE: credential,
  };
  try {
    await assert.rejects(
      callOrchestration(
        "orchestrator_report",
        {},
        env,
        async () =>
          new Response(
            JSON.stringify({
              code: "orchestration_assignment_required",
              error: "missing assignment",
            }),
            { status: 400 },
          ),
      ),
      (e: any) => e.code === "orchestration_assignment_required",
    );
    const recovery = orchestrationMcpError(
      Object.assign(Error("missing assignment"), {
        code: "orchestration_assignment_required",
      }),
    );
    assert.match(recovery, /resubmit|重交/);
    const invalidCheck = Object.assign(Error("checks[1].criterion 1..2"), {
      code: "orchestration_verification",
    });
    assert.equal(
      orchestrationMcpError(invalidCheck, "orchestrator_review_submit"),
      invalidCheck.message,
    );
    const state = Object.assign(Error("Invalid state"), {
      code: "orchestration_state",
    });
    assert.doesNotMatch(
      orchestrationMcpError(state, "orchestrator_task_create"),
      /resubmit|重交/,
    );
    assert.match(
      orchestrationMcpError(state, "orchestrator_report"),
      /resubmit|重交/,
    );
    assert.doesNotMatch(
      orchestrationMcpError(
        Object.assign(Error("Expired assignment"), {
          code: "orchestration_stale",
        }),
        "orchestrator_review_submit",
      ),
      /resubmit|重交/,
    );
    await assert.rejects(
      callOrchestration(
        "orchestrator_task_create",
        { agent: "DSH" },
        env,
        async () =>
          new Response(JSON.stringify({ error: "agent must be deepseek" }), {
            status: 400,
          }),
      ),
      /agent must be deepseek/,
    );
    const result = await callOrchestration(
      "orchestrator_status",
      {},
      env,
      async (url, init) => {
        assert.equal(
          String(url),
          "http://127.0.0.1:29341/api/sessions/main-session/orchestration/rpc",
        );
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer secret-token",
        );
        return new Response(JSON.stringify({ id: "run-1", tasks: [] }), {
          status: 200,
        });
      },
    );
    assert.equal(result.id, "run-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ordinary reviewer sees decisions and optional checks without a plan or evidence forms", async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => {
    text += chunk;
  });
  const done = serveOrchestratorMcp(
    { DAISY_INDEPENDENT_REVIEW: "1", DAISY_STANDARD_REVIEW: "1" },
    input,
    output,
  );
  input.end(JSON.stringify({ id: 1, method: "tools/list" }) + "\n");
  await done;
  const list = JSON.parse(text).result.tools;
  const schema = (name: string) =>
    list.find((tool: any) => tool.name === name)?.inputSchema;
  assert.equal(schema("orchestrator_review_plan"), undefined);
  assert.ok(schema("orchestrator_review_clarify"));
  assert.ok(schema("orchestrator_review_read"));
  assert.equal(
    schema("orchestrator_review_submit").properties.snapshotId,
    undefined,
  );
  const report = schema("orchestrator_report");
  assert.deepEqual(report.required, ["taskId", "status", "summary"]);
  assert.deepEqual(report.properties.status.enum, [
    "approved",
    "rejected",
    "blocked",
  ]);
  assert.equal(report.properties.results, undefined);
});
