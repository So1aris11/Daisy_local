import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCommand } from "../../../contracts/src/acp-harnesses.ts";
import { orchestrationReadOnly } from "../../../contracts/src/orchestration-capabilities.ts";
import type { RunnerJob } from "../../../contracts/src/runner-job.ts";
import type { SideInput } from "../orchestration/review-side.ts";
import { spawnTree } from "../platform/spawn.ts";
import { trackGroup, untrackGroup } from "../platform/process-groups.ts";
import { resolveIdentity } from "../turns/identity.ts";
import { CODEX_NO_TOOLS } from "../turns/title.ts";
import { acpInitialize, harnessOf, spawnAcp } from "./acp.ts";
import { agentEnv } from "./shared.ts";
import { dshBridge, forgetSideBridge, withDshBridgeEnv } from "./dsh-bridge.ts";
import { nativeOpenCode, openCodeEnv } from "./review-opencode.ts";

export function codexQuestion(model?: string) {
  return [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--sandbox",
    "read-only",
    "--ignore-user-config",
    "--ignore-rules",
    ...CODEX_NO_TOOLS.flatMap((c) => ["-c", c]),
    "--color",
    "never",
    ...(model ? ["-m", model] : []),
    "-",
  ];
}
async function askCodex(job: RunnerJob, cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawnTree(
      agentCommand("codex"),
      codexQuestion(job.profile.model),
      {
        cwd,
        env: agentEnv(job),
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    trackGroup(child.pid);
    let text = "";
    const stop = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        return;
      try {
        if (process.platform === "win32") child.kill();
        else process.kill(-child.pid, "SIGTERM");
      } catch {}
    };
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      untrackGroup(child.pid);
      resolve(code === 0 && !signal.aborted ? text : "");
    });
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk) => {
      text += chunk;
      if (text.length > 64000) stop();
    });
    child.stdin!.on("error", stop);
    child.stdin!.end(job.text);
  });
  return { via: "context" as const, answer: output };
}

// Dedicated ACP transport: no registry acquisition, resume, tools, app events,
// permission prompts, quota probes, sidecar summaries, or input delivery.
export async function askAcp(
  job: RunnerJob,
  cwd: string,
  signal: AbortSignal,
  spawn: typeof spawnAcp = spawnAcp,
  preset = async (sessionId: string) =>
    (await dshBridge(job).call("set-mode", { sessionId, preset: "read-only" }))
      ?.current as string,
) {
  const agent = job.session.agent,
    h = harnessOf(agent);
  if (!h.modes.readOnly) return null;
  signal.throwIfAborted();
  const env = withDshBridgeEnv(job, agentEnv(job));
  const process = spawn(h, {
    cwd,
    env: agent === "opencode" ? openCodeEnv(env) : env,
  });
  const abort = () => process.stop();
  signal.addEventListener("abort", abort, { once: true });
  let sessionId = "",
    answer = "",
    touchedTool = false;
  try {
    process.onMessage = (m) => {
      if (m.id != null) {
        if (m.method === "session/request_permission")
          process.respond(m.id, { outcome: { outcome: "cancelled" } });
        else process.reject(m.id, "method_not_found");
        return;
      }
      if (
        !sessionId ||
        m.method !== "session/update" ||
        m.params?.sessionId !== sessionId
      )
        return;
      const u = m.params.update;
      if (
        u?.sessionUpdate === "tool_call" ||
        u?.sessionUpdate === "tool_call_update"
      ) {
        touchedTool = true;
        abort();
        return;
      }
      if (
        u?.sessionUpdate === "agent_message_chunk" &&
        u.content?.type === "text" &&
        typeof u.content.text === "string"
      )
        answer = (answer + u.content.text).slice(0, 3500);
    };
    await process.request("initialize", acpInitialize());
    const created = await process.request("session/new", {
      cwd,
      mcpServers: [],
    });
    sessionId = created.sessionId;
    if (!sessionId || typeof sessionId !== "string") return null;
    const option = (category: string) =>
      created.configOptions?.find((v: any) => v.category === category);
    const set = (configId: string, value: string) =>
      process.request("session/set_config_option", {
        sessionId,
        configId,
        value,
      });
    const model = job.profile.model;
    if (model && option("model")?.currentValue !== model) {
      if (option("model")?.id) await set(option("model").id, model);
      else if (h.legacy?.setModel)
        await process.request("session/set_model", {
          sessionId,
          modelId: model,
        });
      else return null;
    }
    if (agent === "deepseek") {
      if ((await preset(sessionId)) !== "read-only") return null;
    } else if (
      created.modes?.availableModes?.some((m: any) => m.id === h.modes.readOnly)
    )
      await process.request("session/set_mode", {
        sessionId,
        modeId: h.modes.readOnly,
      });
    else if (option("mode")?.id) await set(option("mode").id, h.modes.readOnly);
    else return null;
    signal.throwIfAborted();
    // Match normal ACP turns. The model may spend a long time reasoning.
    const response = await process.request(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: job.text }] },
      0,
    );
    if (signal.aborted || touchedTool || response.stopReason !== "end_turn")
      return null;
    return { via: "context" as const, answer };
  } finally {
    signal.removeEventListener("abort", abort);
    process.stop();
    await process.whenStopped();
    if (agent === "deepseek") forgetSideBridge(job.session.id);
  }
}

export async function answerFromWorker(
  input: SideInput,
  signal: AbortSignal,
  identityRoot?: string,
) {
  const { worker, profile } = input;
  const guard = orchestrationReadOnly(worker.agent);
  if (
    !guard ||
    !["opencode", "deepseek", "kimi", "codex"].includes(worker.agent) ||
    profile.authMode === "apiKey"
  )
    return null;
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), "daisy-review-question-"));
  try {
    // The worker's current session may already belong to another task.
    // Keep its identity only. Never reuse its job, native ID, cwd or grants.
    const workspaceId = randomUUID();
    const job: RunnerJob = {
      id: randomUUID(),
      text: input.prompt,
      attachments: [],
      lease: "",
      session: {
        ...worker,
        id: randomUUID(),
        nativeId: null,
        profileId: profile.id,
        workspaceId,
        title: "",
        task: null,
        status: "running",
        archived: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        orchestration: {
          role: "worker",
          runId: input.runId,
          reviewReply: true,
        },
      },
      profile: {
        ...resolveIdentity(profile, worker.nodeId, identityRoot),
        ...guard,
      },
      workspace: {
        id: workspaceId,
        nodeId: worker.nodeId,
        label: "",
        kind: "local",
        path: cwd,
      },
    };
    signal.throwIfAborted();
    if (worker.agent === "codex") return await askCodex(job, cwd, signal);
    if (worker.agent === "opencode" && worker.nativeId) {
      const reply = await nativeOpenCode(input, agentEnv(job), cwd, signal);
      if (reply) return reply;
    }
    return await askAcp(job, cwd, signal);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(
      () => {},
    );
  }
}
