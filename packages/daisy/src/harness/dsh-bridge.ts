import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { startDataDir } from "../platform/paths.ts";
import { dshProfile } from "./dsh-profile.ts";
import type { RunnerJob } from "../../../contracts/src/index.ts";

const tokens = new Map<string, string>();
const nativeOwners = new Map<string, { ownerId: string }>();
export const hasDshSource = (nativeId: string) => nativeOwners.has(nativeId);
const root = startDataDir(resolve(import.meta.dirname, "../../../..")).dir;

export function registerDshNativeSession(job: RunnerJob, nativeId: string) {
  const record = { ownerId: job.session.id };
  nativeOwners.set(nativeId, record);
  return () => {
    if (nativeOwners.get(nativeId) === record) nativeOwners.delete(nativeId);
  };
}

export function forgetSideBridge(sessionId: string) {
  tokens.delete(sessionId);
}

export function dshBridgeSettings(job: RunnerJob) {
  const sourceNativeId = job.operation?.args?.sourceNativeId;
  const ownerId =
    job.operation?.name === "fork" && typeof sourceNativeId === "string"
      ? nativeOwners.get(sourceNativeId)?.ownerId || job.session.id
      : job.session.id;
  let token = tokens.get(ownerId);
  if (!token) {
    token = randomUUID();
    tokens.set(ownerId, token);
  }
  return {
    directory: join(root, "dsh-bridge"),
    token,
    ownerId,
  };
}

export function withDshBridgeEnv(job: RunnerJob, env: NodeJS.ProcessEnv) {
  if (job.session.agent !== "deepseek") return env;
  const { directory, token } = dshBridgeSettings(job);
  env.DSH_DAISY_BRIDGE_DIR = directory;
  env.DSH_DAISY_BRIDGE_TOKEN = token;
  env.DSH_DAISY_SESSION_ID = dshBridgeSettings(job).ownerId;
  env.DSH_PROFILE = dshProfile();
  return env;
}

export class DshBridge {
  constructor(
    private job: RunnerJob,
    private fetchImpl: typeof fetch = fetch,
    private waitMs = 10_000,
  ) {}

  async call(action: string, payload: Record<string, unknown> = {}) {
    const { directory, token, ownerId } = dshBridgeSettings(this.job);
    const file = join(directory, `${ownerId}.json`);
    const deadline = Date.now() + this.waitMs;
    let discovery: any;
    while (Date.now() < deadline) {
      if (existsSync(file)) {
        try {
          discovery = JSON.parse(readFileSync(file, "utf8"));
          break;
        } catch {}
      }
      await delay(50);
    }
    if (!discovery?.origin) throw Error("DeepSeek Harness bridge is not ready");
    const origin = new URL(discovery.origin);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1")
      throw Error("DeepSeek Harness bridge returned an invalid origin");
    const response = await this.fetchImpl(new URL("/v1", origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ action, ...payload }),
      redirect: "error",
      signal: AbortSignal.timeout(
        Math.max(action === "compact" ? 300_000 : 15_000, this.waitMs),
      ),
    });
    const body: any = await response.json();
    if (!response.ok || body.error)
      throw Error(
        body.error || `DeepSeek Harness bridge HTTP ${response.status}`,
      );
    return body.result;
  }
}

export const dshBridge = (job: RunnerJob) => new DshBridge(job);
