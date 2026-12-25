import { postReview } from "./review-http.ts";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { ownerT } from "../platform/language.ts";
import { isReviewTool } from "../tools/review-guard.ts";

const reviewLevel = { type: "string", enum: ["L1", "L2", "L3"] } as const;
const criterion = { type: "integer", minimum: 1, maximum: 12 } as const;
// Nonempty slash-separated components. No control chars, colons or trailing dots/spaces.
const pathPart = String.raw`[^/:\\\x00-\x1f\x7f]{0,254}[^./: \\\x00-\x1f\x7f]`;
const reviewPath = {
  type: "string",
  minLength: 1,
  maxLength: 512,
  // Lexical schema hint only. The host resolves paths against a frozen manifest.
  pattern: `^(?:${pathPart}/){0,39}${pathPart}$`,
} as const;
const reviewContext = {
  taskId: { type: "string", minLength: 1 },
  assignmentId: { type: "string", minLength: 1 },
} as const;

const REVIEW_TOOLS = [
  ["orchestrator_review_clarify","server-verification.toolClarify",{...reviewContext,question:{type:"string",minLength:4,maxLength:1200}}],
  ["orchestrator_review_reply","server-verification.toolReply",{taskId:reviewContext.taskId,answer:{type:"string",minLength:1,maxLength:3500}}],
  [
    "orchestrator_review_plan",
    "server-verification.toolPlan",
    {
      ...reviewContext,
      plan: { type: "string", minLength: 10, maxLength: 4000 },
      level: reviewLevel,
    },
  ],
  [
    "orchestrator_review_read",
    "server-verification.toolRead",
    {
      ...reviewContext,
      path: { anyOf: [reviewPath, { const: "." }] },
      action: { type: "string", enum: ["read", "inspect", "list"] },
      resolves:reviewPath,
      query: { type: "string", maxLength: 120 },
      offset: { type: "integer", minimum: 0 },
      criterion,
    },
  ],
  [
    "orchestrator_review_submit",
    "server-verification.toolSubmit",
    {
      ...reviewContext,
      snapshotId: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
      repairReason: { type: "string", minLength: 10, maxLength: 500 },
      checks: {
        type: "array",
        minItems: 1,
        maxItems: 12,
        items: {
          type: "object",
          properties: {
            criterion,
            replacesCheckId: { type: "string", minLength: 1, maxLength: 100 },
            kind: {
              type: "string",
              enum: ["test", "counterexample", "recompute"],
            },
            language: { type: "string", enum: ["python", "sh", "sql"] },
            // The host also enforces the limit in UTF-8 bytes.
            script: { type: "string", minLength: 1, maxLength: 12 * 1024 },
            timeoutSec: { type: "integer", minimum: 1, maximum: 600 },
          },
          required: ["criterion", "kind", "language", "script"],
          additionalProperties: false,
        },
      },
    },
  ],
] as const;

const TOOLS = [
  [
    "orchestrator_run_create",
    "server-orchestration.lifecycle.toolCreate",
    {
      mainSessionId: { type: "string" },
      reviewerProfileId: { type: "string" },
      workerProfileId: { type: "string" },
      scheduling: { type: "string", enum: ["automatic", "manual"] },
    },
  ],
  [
    "orchestrator_worker_ensure",
    "server-orchestration.scheduler.toolWorker",
    {
      runId: { type: "string" },
      name: { type: "string" },
      agent: { type: "string" },
      profileId: { type: "string" },
      instructions: { type: "string" },
      responsibilities: { type: "string" },
      capabilities: { type: "array", items: { type: "string" } },
      worktreePath: { type: "string" },
      retired: { type: "boolean" },
    },
  ],
  [
    "orchestrator_file_check",
    "Read-only structured file verification inside the run workspace: exact text/base64, SHA256, byte size and trailing newline without Bash",
    {
      runId: { type: "string" },
      path: { type: "string" },
      expectedText: { type: "string" },
      expectedBase64: { type: "string" },
      expectedSha256: { type: "string" },
    },
  ],
  [
    "orchestrator_workers",
    "Inspect role, worktree, current task, recent files and availability before every delegation",
    {
      runId: { type: "string" },
    },
  ],
  [
    "orchestrator_message_send",
    "Send an asynchronous Daisy message to main or a named worker; do not use external headless processes for delegation",
    {
      runId: { type: "string" },
      to: { type: "string" },
      body: { type: "string" },
      kind: { type: "string", enum: ["context", "status", "request"] },
      taskId: { type: "string" },
    },
  ],
  [
    "orchestrator_task_create",
    "server-orchestration.scheduler.toolCreate",
    {
      runId: { type: "string" },
      title: { type: "string" },
      prompt: { type: "string" },
      acceptance: { type: "string" },
      acceptanceMode: { type: "string", enum: ["auto", "main"] },
      phase: { type: "string", enum: ["explore", "validate", "deliver"] },
      reviewBrief: { type: "string", minLength: 1, maxLength: 3000 },
      optionalChecks: { type: "string", minLength: 1, maxLength: 1200 },
      reviewLevel,
      reviewRequirement: {
        type: "string",
        enum: ["auto", "report", "read", "run"],
      },
      outputDependencies: {
        type: "object",
        additionalProperties: {
          type: "array",
          items: reviewPath,
          minItems: 1,
          maxItems: 100,
        },
      },
      referenceTasks: {
        type: "array",
        items: { type: "string" },
        maxItems: 50,
      },
      reviewCriteria: {
        type: "array",
        items: { type: "string", minLength: 1, maxLength: 2000 },
        minItems: 1,
        maxItems: 12,
      },
      reviewInputs: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        items: {
          type: "object",
          properties: {
            name: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$" },
            path: reviewPath,
            sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
      reviewRuntime: { type: "string", enum: ["python", "sh", "sql"] },
      reviewPaths: {
        type: "array",
        items: reviewPath,
        minItems: 1,
        maxItems: 100,
      },
      agent: { type: "string" },
      profileId: { type: "string" },
      routingMode: { type: "string", enum: ["reuse", "new", "auto"] },
      workerName: { type: "string" },
      workerPolicy: { type: "string", enum: ["prefer", "require"] },
      routingReason: { type: "string" },
      worktreePath: { type: "string" },
      executionMode: { type: "string", enum: ["queue", "parallel"] },
      dispatch: { type: "boolean" },
      dependsOn: { type: "array", items: { type: "string" }, maxItems: 50 },
      requiredCapabilities: {
        type: "array",
        items: { type: "string" },
        maxItems: 50,
      },
      resources: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 50,
      },
      priority: { type: "integer", minimum: -100, maximum: 100 },
    },
  ],
  [
    "orchestrator_decide",
    "server-review.toolDecide",
    {
      runId: { type: "string" },
      taskId: { type: "string" },
      decisionToken: { type: "string" },
      action: {
        type: "string",
        enum: ["accept", "partial", "rework", "revise"],
      },
      reason: { type: "string", minLength: 1, maxLength: 3000 },
      releaseTasks: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 50,
      },
      dependsOn: { type: "array", items: { type: "string" }, maxItems: 50 },
      prompt: { type: "string", minLength: 1, maxLength: 16000 },
      acceptance: { type: "string", minLength: 1, maxLength: 8000 },
      acceptanceMode: { type: "string", enum: ["auto", "main"] },
    },
  ],
  [
    "orchestrator_dispatch",
    "server-orchestration.scheduler.toolDispatch",
    {
      runId: { type: "string" },
      taskId: { type: "string" },
      reassignTo: { type: "string" },
      inputCorrection: {
        type: "object",
        properties: {
          name: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$" },
          path: reviewPath,
          sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      reason: { type: "string" },
    },
  ],
  [
    "orchestrator_review",
    "server-orchestration.scheduler.toolReview",
    {
      runId: { type: "string" },
      taskId: { type: "string" },
    },
  ],
  [
    "orchestrator_status",
    "server-verification.toolStatus",
    {
      runId: { type: "string" },
      self: { type: "boolean" },
      taskId: { type: "string" },
    },
  ],
  [
    "orchestrator_report",
    "server-orchestration.scheduler.toolReport",
    {
      taskId: { type: "string" },
      status: {
        type: "string",
        enum: [
          "progress",
          "ready",
          "blocked",
          "failed",
          "approved",
          "rejected",
        ],
      },
      summary: { type: "string" },
      evidence: { type: "string" },
      files: { type: "array", items: { type: "string" } },
      assignmentId: { type: "string" },
      snapshotId: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
      results: {
        type: "array",
        minItems: 1,
        maxItems: 12,
        items: {
          type: "object",
          properties: {
            criterion,
            status: { type: "string", enum: ["pass", "fail", "unverified"] },
            issue: {
              type: "string",
              enum: [
                "passed",
                "product_defect",
                "review_script_error",
                "input_missing",
                "environment_error",
                "requirement_conflict",
                "advisory",
              ],
            },
            evidenceIds: {
              type: "array",
              items: { type: "string", minLength: 1 },
            },
            note: { type: "string" },
            outputs: {
              type: "array",
              items: reviewPath,
              minItems: 1,
              maxItems: 100,
            },
            defectKey: { type: "string", minLength: 1, maxLength: 100 },
          },
          required: ["criterion", "status", "note"],
          additionalProperties: false,
        },
      },
    },
  ],
  [
    "orchestrator_complete",
    "server-orchestration.scheduler.toolComplete",
    {
      runId: { type: "string" },
    },
  ],
  [
    "orchestrator_inbox",
    "server-orchestration.scheduler.toolInbox",
    {
      messageId: { type: "string" },
      offset: { type: "integer", minimum: 0 },
      history: { type: "boolean" },
    },
  ],
  [
    "orchestrator_inbox_ack",
    "server-orchestration.scheduler.toolAck",
    {
      assignmentId: { type: "string" },
      messageIds: { type: "array", items: { type: "string" }, maxItems: 50 },
    },
  ],
  [
    "orchestrator_report_read",
    "server-orchestration.scheduler.toolRead",
    {
      runId: { type: "string" },
      reportId: { type: "string" },
      offset: { type: "integer", minimum: 0 },
    },
  ],
  [
    "orchestrator_task_cancel",
    "server-orchestration.scheduler.toolCancel",
    {
      runId: { type: "string" },
      taskId: { type: "string" },
      reason: { type: "string" },
      supersededBy: { type: "string" },
    },
  ],
  [
    "orchestrator_scheduler_enable",
    "server-orchestration.scheduler.toolEnable",
    { runId: { type: "string" } },
  ],
] as const;

const REQUIRED: Record<string, string[]> = {
  orchestrator_file_check: ["path"],
  orchestrator_worker_ensure: ["name"],
  orchestrator_message_send: ["to", "body"],
  orchestrator_task_create: ["title", "prompt", "acceptance"],
  orchestrator_decide: ["taskId","decisionToken","action","reason"],
  orchestrator_dispatch: ["taskId"],
  orchestrator_review: ["taskId"],
  orchestrator_review_plan: ["taskId", "assignmentId", "plan"],
  orchestrator_review_clarify:["taskId","assignmentId","question"],
  orchestrator_review_reply:["taskId","answer"],
  orchestrator_review_read: ["taskId", "assignmentId", "path", "criterion"],
  orchestrator_review_submit: ["taskId", "assignmentId", "checks"],
  orchestrator_report: ["taskId", "status", "summary"],
  orchestrator_inbox_ack: ["messageIds"],
  orchestrator_report_read: ["reportId"],
  orchestrator_task_cancel: ["taskId", "reason"],
};

// Keep cached tool definitions immutable across calls and sessions.
function inputProperties(
  name: string,
  fields: Record<string, unknown>,
  adaptive: boolean,
  independent: boolean,
  standard: boolean,
) {
  const properties = { ...fields };
  if (independent && "assignmentId" in properties)
    properties.assignmentId = { type: "string", enum: ["current"] };
  if (!adaptive && name === "orchestrator_review_read") {
    delete properties.action;
    delete properties.query;
    delete properties.resolves;
    properties.path = reviewPath;
  }
  if (!adaptive && name === "orchestrator_report") {
    const results = structuredClone(properties.results) as {
      items: { required: string[] };
    };
    results.items.required.push("evidenceIds");
    properties.results = results;
  }
  if (!adaptive && name === "orchestrator_task_create")
    delete properties.reviewRequirement;
  if (!adaptive && name === "orchestrator_task_create")
    delete properties.outputDependencies;
  if (standard) {
    if (name === "orchestrator_task_create") {
      delete properties.reviewRequirement;
      delete properties.reviewRuntime;
      delete properties.reviewInputs;
      delete properties.reviewPaths;
      delete properties.outputDependencies;
      properties.reviewLevel = { type: "string", enum: ["L3"] };
    }
    if (name === "orchestrator_review_read") delete properties.resolves;
    if (
      name === "orchestrator_report" ||
      name === "orchestrator_review_submit"
    ) {
      delete properties.snapshotId;
      delete properties.results;
    }
    if (name === "orchestrator_report" && independent) {
      properties.status = {
        type: "string",
        enum: ["approved", "rejected", "blocked"],
      };
      delete properties.files;
    }
  }
  return properties;
}

function toolDescription(
  name: string,
  description: string,
  standard: boolean,
  independent: boolean,
) {
  const t = ownerT();
  if (standard) {
    if (name === "orchestrator_task_create")
      return t("server-verification.standardCreate");
    if (name === "orchestrator_report")
      return t(
        independent
          ? "server-verification.standardReport"
          : "server-review.standardReady",
      );
    if (name === "orchestrator_review_read")
      return t("server-verification.standardRead");
    if (name === "orchestrator_review_submit")
      return t("server-verification.standardSubmit");
  }
  if (independent && name === "orchestrator_report")
    return t("server-verification.toolReport");
  const base = description.startsWith("server-")
    ? t.dynamic(description)
    : description;
  if (name === "orchestrator_task_create")
    return base + " " + t.dynamic("server-verification.toolCreate");
  if (name === "orchestrator_report")
    return base + " " + t.dynamic("server-verification.toolReport");
  return base;
}

export function orchestrationMcpError(error: unknown, tool?: string) {
  const code = (error as { code?: string })?.code;
  if (code === "orchestration_assignment_mismatch")
    return ownerT()("server-review.wrongAssignment");
  const raw = error instanceof Error ? error.message : String(error);
  const reason =
    code === "ENOENT"
      ? "credential_unavailable"
      : /fetch failed|ECONNREFUSED|ECONNRESET/i.test(raw)
        ? "local_connection_failed"
        : raw.replace(/Bearer\s+\S+/gi, "Bearer [hidden]").slice(0, 240);
  // Host verification errors already identify the rejected field. An
  // independent reviewer cannot poll orchestrator_status to recover.
  if (code === "orchestration_verification") return reason;
  const reportRecovery =
    (!tool || tool === "orchestrator_report") &&
    ([
      "orchestration_assignment_required",
      "orchestration_inbox_unread",
      "orchestration_stale",
    ].includes(code || "") ||
      (code === "orchestration_state" && tool === "orchestrator_report"));
  return ownerT()(
    reportRecovery
      ? "server-orchestration.scheduler.reportRecovery"
      : "server-orchestration.toolUnavailableDetail",
    { reason },
  );
}

export async function callOrchestration(
  tool: string,
  args: Record<string, unknown>,
  env: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
) {
  const base = new URL(env.DAISY_URL || "");
  if (
    base.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
  )
    throw Error("invalid_endpoint");
  const credential = (
    await readFile(env.DAISY_AI_CREDENTIAL_FILE || "", "utf8")
  ).trim();
  const sessionId = env.DAISY_SESSION_ID;
  if (!sessionId) throw Error("invalid_session");
  const url = new URL(
    `/api/sessions/${encodeURIComponent(sessionId)}/orchestration/rpc`,
    base,
  );
  const clarify = tool === "orchestrator_review_clarify";
  const request = {
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${credential}`,
    },
    body: JSON.stringify({ tool, args }),
    signal: clarify
      ? signal
      : AbortSignal.timeout(
          tool === "orchestrator_review_read" ? 1_230_000 : 30_000,
        ),
  };
  const response =
    clarify && !fetchImpl
      ? await postReview(url, request)
      : await (fetchImpl ?? fetch)(url, {
          ...request,
          method: "POST",
          redirect: "error",
        });
  if (!response.ok) {
    const body: any = await response.json().catch(() => null);
    throw Object.assign(
      Error(body?.error || `orchestration HTTP ${response.status}`),
      { code: body?.code },
    );
  }
  return response.json();
}

export async function serveOrchestratorMcp(
  env: Record<string, string | undefined> = process.env,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  fetchImpl?: typeof fetch,
) {
  const questions = new Map<
    unknown,
    { controller: AbortController; done: Promise<void> }
  >();
  const send = (id: unknown, result: unknown) => {
    if (id !== undefined)
      output.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  };
  const fail = (id: unknown, error: unknown, tool?: string) => {
    if (id !== undefined)
      output.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: orchestrationMcpError(error, tool),
            data: {
              code:
                (error as { code?: string })?.code ||
                "orchestration_call_failed",
            },
          },
        }) + "\n",
      );
  };
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    let id: unknown = null;
    let tool: string | undefined;
    try {
      if (Buffer.byteLength(line) > 262144) throw Error("request_size");
      const message = JSON.parse(line);
      id = message.id;
      let result: any;
      if (message.method === "initialize") {
        result = {
          protocolVersion: message.params?.protocolVersion || "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "daisy-orchestrator", version: "0.1.0" },
        };
      } else if (message.method === "tools/list") {
        // A resumed MCP can be asked for tools before its turn credential
        // exists. The launch flag narrows discovery only; never authority.
        const independent = env.DAISY_INDEPENDENT_REVIEW === "1";
        let standard = independent && env.DAISY_STANDARD_REVIEW === "1";
        let adaptive =
          standard || (independent && env.DAISY_ADAPTIVE_REVIEW === "1");
        let automatic = independent;
        let main = false;
        let reviewer = false;
        if (
          !independent &&
          env.DAISY_AI_CREDENTIAL_FILE &&
          env.DAISY_SESSION_ID
        ) {
          try {
            const context = await callOrchestration(
              "orchestrator_status",
              { self: true },
              env,
              fetchImpl,
            );
            automatic = context.scheduling === "automatic";
            standard = context.review_policy === "standard";
            adaptive = standard || context.review_policy === "adaptive";
            main = context.role === "main";
            reviewer = context.role === "reviewer";
          } catch {
            // A main may not have a run yet. Server-side validation remains authoritative.
          }
        }
        const offered =
          env.DAISY_REVIEW_REPLY === "1"
            ? REVIEW_TOOLS.filter(
                ([name]) => name === "orchestrator_review_reply",
              )
            : independent
              ? [...TOOLS, ...REVIEW_TOOLS].filter(
                  ([name]) =>
                    isReviewTool(name) &&
                    (!standard || name !== "orchestrator_review_plan") &&
                    (adaptive || name !== "orchestrator_review_clarify"),
                )
              : reviewer
                ? [
                    ...TOOLS,
                    ...REVIEW_TOOLS.filter(
                      ([name]) =>
                        ![
                          "orchestrator_review_reply",
                          "orchestrator_review_clarify",
                        ].includes(name),
                    ),
                  ]
                : TOOLS;
        result = {
          tools: offered
            .filter(
              ([name]) => name !== "orchestrator_decide" || (automatic && main),
            )
            .map(([name, description, properties]) => ({
              name,
              description: toolDescription(
                name,
                description,
                standard,
                independent,
              ),
              inputSchema: {
                type: "object",
                properties: inputProperties(
                  name,
                  properties,
                  adaptive,
                  independent,
                  standard,
                ),
                required: [
                  ...(REQUIRED[name] || []).filter(
                    (k) =>
                      !adaptive ||
                      !["assignmentId", "title", "criterion"].includes(k),
                  ),
                  ...(automatic &&
                  ((name === "orchestrator_report" && !adaptive) ||
                    (name === "orchestrator_inbox_ack" && !main))
                    ? ["assignmentId"]
                    : []),
                ],
                additionalProperties: false,
              },
            })),
        };
      } else if (message.method === "notifications/cancelled") {
        questions.get(message.params?.requestId)?.controller.abort();
        continue;
      } else if (message.method === "tools/call") {
        const name = String(message.params?.name || "");
        tool = name;
        const invoke = async (signal?: AbortSignal) => {
          const value = await callOrchestration(
            name,
            message.params?.arguments || {},
            env,
            fetchImpl,
            signal,
          );
          return {
            content: [{ type: "text", text: JSON.stringify(value) }],
            structuredContent:
              value && typeof value === "object" && !Array.isArray(value)
                ? value
                : { result: value },
          };
        };
        if (name === "orchestrator_review_clarify" && id != null) {
          // Keep reading pings and cancellation while inference is silent.
          if (questions.has(id)) continue;
          const controller = new AbortController();
          const progressToken = message.params?._meta?.progressToken;
          let progress = 0;
          const heartbeat =
            typeof progressToken === "string" ||
            typeof progressToken === "number"
              ? setInterval(() => {
                  if (!controller.signal.aborted)
                    output.write(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        method: "notifications/progress",
                        params: { progressToken, progress: ++progress },
                      }) + "\n",
                    );
                }, 15000)
              : undefined;
          const done = invoke(controller.signal)
            .then(
              (value) => {
                if (!controller.signal.aborted) send(id, value);
              },
              (error) => {
                if (!controller.signal.aborted) fail(id, error, name);
              },
            )
            .finally(() => {
              clearInterval(heartbeat);
              questions.delete(id);
            });
          questions.set(id, { controller, done });
          continue;
        }
        result = await invoke();
      } else if (
        message.method === "notifications/initialized" ||
        message.method === "ping"
      ) {
        result = {};
      } else {
        throw Error("method_not_found");
      }
      send(id, result);
    } catch (error) {
      fail(id, error, tool);
    }
  }
  if (input === process.stdin)
    for (const q of questions.values()) q.controller.abort();
  await Promise.allSettled(Array.from(questions.values(), (q) => q.done));
}
