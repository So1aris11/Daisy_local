import { postReview } from "./review-http.ts";
import { randomBytes } from "node:crypto";
import { agentCommand } from "../../../contracts/src/acp-harnesses.ts";
import { spawnTree } from "../platform/spawn.ts";
import { trackGroup, untrackGroup } from "../platform/process-groups.ts";
import type { SideInput } from "../orchestration/review-side.ts";

type Api = (
  path: string,
  body?: Record<string, unknown>,
  method?: string,
) => Promise<any>;
const sessionId = (id: unknown): id is string =>
  typeof id === "string" && /^ses_[\w-]+$/.test(id);

export function openCodeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || "{}");
  return {
    ...env,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...config,
      permission: { "*": "deny" },
    }),
  };
}

// OpenCode v2 returns newest first. A prefix fork cannot exclude a prior
// unrelated order. Use only an unambiguous single-order prefix, otherwise
// use the job-scoped transcript. Never generate in the parent.
export async function askFork(input: SideInput, api: Api) {
  const native = input.worker.nativeId;
  if (!sessionId(native)) return null;
  const parent = "/api/session/" + native;
  const history = await api(parent + "/message");
  if (!Array.isArray(history)) return null;
  const events = history.slice().reverse();
  const starts = events.filter(
    (m) =>
      m.type === "user" &&
      typeof m.text === "string" &&
      m.text.includes(input.assignmentId) &&
      m.text.includes(input.taskId),
  );
  if (starts.length !== 1 || events[0] !== starts[0]) return null;
  const end = events.findIndex((m) => m.type === "idle");
  if (
    end < 1 ||
    events[end].outcome !== "succeeded" ||
    events.slice(1, end).some((m) => m.type === "user")
  )
    return null;
  const next = events[end + 1];
  if (next && (typeof next.id !== "string" || !next.id)) return null;
  const fork = await api(parent + "/fork", next ? { before: next.id } : {});
  if (!sessionId(fork?.id) || fork.id === native) return null;
  const child = "/api/session/" + fork.id;
  try {
    const copied = await api(child + "/message");
    // Re-read after fork: B might have started between the GET and POST.
    if (
      !Array.isArray(copied) ||
      copied.length !== end + 1 ||
      copied[0]?.type !== "idle" ||
      copied[0]?.outcome !== "succeeded" ||
      copied.at(-1)?.text !== starts[0].text ||
      copied.some((m, i) => m.type !== events[end - i].type)
    )
      return null;
    const answer = await api(child + "/generate", { prompt: input.prompt });
    return {
      via: "fork" as const,
      answer: typeof answer?.text === "string" ? answer.text : "",
    };
  } finally {
    await api(child, undefined, "DELETE").catch(() => {});
  }
}

async function limitedBody(response: Response) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Error("side_http");
  }
  if (!response.body) return;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.length) > 8 * 1024 * 1024) throw Error("side_size");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!size) return;
  const data = JSON.parse(Buffer.concat(chunks).toString());
  return data?.data ?? data;
}

export async function openCodeRequest(
  port: number,
  headers: Record<string, string>,
  signal: AbortSignal,
  exited: AbortSignal,
  path: string,
  body?: Record<string, unknown>,
  method?: string,
) {
  const url = new URL("http://127.0.0.1:" + port + path);
  if (path.endsWith("/generate")) {
    return limitedBody(
      await postReview(url, {
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.any([exited, signal]),
      }),
    );
  }
  // Keep deadlines for local setup and cleanup, never for the model.
  const cleanup = method === "DELETE";
  const guard = AbortSignal.any([
    exited,
    ...(cleanup ? [] : [signal]),
    AbortSignal.timeout(cleanup ? 1500 : 5000),
  ]);
  return limitedBody(
    await fetch(url, {
      method: method ?? (body ? "POST" : "GET"),
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: guard,
    }),
  );
}

// Separate password-protected loopback process. Read its bound port from
// its own stdout, never connect to a pre-existing server or follow redirects.
export async function nativeOpenCode(
  input: SideInput,
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal: AbortSignal,
) {
  const password = randomBytes(32).toString("hex");
  const child = spawnTree(
    agentCommand("opencode"),
    ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd,
      env: {
        ...openCodeEnv(env),
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_SERVER_USERNAME: "opencode",
      },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    },
  );
  const exited = new AbortController();
  trackGroup(child.pid);
  const gone = () => {
    exited.abort();
    untrackGroup(child.pid);
  };
  child.once("exit", gone);
  child.once("error", gone);
  let generating = false;
  try {
    const start = AbortSignal.any([
      signal,
      exited.signal,
      AbortSignal.timeout(5000),
    ]);
    const port = await new Promise<number>((resolve, reject) => {
      let buffer = "";
      const stop = () => reject(Error("side_start"));
      if (start.aborted) return stop();
      start.addEventListener("abort", stop, { once: true });
      child.stdout!.setEncoding("utf8");
      child.stdout!.on("data", (part) => {
        buffer = (buffer + part).slice(-2048);
        const match = buffer.match(
          /listening on http:\/\/127\.0\.0\.1:(\d+)\s/i,
        );
        if (match) {
          start.removeEventListener("abort", stop);
          resolve(Number(match[1]));
        }
      });
    });
    const headers = {
      authorization:
        "Basic " + Buffer.from("opencode:" + password).toString("base64"),
      "content-type": "application/json",
    };
    return await askFork(input, async (path, body, method) => {
      if (path.endsWith("/generate")) generating = true;
      return openCodeRequest(
        port,
        headers,
        signal,
        exited.signal,
        path,
        body,
        method,
      );
    });
  } catch (error) {
    // Only failures before generation can fall back without a second charge.
    if (generating || signal.aborted) throw error;
    return null;
  } finally {
    if (!exited.signal.aborted && child.pid) {
      try {
        if (process.platform === "win32") child.kill();
        else process.kill(-child.pid, "SIGTERM");
      } catch {}
    }
  }
}
