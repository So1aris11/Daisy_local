import { PassThrough } from "node:stream";
import {
  callOrchestration,
  serveOrchestratorMcp,
} from "../packages/daisy/src/harness/orchestrator-mcp.ts";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import assert from "node:assert/strict";
import {
  askFork,
  openCodeEnv,
} from "../packages/daisy/src/harness/review-opencode.ts";
import {
  askAcp,
  codexQuestion,
  answerFromWorker,
} from "../packages/daisy/src/harness/review-question.ts";

const input: any = {
  assignmentId: "assignment-A",
  taskId: "task-A",
  jobId: "job-A",
  prompt: "Which file?",
  worker: {
    id: "worker-A",
    agent: "opencode",
    nativeId: "ses_parent",
    orchestration: { role: "worker", runId: "run-1" },
  },
  profile: { id: "profile", model: "test" },
};
const delivery = [
  { id: "msg_done", type: "idle", outcome: "succeeded" },
  {
    id: "msg_answer",
    type: "assistant",
    content: [{ type: "text", text: "rows.csv" }],
  },
  { id: "msg_start", type: "user", text: "task-A assignment-A" },
];
test("OpenCode asks only the verified child before B and deletes just that child", async () => {
  const calls: any[] = [];
  const api = async (url: string, body?: any, method?: string) => {
    calls.push([url, body, method]);
    if (url === "/api/session/ses_parent/message")
      return [{ id: "msg_B", type: "user", text: "task-B" }, ...delivery];
    if (url.endsWith("/fork")) return { id: "ses_child" };
    if (url.endsWith("/message"))
      return delivery.map((m) => ({ ...m, id: m.id + "_fork" }));
    if (url.endsWith("/generate")) return { text: "rows.csv" };
  };
  assert.deepEqual(await askFork(input, api), {
    via: "fork",
    answer: "rows.csv",
  });
  assert.deepEqual(
    calls.map((c) => c[0]),
    [
      "/api/session/ses_parent/message",
      "/api/session/ses_parent/fork",
      "/api/session/ses_child/message",
      "/api/session/ses_child/generate",
      "/api/session/ses_child",
    ],
  );
  assert.deepEqual(calls[1][1], { before: "msg_B" });
  assert.equal(calls[4][2], "DELETE");
  const env = openCodeEnv({
    NODE_ENV: "test",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      provider: { example: {} },
      permission: { "*": "allow" },
    }),
  });
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission, {
    "*": "deny",
  });
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
});
test("OpenCode never prompts or deletes a parent, incomplete delivery or crossed boundary", async () => {
  for (const [history, child, branch] of [
    [delivery.slice(1), "ses_f", delivery],
    [delivery, "ses_parent", delivery],
    [
      delivery,
      "ses_f",
      [{ id: "msg_B", type: "user", text: "task-B" }, ...delivery],
    ],
    [
      delivery,
      "ses_f",
      [{ ...delivery[0], outcome: "error" }, ...delivery.slice(1)],
    ],
    [[...delivery, ...delivery], "ses_f", delivery],
  ]) {
    const calls: string[] = [];
    const api = async (url: string, _body?: any, method?: string) => {
      calls.push((method || "GET") + " " + url);
      return url.endsWith("/fork")
        ? { id: child }
        : url.includes("ses_parent")
          ? history
          : branch;
    };
    assert.equal(await askFork(input, api), null);
    assert.ok(
      !calls.some(
        (c) => c.includes("generate") || c === "DELETE /api/session/ses_parent",
      ),
    );
  }
});
test("OpenCode cleans up after a generation failure without issuing a second question", async () => {
  const calls: string[] = [];
  await assert.rejects(
    askFork(input, async (url, _body, method) => {
      calls.push((method || "GET") + " " + url);
      if (url.endsWith("/fork")) return { id: "ses_f" };
      if (url.endsWith("/generate")) throw Error("fixture");
      return delivery;
    }),
  );
  assert.equal(calls.at(-1), "DELETE /api/session/ses_f");
});
test("ACP opens an independent empty session, denies tools and checks read-only before prompting", async () => {
  for (const agent of ["deepseek", "kimi", "opencode"]) {
    const calls: any[] = [];
    const p: any = {
      respond: (...x: any[]) => calls.push(["response", ...x]),
      stop() {
        calls.push(["stop"]);
      },
      whenStopped() {},
      async request(method: string, args: any, timeout?: number) {
        calls.push([method, args, timeout]);
        if (method === "session/new")
          return {
            sessionId: "child",
            configOptions: [{ id: "model", category: "model" }],
            modes: { availableModes: [{ id: "plan" }] },
          };
        if (method === "session/prompt") {
          p.onMessage({
            id: "tool",
            method: "session/request_permission",
            params: { sessionId: "child" },
          });
          for (const [sessionId, text] of [
            ["parent", "WRONG"],
            ["child", "rows.csv"],
          ])
            p.onMessage({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text },
                },
              },
            });
          return { stopReason: "end_turn" };
        }
      },
    };
    const job: any = {
      session: { ...input.worker, nativeId: null, agent },
      profile: input.profile,
      text: "Question",
    };
    const reply = await askAcp(
      job,
      "scratch",
      new AbortController().signal,
      () => p,
      async (sid) => {
        calls.push(["preset", sid]);
        return "read-only";
      },
    );
    assert.equal(reply?.answer, "rows.csv");
    assert.equal(calls.find((c) => c[0] === "session/prompt")[2], 0);
    assert.equal(calls.find((c) => c[0] === "session/new")[2], undefined);
    assert.deepEqual(calls.find((c) => c[0] === "session/new")[1], {
      cwd: "scratch",
      mcpServers: [],
    });
    assert.ok(
      calls.findIndex((c) => c[0] === "session/prompt") >
        calls.findIndex(
          (c) =>
            c[0] === (agent === "deepseek" ? "preset" : "session/set_mode"),
        ),
    );
    assert.deepEqual(calls.find((c) => c[0] === "response")[2], {
      outcome: { outcome: "cancelled" },
    });
    assert.equal(calls.at(-1)[0], "stop");
    assert.ok(!JSON.stringify(calls).includes("ses_parent"));
  }
});
test("side adapters never expand permissions, resume a worker, or pass Codex questions in argv", async () => {
  const args = codexQuestion("gpt-test");
  for (const expected of [
    "--ephemeral",
    "read-only",
    "--ignore-user-config",
    "features.shell_tool=false",
    "mcp_servers={}",
    "gpt-test",
  ])
    assert.ok(args.includes(expected));
  assert.equal(args.at(-1), "-");
  assert.equal(
    await answerFromWorker(
      { ...input, worker: { ...input.worker, agent: "antigravity" } },
      new AbortController().signal,
    ),
    null,
  );
  const calls: any[] = [];
  const p: any = {
    request: async (m: string) => {
      calls.push(m);
      return { sessionId: "child" };
    },
    stop() {
      calls.push("stop");
    },
    whenStopped() {},
  };
  assert.equal(
    await askAcp(
      { session: { agent: "deepseek" }, profile: {} } as any,
      "scratch",
      new AbortController().signal,
      () => p,
      async () => "auto",
    ),
    null,
  );
  assert.ok(!calls.includes("session/prompt"));
  assert.equal(calls.at(-1), "stop");
});

// Public local text as a placeholder. The HTTP adapter is always fake.
const mcpEnv = {
  DAISY_URL: "http://127.0.0.1:1",
  DAISY_AI_CREDENTIAL_FILE: "NOTICE",
  DAISY_SESSION_ID: "reviewer",
  DAISY_INDEPENDENT_REVIEW: "1",
};
test("review MCP applies ordinary request deadlines only to non-question tools", async (t) => {
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  const fake = async () => Response.json({ ok: true });
  for (const tool of [
    "orchestrator_review_clarify",
    "orchestrator_review_read",
    "orchestrator_status",
  ])
    await callOrchestration(tool, {}, mcpEnv, fake);
  assert.deepEqual(deadlines, [1230000, 30000]);
});
test("review MCP accepts cancellation and pings during a slow question", async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let text = "",
    begin!: () => void,
    finish!: () => void,
    aborted = false;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  output.on("data", (chunk) => {
    text += chunk;
  });
  const serve = serveOrchestratorMcp(mcpEnv, input, output, async (_, init) => {
    begin();
    await new Promise<void>((resolve) => {
      finish = resolve;
      init?.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolve();
        },
        { once: true },
      );
    });
    return Response.json({ answered: true, answer: "stale" });
  });
  const write = (obj: any) =>
    input.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  write({
    id: 17,
    method: "tools/call",
    params: {
      name: "orchestrator_review_clarify",
      arguments: { question: "What was verified?" },
    },
  });
  await started;
  write({ id: 18, method: "ping" });
  write({ method: "notifications/cancelled", params: { requestId: 17 } });
  await new Promise((resolve) => setImmediate(resolve));
  const whileWaiting = text;
  const cancelled = aborted;
  finish();
  input.end();
  await serve;
  assert.equal(cancelled, true);
  assert.match(whileWaiting, /"id":18/);
  assert.doesNotMatch(text, /stale/);
});
import http from "node:http";

test("review transport keeps a slow local generation open without the default fetch deadline", async (t) => {
  const requests: any[] = [];
  t.mock.method(http, "request", (url: URL, opts: any, callback: any) => {
    requests.push({ url, opts });
    const req = Object.assign(new EventEmitter(), {
      end(text: string) {
        requests.at(-1).body = text;
      },
    });
    const stream = Object.assign(
      Readable.from([Buffer.from('{"answer":"ok"}')]),
      { statusCode: 200 },
    );
    setImmediate(() => callback(stream));
    return req;
  });
  // No external or loopback I/O is allowed by this test.
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected fetch");
  });
  const answer = await callOrchestration(
    "orchestrator_review_clarify",
    {},
    mcpEnv,
  );
  assert.equal(answer.answer, "ok");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].opts.timeout, 0);
  assert.equal(requests[0].url.hostname, "127.0.0.1");
  await assert.rejects(
    callOrchestration(
      "orchestrator_review_clarify",
      {},
      { ...mcpEnv, DAISY_URL: "https://outside.invalid" },
    ),
    /invalid_endpoint/,
  );
  assert.equal(requests.length, 1);
});
test("OpenCode generation has no fixed deadline and propagates cancellation", async (t) => {
  const { openCodeRequest } =
    await import("../packages/daisy/src/harness/review-opencode.ts");
  const controller = new AbortController(),
    exited = new AbortController();
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return new AbortController().signal;
  });
  let signal: AbortSignal | undefined;
  t.mock.method(http, "request", (_url: URL, options: any, callback: any) => {
    signal = options.signal;
    const req = Object.assign(new EventEmitter(), { end() {} });
    const stream = Object.assign(
      Readable.from([Buffer.from('{"data":{"text":"ok"}}')]),
      { statusCode: 200 },
    );
    setImmediate(() => callback(stream));
    return req;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: {} }));
  const call = (path: string, method?: string) =>
    openCodeRequest(
      1,
      {},
      controller.signal,
      exited.signal,
      path,
      { prompt: "x" },
      method,
    );
  const reply = await call("/api/session/ses_side/generate");
  assert.equal(reply.text, "ok");
  assert.deepEqual(limits, []);
  assert.equal(signal?.aborted, false);
  controller.abort();
  assert.equal(signal?.aborted, true);
  await call("/api/session/ses_side", "DELETE");
  assert.deepEqual(limits, [1500]);
});
test("review MCP emits progress while waiting and stops after the answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const input = new PassThrough(),
    output = new PassThrough(),
    messages: any[] = [];
  let begin!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  output.on("data", (chunk) => messages.push(JSON.parse(chunk.toString())));
  const serve = serveOrchestratorMcp(mcpEnv, input, output, async () => {
    begin();
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return Response.json({ answered: true, answer: "complete" });
  });
  input.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "orchestrator_review_clarify",
        arguments: { question: "Where is it?" },
        _meta: { progressToken: 0 },
      },
    }) + "\n",
  );
  await started;
  for (let i = 0; i < 5; i++) t.mock.timers.tick(15000);
  finish();
  input.end();
  await serve;
  t.mock.timers.tick(15000);
  assert.deepEqual(
    messages
      .slice(0, -1)
      .map((m) => [m.method, m.params.progressToken, m.params.progress]),
    [1, 2, 3, 4, 5].map((n) => ["notifications/progress", 0, n]),
  );
  assert.equal(messages.at(-1).id, 11);
  assert.equal(messages.at(-1).result.structuredContent.answer, "complete");
});
