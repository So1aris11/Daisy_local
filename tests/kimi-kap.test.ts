import { test } from "node:test";
import assert from "node:assert/strict";
import { KimiKap, fromKimiUsage } from "../packages/daisy/src/harness/kimi-kap.ts";
import { parseQuotaSnapshot } from "../packages/contracts/src/context-usage.ts";

test("Kimi usage maps native windows and rejects unavailable responses", () => {
  const snapshot = fromKimiUsage("p-kimi", {
    code: 0,
    data: {
      kind: "ok",
      quota: {
        usages: {
          limit5h: { usedRatio: 0.125, resetAt: "2026-12-02T01:00:00Z" },
          limit7d: { usedRatio: 0.25, resetAt: "2026-12-08T01:00:00Z" },
          monthTotal: { usedRatio: 0.5, resetAt: "2027-01-01T01:00:00Z" },
          monthCode: { usedRatio: 0.75, resetAt: "2027-01-01T01:00:00Z" },
        },
        extraUsage: null,
      },
    },
  }, 1000);
  assert.deepEqual(snapshot.windows.map((window) => [window.kind, window.label, window.usedPercent]), [
    ["five_hour", undefined, 12.5],
    ["weekly", undefined, 25],
    ["weekly_model", "Monthly total", 50],
    ["weekly_model", "Monthly code", 75],
  ]);
  assert.equal(snapshot.status, "ok");
  assert.equal(snapshot.via, "http");
  assert.ok(parseQuotaSnapshot(snapshot));
  assert.equal(fromKimiUsage("p-kimi", { code: 401, data: { kind: "error", message: "secret" } }).status, "error");
  assert.ok(!JSON.stringify(snapshot).includes("secret"));
});

test("KimiKap keeps credentials inside the backend and only calls loopback", async () => {
  const calls: any[] = [];
  const kap = new KimiKap(
    async () => ({ origin: "http://127.0.0.1:58627", token: "secret-token" }),
    async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ code: 0, data: { kind: "ok" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );
  const result = await kap.request("host", process.cwd(), process.env, "/api/v1/sessions/a%2Fb/steer", {
    method: "POST",
    body: { content: [{ type: "text", text: "next" }] },
  });
  assert.equal(result.code, 0);
  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].url), "http://127.0.0.1:58627/api/v1/sessions/a%2Fb/steer");
  assert.equal(calls[0].init.headers.authorization, "Bearer secret-token");
  assert.equal(JSON.parse(calls[0].init.body).content[0].text, "next");
  kap.stop();
});

test("KimiKap refuses a non-loopback startup origin", async () => {
  const kap = new KimiKap(
    async () => ({ origin: "https://example.com", token: "not-for-network" }),
    async () => { throw Error("must not be called"); },
  );
  await assert.rejects(kap.request("host", process.cwd(), process.env, "/api/v1/oauth/usage"), /non-loopback/);
  kap.stop();
});
