import { readFileSync, writeFileSync } from "node:fs";
import { ownerClient } from "./local-daisy.ts";
const c = await ownerClient();
const cat = await c.catalog(),
  p = cat.profiles.find((x) => x.agent === "kimi")!,
  w = cat.workspaces.find((x) => x.nodeId === p.nodeId)!;
const s = await c.create({
  agent: "kimi",
  profileId: p.id,
  workspaceId: w.id,
  title: "验收 · Kimi 工具审批",
});
await c.send(
  s.id,
  "Run pwd with your Bash tool. You must execute the tool, do not merely describe running it. Report its output. Do not do anything else.",
);
const start = Date.now(),
  decisions: any[] = [];
let snap;
while (Date.now() - start < 120000) {
  await new Promise((r) => setTimeout(r, 1000));
  snap = await c.snapshot(s.id);
  for (const a of snap.approvals.filter((x) => x.status === "pending")) {
    const allowed = /\bpwd\b/.test(JSON.stringify(a.input));
    const option = a.options.find((o) =>
      allowed
        ? /approve_once|allow_once|accept|allow/i.test(o.id)
        : /reject|deny/i.test(o.id),
    );
    if (option) {
      await c.approve(s.id, a.id, option.id);
      decisions.push({ title: a.title, option: option.id });
    }
  }
  if (!["queued", "running", "waiting"].includes(snap.session.status)) break;
}
if (snap && ["queued", "running", "waiting"].includes(snap.session.status))
  await c.cancel(s.id);
const result = {
  agent: "kimi",
  status: snap?.session.status,
  decisions,
  items: snap?.items
    .filter(
      (i) => i.kind === "tool" || i.kind === "assistant" || i.kind === "notice",
    )
    .map((i) => ({ kind: i.kind, name: i.name, text: i.text.slice(0, 1800) })),
};
console.log(JSON.stringify(result));
writeFileSync(".data/real-kimi-tool.json", JSON.stringify(result, null, 2));
await c.request(`/sessions/${s.id}`, "PATCH", { archived: true });
