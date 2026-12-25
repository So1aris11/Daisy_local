import { readFileSync, writeFileSync } from "node:fs";
import { ownerClient } from "./local-daisy.ts";
const c = await ownerClient();
const previous = JSON.parse(readFileSync(".data/real-smoke.json", "utf8"));
const results: any[] = [];
for (const prior of previous.filter((x: any) => x.status === "idle")) {
  await c.request(`/sessions/${prior.sessionId}`, "PATCH", { archived: false });
  await c.send(
    prior.sessionId,
    "Continue this same conversation. Use the shell tool to run ONLY pwd (read-only), then tell me the exact token I asked you to output in the previous turn. Do not read or change any files.",
  );
  let snapshot;
  const approvals: any[] = [],
    start = Date.now();
  while (Date.now() - start < 120000) {
    await new Promise((r) => setTimeout(r, 1000));
    snapshot = await c.snapshot(prior.sessionId);
    for (const a of snapshot.approvals.filter((x) => x.status === "pending")) {
      approvals.push({ title: a.title, input: a.input });
      const input = JSON.stringify(a.input);
      const allowed =
        /\bpwd\b/.test(input) && !/(curl|wget|rm |write_file)/.test(input);
      const option = a.options.find((o) =>
        allowed
          ? /allow|accept/i.test(o.id + " " + o.label)
          : /deny|decline|reject/i.test(o.id + " " + o.label),
      );
      if (option) await c.approve(prior.sessionId, a.id, option.id);
    }
    if (!["queued", "running", "waiting"].includes(snapshot.session.status))
      break;
  }
  if (
    snapshot &&
    ["queued", "running", "waiting"].includes(snapshot.session.status)
  ) {
    await c.cancel(prior.sessionId);
  }
  const result = {
    agent: prior.agent,
    status: snapshot?.session.status,
    sameNativeId: snapshot?.session.nativeId === prior.nativeId,
    approvals,
    items: snapshot?.items
      .filter((i) => i.kind !== "user")
      .map((i) => ({
        kind: i.kind,
        name: i.name,
        text: i.text.slice(0, 1500),
      })),
  };
  results.push(result);
  console.log(JSON.stringify(result));
  await c.request(`/sessions/${prior.sessionId}`, "PATCH", { archived: true });
}
writeFileSync(".data/real-resume.json", JSON.stringify(results, null, 2));
