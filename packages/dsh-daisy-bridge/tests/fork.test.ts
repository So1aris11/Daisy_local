import { test } from "node:test";
import assert from "node:assert/strict";
import { execute } from "../lib/index.js";

test("DSH 0.3 forks persisted data once, closes the writer and preserves the requested boundary", async () => {
  const calls: any[] = [];
  const data = {
    snapshotEvents: () => [{ seq: 0 }, { seq: 1 }, { seq: 2 }],
    fork: async (id: string, opts: any) => {
      calls.push(["fork", id, opts]);
      return {
        header: { id },
        flush: async () => calls.push("flush"),
        close: async () => calls.push("close"),
      };
    },
  };
  const ctx: any = {
    agents: { get: () => ({ session: { data } }) },
    sessions: { flush: async () => calls.push("source") },
  };
  const r = await execute(ctx, { action: "fork", sessionId: "source" });
  assert.deepEqual(calls, [
    "source",
    ["fork", r.sessionId, { at: 2, meta: {} }],
    "flush",
    "close",
  ]);
  calls.length = 0;
  await execute(ctx, { action: "fork", sessionId: "source", atSeq: 0 });
  assert.equal(calls[1][2].at, 0);
  for (const atSeq of [-1, 3, 1.1, "1"])
    await assert.rejects(
      execute(ctx, { action: "fork", sessionId: "source", atSeq }),
    );
  data.fork = async () =>
    ({
      flush: async () => {
        throw Error("write failed");
      },
      close: async () => calls.push("closed failed"),
    }) as any;
  await assert.rejects(
    execute(ctx, { action: "fork", sessionId: "source" }),
    /write failed/,
  );
  assert.equal(calls.at(-1), "closed failed");
});

test("DSH health reports missing modes separately and compact propagates backend status", async () => {
  const ctx: any = {
    agents: { get: () => ({ session: { data: { fork() {} } }, steer() {} }) },
    sessions: {},
    get: (name: string) =>
      name === "compaction"
        ? { compactNow: async () => ({ shadowedTokenCount: 128 }) }
        : { names: ["read-only"] },
  };
  const r = await execute(ctx, { action: "health", sessionId: "native" });
  assert.equal(r.features.fork, true);
  assert.equal(r.features.compact, true);
  assert.equal(r.features.steer, true);
  assert.equal(r.features.auto, false);
  assert.deepEqual(
    await execute(ctx, { action: "compact", sessionId: "native" }),
    { result: { shadowedTokenCount: 128 } },
  );
  let measured = 1200;
  ctx.get = (name: string) =>
    name === "tokenMeter"
      ? { measure: () => ({ totalTokens: measured }) }
      : {
          compactNow: async () => {
            measured = 500;
            return { shadowedTokenCount: 850 };
          },
        };
  assert.deepEqual(
    await execute(ctx, { action: "compact", sessionId: "native" }),
    { result: { shadowedTokenCount: 850 }, preTokens: 1200, postTokens: 500 },
  );
  ctx.get = () => ({ compactNow: async () => null });
  assert.deepEqual(
    await execute(ctx, { action: "compact", sessionId: "native" }),
    { result: null },
  );
});

test("DSH fork persists a resumable root session without parentSession", async () => {
  const seed = [
    { type: "session/end-seed", seq: 0, time: 1, data: { inherited: true } },
  ];
  const child = {
    id: "child-id",
    inheritedEventCount: 1,
    header: {
      id: "child-id",
      parentSession: "source-id",
      isSeeded: true,
      createdAt: 1,
    },
    snapshotEvents: () => seed,
  };
  const calls: any = { detached: 0, closed: 0, flushed: 0, appended: 0 };
  const ctx: any = {
    agents: { get: () => ({ session: { id: "source-id" } }) },
    sessions: {
      fork: () => child,
      store: {
        get: () => ({
          detach: () => {
            calls.detached++;
          },
        }),
      },
    },
    sessionPersistence: {
      create: async (header: any, options: any) => {
        calls.header = header;
        calls.options = options;
        return {
          append: async (events: any) => {
            calls.appended++;
            calls.events = events;
          },
          flush: async () => {
            calls.flushed++;
          },
          close: async () => {
            calls.closed++;
          },
        };
      },
    },
  };
  const result = await execute(ctx, { action: "fork", sessionId: "source-id" });
  assert.equal(result.sessionId, "child-id");
  assert.equal(calls.header.parentSession, undefined);
  assert.equal(calls.header.isSeeded, true);
  assert.equal(calls.options.inheritedEventCount, 1);
  assert.equal(calls.events, seed);
  assert.deepEqual(
    [calls.detached, calls.appended, calls.flushed, calls.closed],
    [1, 1, 1, 1],
  );
});
