import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ownerClient } from "./local-daisy.ts";
const c = await ownerClient();
const catalog = await c.catalog(),
  results: any[] = [],
  created: string[] = [];
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function idle(id: string, timeout = 180000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const s = await c.snapshot(id);
    if (!["running", "queued", "waiting"].includes(s.session.status)) return s;
    for (const a of s.approvals.filter((a) => a.status === "pending"))
      await c.approve(
        id,
        a.id,
        a.options.find((x) => /deny|decline|cancel/.test(x.id))?.id ||
          a.options.at(-1)!.id,
      );
    await delay(500);
  }
  await c.cancel(id);
  throw Error("Timed out");
}
async function op(id: string, name: string, args = {}) {
  const j = await c.operation(id, name, args);
  if (j.sessionId !== id) created.push(j.sessionId);
  await idle(j.sessionId);
  const r = await c.operationStatus(j.sessionId, j.id);
  if (r.result?.error) throw Error(r.result.error);
  if (r.status !== "completed") throw Error(r.status);
  return { id: j.sessionId, result: r.result };
}
try {
  for (const agent of ["codex", "kimi", "claude"] as const) {
    const p = catalog.profiles.find(
      (p) => p.agent === agent && !p.configDir && p.authMode === "subscription",
    );
    if (!p) {
      results.push({ agent, error: "No host subscription profile" });
      continue;
    }
    const path = resolve("artifacts/protocol-workspace", agent);
    mkdirSync(path, { recursive: true });
    const w = await c.request("/workspaces", "POST", {
      nodeId: p.nodeId,
      label: `协议自检 ${agent}`,
      path,
    });
    const s = await c.create({
      title: `原生控制复核 · ${agent}`,
      agent,
      profileId: p.id,
      workspaceId: w.id,
    });
    created.push(s.id);
    try {
      const catalogResult = await op(s.id, "catalog");
      await c.send(
        s.id,
        "Reply exactly DAISY_NATIVE_OK. Do not use tools or access files.",
      );
      const first = await idle(s.id);
      const reply = first.items
        .filter((i) => i.kind === "assistant")
        .map((i) => i.text)
        .join("");
      if (
        first.session.status !== "idle" ||
        !reply.includes("DAISY_NATIVE_OK")
      )
        throw Error(
          first.items
            .filter((i) => i.kind === "notice")
            .map((i) => i.text)
            .join("\n") || "No expected reply",
        );
      const fork = await op(s.id, "fork");
      const forked = await c.snapshot(fork.id);
      if (
        !forked.session.nativeId ||
        forked.session.nativeId === first.session.nativeId
      )
        throw Error("Fork did not change native ID");
      let rewind: any = "not available in ACP";
      if (agent !== "kimi")
        rewind = (await op(fork.id, "rewind", { count: 1 })).result;
      results.push({
        agent,
        ok: true,
        modelCount: catalogResult.result.models?.length,
        reply,
        nativeId: first.session.nativeId,
        forkNativeId: forked.session.nativeId,
        rewind,
      });
      console.log(
        agent,
        "reply/fork",
        agent === "kimi" ? "" : "rewind",
        "passed",
      );
    } catch (e: any) {
      results.push({ agent, ok: false, error: e.message.slice(0, 2000) });
      console.log(agent, e.message.slice(0, 1000));
    }
  }
} finally {
  for (const id of created) {
    await c.cancel(id).catch(() => {});
    await delay(150);
    await c
      .request(`/sessions/${id}`, "PATCH", { archived: true })
      .catch(() => {});
  }
  writeFileSync(
    "artifacts/native-controls-real.json",
    JSON.stringify(results, null, 2),
  );
}
