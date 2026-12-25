// Real-CLI probe of Daisy's own adapters: start the installed
// Claude Code / Codex the way an idle restart does (LiveAgent.warm), with an
// identity threshold, and print the context item the adapter reports.
// No tokens: scratch HOME / CLAUDE_CONFIG_DIR / CODEX_HOME, dummy API keys,
// an unreachable base URL, no message sent.
//   node --import tsx scripts/probe-autocompact-adapter.ts
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAgent } from "../packages/daisy/src/harness/claude.ts";
import { codexAgent } from "../packages/daisy/src/harness/codex.ts";
import type { LiveHooks } from "../packages/daisy/src/harness/shared.ts";

const root = mkdtempSync(join(tmpdir(), "daisy-probe-adapter-"));
const work = join(root, "work");
mkdirSync(work);
const keep = { PATH: process.env.PATH };
for (const k of Object.keys(process.env)) delete process.env[k];
Object.assign(process.env, keep, {
  HOME: join(root, "home"),
  LANG: "C.UTF-8",
  DISABLE_TELEMETRY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  OPENAI_API_KEY: "sk-probe-dummy-key-not-real",
  OPENAI_BASE_URL: "http://127.0.0.1:9",
  // Inherited by the Runner: Daisy's setting must win over it.
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000",
});

async function probe(agent: "claude" | "codex", tokens: number | null) {
  const items: any[] = [];
  const hooks: LiveHooks = {
    wake: () => {},
    emit: (type, data) => type === "item" && items.push(data),
    changed: () => {},
    closed: () => {},
  };
  const configDir = join(root, `${agent}-${tokens ?? "default"}`);
  mkdirSync(configDir);
  const job: any = {
    id: "probe-job",
    session: { id: "probe-session", agent, nativeId: null, task: null },
    profile: {
      id: `probe-${agent}`,
      label: "probe",
      agent,
      authMode: "apiKey",
      apiKey: "sk-ant-probe-dummy-key-not-real",
      baseUrl: "http://127.0.0.1:9",
      configDir,
      model: "",
      autoCompactTokens: tokens,
    },
    attachments: [],
    text: "",
  };
  const make = agent === "claude" ? claudeAgent : codexAgent;
  const a = make(job, work, hooks, true);
  try {
    await Promise.race([
      a.warm!(),
      new Promise((_, no) => setTimeout(() => no(Error("timeout")), 30000)),
    ]);
    const ctx = items.filter((i) => i.id === "probe-job:context").at(-1);
    return { agent, tokens, context: ctx?.input ?? null };
  } catch (e: any) {
    return { agent, tokens, error: e.message };
  } finally {
    a.stop();
    await a.stopped?.();
  }
}
const out = [
  await probe("claude", 200_000),
  await probe("claude", null),
  await probe("codex", 180_000),
  await probe("codex", null),
];
rmSync(root, { recursive: true, force: true });
for (const r of out)
  console.log(
    `${r.agent} ${String(r.tokens).padEnd(7)} ${
      "error" in r
        ? `ERROR ${r.error}`
        : !r.context && r.agent === "codex"
          ? "started; no context item yet (Codex reports how full the thread is, and so the limit, with its first usage update — see probe-autocompact.mjs for the read-back)"
          : JSON.stringify({
              used: r.context?.used,
              threshold: r.context && {
                tokens: r.context.threshold.tokens,
                window: r.context.threshold.window,
                source: r.context.threshold.source,
                origin: r.context.threshold.origin,
                applied: r.context.threshold.applied,
                native: r.context.threshold.native,
                reason: r.context.threshold.reason,
              },
            })
    }`,
  );
