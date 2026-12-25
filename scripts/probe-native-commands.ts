import { runOperation } from "../packages/daisy/src/turns/operations.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const cwd = resolve("artifacts/protocol-workspace");
mkdirSync(cwd, { recursive: true });
const results: any[] = [];
for (const agent of ["codex", "claude", "kimi"]) {
  const rt: any = {
    cwd,
    managedIdentity: false,
    job: {
      id: "probe",
      session: { agent },
      profile: { authMode: "subscription" },
      operation: { name: "catalog" },
    },
    signal: AbortSignal.timeout(60000),
    emit: () => {},
    flush: async () => {},
    approve: async () => ({ optionId: "deny" }),
  };
  try {
    const r = await runOperation(rt);
    const result = {
      agent,
      ok: true,
      modelCount: r.models?.length,
      commands: r.commands?.map((c: any) => c.name),
      modes: r.modes,
      configOptions: r.configOptions,
    };
    results.push(result);
    console.log(JSON.stringify(result));
  } catch (e: any) {
    results.push({ agent, ok: false, error: e.message.slice(0, 1000) });
    console.log(agent, e.message.slice(0, 1000));
  }
}
writeFileSync(
  "artifacts/native-command-probe.json",
  JSON.stringify(results, null, 2),
);
