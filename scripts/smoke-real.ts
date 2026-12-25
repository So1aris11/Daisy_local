import { readFileSync, writeFileSync } from "node:fs";
import { makeId } from "../packages/client/src/index.ts";
import { ownerClient } from "./local-daisy.ts";
const c = await ownerClient();
const catalog = await c.catalog(),
  results: any[] = [];
await Promise.all(
  ["claude", "codex", "kimi"].map(async (agent) => {
    const p = catalog.profiles.find((p) => p.agent === agent)!;
    const w = catalog.workspaces.find((w) => w.nodeId === p.nodeId)!;
    const session = await c.create({
      title: `协议验收 · ${agent}`,
      agent: agent as any,
      profileId: p.id,
      workspaceId: w.id,
    });
    await c.send(
      session.id,
      "Reply exactly DAISY_OK. Do not use tools or access files.",
    );
    const start = Date.now();
    let snapshot;
    while (Date.now() - start < 150000) {
      await new Promise((r) => setTimeout(r, 1200));
      snapshot = await c.snapshot(session.id);
      if (!["queued", "running", "waiting"].includes(snapshot.session.status))
        break;
    }
    if (
      snapshot &&
      ["queued", "running", "waiting"].includes(snapshot.session.status)
    ) {
      await c.cancel(session.id);
      await new Promise((r) => setTimeout(r, 2500));
      snapshot = await c.snapshot(session.id);
    }
    const result = {
      agent,
      sessionId: session.id,
      nativeId: snapshot?.session.nativeId,
      status: snapshot?.session.status,
      durationMs: Date.now() - start,
      items: snapshot?.items
        .filter((i) => i.kind !== "user")
        .map((i) => ({ kind: i.kind, text: i.text.slice(0, 3000) })),
    };
    results.push(result);
    console.log(JSON.stringify(result));
    await c.request(`/sessions/${session.id}`, "PATCH", { archived: true });
  }),
);
writeFileSync(".data/real-smoke.json", JSON.stringify(results, null, 2));
