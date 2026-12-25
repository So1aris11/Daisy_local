import type { ChildProcess } from "node:child_process";
import { spawnTree } from "../platform/spawn.ts";
import { trackGroup, untrackGroup } from "../platform/process-groups.ts";
import { agentCommand } from "../../../contracts/src/acp-harnesses.ts";
import { turnT } from "./model-switch.ts";
import type { QuotaSnapshot, QuotaWindow, RunnerJob } from "../../../contracts/src/index.ts";

type Connection = { origin: string; token: string; child?: ChildProcess };
type Starter = (cwd: string, env: NodeJS.ProcessEnv) => Promise<Connection>;
type Fetch = typeof fetch;

const START_TIMEOUT_MS = 20_000;

function loopback(origin: string) {
  const url = new URL(origin);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw Error("Kimi Web returned a non-loopback origin");
  return url;
}

async function startKimiWeb(cwd: string, env: NodeJS.ProcessEnv): Promise<Connection> {
  const child = spawnTree(agentCommand("kimi"), ["web", "--no-open", "--json"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  trackGroup(child.pid);
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(Error("Kimi Web startup timed out"));
    }, START_TIMEOUT_MS);
    const fail = (error: Error) => {
      clearTimeout(timer);
      untrackGroup(child.pid);
      reject(error);
    };
    child.on("error", fail);
    child.on("exit", () => fail(Error(`Kimi Web exited before startup completed${stderr ? `: ${stderr.slice(-500)}` : ""}`)));
    child.stderr!.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.stdout!.on("data", (chunk: string) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let start: any;
        try {
          start = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof start.origin !== "string" || typeof start.token !== "string" || !start.token) continue;
        try {
          const origin = loopback(start.origin).origin;
          clearTimeout(timer);
          resolve({ origin, token: start.token, child });
        } catch (error) {
          child.kill();
          fail(error as Error);
        }
        return;
      }
    });
  });
}

export class KimiKap {
  private connections = new Map<string, Promise<Connection>>();

  constructor(
    private starter: Starter = startKimiWeb,
    private fetchImpl: Fetch = fetch,
  ) {}

  private connection(key: string, cwd: string, env: NodeJS.ProcessEnv) {
    let pending = this.connections.get(key);
    if (!pending) {
      pending = this.starter(cwd, env);
      this.connections.set(key, pending);
      pending.then(
        ({ child }) => {
          child?.once("exit", () => this.connections.delete(key));
        },
        () => this.connections.delete(key),
      );
    }
    return pending;
  }

  async request(
    key: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    path: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<any> {
    const connection = await this.connection(key, cwd, env);
    const base = loopback(connection.origin);
    const target = new URL(path, base);
    if (target.origin !== base.origin) throw Error("Kimi Web request left its origin");
    const response = await this.fetchImpl(target, {
      method: options.method ?? "GET",
      headers: {
        authorization: `Bearer ${connection.token}`,
        accept: "application/json",
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw Error(`Kimi Web HTTP ${response.status}`);
    return response.json();
  }

  stop(key?: string) {
    for (const [id, pending] of this.connections) {
      if (key !== undefined && id !== key) continue;
      void pending.then(({ child }) => child?.kill());
      this.connections.delete(id);
    }
  }
}

export const kimiKap = new KimiKap();

const percent = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value * 100))
    : null;
const reset = (value: unknown) => {
  if (typeof value !== "string" || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

export function fromKimiUsage(profileId: string, body: any, now = Date.now()): QuotaSnapshot {
  const base = {
    v: 1 as const,
    profileId,
    provider: "kimi-code" as const,
    plan: { name: null, source: "unknown" as const },
    fetchedAt: now,
    via: "http" as const,
  };
  if (body?.code !== 0 || body?.data?.kind === "error")
    return {
      ...base,
      status: "error",
      reason: turnT()("server-turns.quota.kimiUnavailable"),
      windows: [],
    };
  const usages = body?.data?.quota?.usages;
  if (!usages || typeof usages !== "object")
    return {
      ...base,
      status: "unavailable",
      reason: turnT()("server-turns.quota.kimiUnavailable"),
      windows: [],
    };
  const windows: QuotaWindow[] = [];
  const add = (value: any, kind: QuotaWindow["kind"], label?: string) => {
    if (!value || typeof value !== "object") return;
    windows.push({
      kind,
      ...(label ? { label } : {}),
      usedPercent: percent(value.usedRatio),
      resetsAt: reset(value.resetAt),
    });
  };
  add(usages.limit5h, "five_hour");
  add(usages.limit7d, "weekly");
  add(usages.monthTotal, "weekly_model", "Monthly total");
  add(usages.monthCode, "weekly_model", "Monthly code");
  return { ...base, status: "ok", windows };
}

export async function fetchKimiQuota(
  job: RunnerJob,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<QuotaSnapshot> {
  try {
    const body = await kimiKap.request(
      job.profile.configDir || "host",
      cwd,
      env,
      "/api/v1/oauth/usage",
    );
    return fromKimiUsage(job.profile.id, body);
  } catch {
    return {
      v: 1,
      profileId: job.profile.id,
      provider: "kimi-code",
      status: "error",
      reason: turnT()("server-turns.quota.kimiUnavailable"),
      plan: { name: null, source: "unknown" },
      windows: [],
      fetchedAt: Date.now(),
      via: "http",
    };
  }
}

export async function steerKimi(
  nativeId: string,
  text: string,
  key: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return kimiKap.request(key, cwd, env, `/api/v1/sessions/${encodeURIComponent(nativeId)}/steer`, {
    method: "POST",
    body: { content: [{ type: "text", text }] },
  });
}
