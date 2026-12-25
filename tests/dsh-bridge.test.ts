import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DshBridge,
  dshBridgeSettings,
  registerDshNativeSession,
  hasDshSource,
  withDshBridgeEnv,
} from "../packages/daisy/src/harness/dsh-bridge.ts";

test("DSH bridge scopes a token per Daisy session and configures the custom profile", () => {
  const job: any = { session: { id: "bridge-settings", agent: "deepseek" } };
  const first = dshBridgeSettings(job);
  assert.equal(dshBridgeSettings(job).token, first.token);
  const env = withDshBridgeEnv(job, { ...process.env });
  assert.equal(env.DSH_DAISY_BRIDGE_DIR, first.directory);
  assert.equal(env.DSH_DAISY_BRIDGE_TOKEN, first.token);
  assert.equal(env.DSH_PROFILE, "daisy");
  const other = withDshBridgeEnv(
    { session: { id: "other", agent: "kimi" } } as any,
    { ...process.env },
  );
  assert.equal(other.DSH_DAISY_BRIDGE_TOKEN, undefined);
});

test("DSH bridge reads discovery and sends the session token only to loopback", async () => {
  const job: any = { session: { id: "bridge-request", agent: "deepseek" } };
  const { directory, token } = dshBridgeSettings(job);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${job.session.id}.json`);
  writeFileSync(file, JSON.stringify({ origin: "http://127.0.0.1:30123" }));
  const calls: any[] = [];
  try {
    const bridge = new DshBridge(job, async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ result: { accepted: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const result = await bridge.call("steer", {
      sessionId: "native-1",
      text: "next",
    });
    assert.equal(result.accepted, true);
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0].url), "http://127.0.0.1:30123/v1");
    assert.equal(calls[0].init.headers.authorization, `Bearer ${token}`);
    assert.equal(JSON.parse(calls[0].init.body).text, "next");
  } finally {
    rmSync(file, { force: true });
  }
});

test("DSH fork resolves the source bridge from the registered native session", () => {
  const source: any = { session: { id: "source-daisy", agent: "deepseek" } };
  const release = registerDshNativeSession(source, "native-source");
  assert.equal(hasDshSource("native-source"), true);
  const fork: any = {
    session: { id: "fork-daisy", agent: "deepseek", nativeId: null },
    operation: { name: "fork", args: { sourceNativeId: "native-source" } },
  };
  assert.equal(dshBridgeSettings(fork).ownerId, "source-daisy");
  assert.equal(dshBridgeSettings(fork).token, dshBridgeSettings(source).token);
  release();
  assert.equal(hasDshSource("native-source"), false);
  assert.equal(dshBridgeSettings(fork).ownerId, "fork-daisy");
});
