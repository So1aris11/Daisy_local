#!/usr/bin/env node
// Real-CLI probe for the auto-compact threshold: what the
// installed Claude Code / Codex report for each way the threshold can be
// set. Spends no tokens: a scratch HOME / CLAUDE_CONFIG_DIR / CODEX_HOME, a
// dummy API key and an unreachable base URL; no message is ever sent —
// only control requests the CLI answers locally (initialize,
// get_context_usage, get_settings, get_usage; Codex initialize + config/read).
// Re-run after upgrading a CLI:  node scripts/probe-autocompact.mjs [--json]
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const json = process.argv.includes("--json");
const root = mkdtempSync(join(tmpdir(), "daisy-probe-autocompact-"));
const UNREACHABLE = "http://127.0.0.1:9";

function baseEnv(extra = {}) {
  // Nothing from the caller's environment but PATH: no real credentials,
  // no Claude Code / host platform session markers.
  return {
    PATH: process.env.PATH,
    HOME: join(root, "home"),
    LANG: "C.UTF-8",
    DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ...extra,
  };
}

/** One Claude Code process: initialize, then the given control requests. */
function claude(name, args, env, requests) {
  const config = join(root, `claude-${name}`);
  mkdirSync(config, { recursive: true });
  if (env.__settings) {
    writeFileSync(
      join(config, "settings.json"),
      JSON.stringify(env.__settings),
    );
    delete env.__settings;
  }
  const cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(
      process.env.DAISY_CLAUDE_BIN || "claude",
      [
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--session-id",
        randomUUID(),
        ...args,
      ],
      {
        cwd,
        env: baseEnv({
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_API_KEY: "sk-ant-probe-dummy-key-not-real",
          ANTHROPIC_BASE_URL: UNREACHABLE,
          ...env,
        }),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let buf = "",
      stderr = "";
    const waiting = new Map();
    const out = { case: name, args, answers: {} };
    const timer = setTimeout(() => finish("timeout"), 20000);
    function finish(error) {
      clearTimeout(timer);
      if (error) out.error = error;
      if (stderr.trim()) out.stderr = stderr.trim().slice(0, 400);
      child.kill("SIGKILL");
      resolve(out);
    }
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code) => {
      if (!waiting.size) return;
      out.exitCode = code;
      finish(`exited ${code}`);
    });
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.type !== "control_response") continue;
        const id = m.response?.request_id,
          w = waiting.get(id);
        if (!w) continue;
        waiting.delete(id);
        w(m.response);
      }
    });
    const ask = (request) =>
      new Promise((ok) => {
        const id = randomUUID();
        waiting.set(id, ok);
        child.stdin.write(
          JSON.stringify({ type: "control_request", request_id: id, request }) +
            "\n",
        );
      });
    (async () => {
      const init = await ask({ subtype: "initialize", hooks: {} });
      if (init.subtype === "error") return finish(`initialize: ${init.error}`);
      for (const r of requests) {
        const a = await ask(r);
        out.answers[r.subtype] =
          a.subtype === "error" ? { error: a.error } : a.response;
      }
      finish();
    })();
  });
}

const pick = (r) => {
  const u = r.answers.get_context_usage;
  if (!u || u.error) return u;
  return {
    model: u.model,
    maxTokens: u.maxTokens,
    rawMaxTokens: u.rawMaxTokens,
    autoCompactThreshold: u.autoCompactThreshold ?? null,
    isAutoCompactEnabled: u.isAutoCompactEnabled,
    autocompactSource: u.autocompactSource,
    totalTokens: u.totalTokens,
  };
};

const usage = { subtype: "get_context_usage", detail: "summary" };
const cases = [
  ["default", [], {}],
  ["window-200k", ["--autocompact", "200000"], {}],
  ["window-400k", ["--autocompact", "400000"], {}],
  ["window-200k-suffix", ["--autocompact", "200k"], {}],
  ["window-min-100k", ["--autocompact", "100000"], {}],
  ["window-max-1m", ["--autocompact", "1000000"], {}],
  ["below-range-99999", ["--autocompact", "99999"], {}],
  ["above-range-1000001", ["--autocompact", "1000001"], {}],
  ["haiku-default", ["--model", "haiku"], {}],
  ["haiku-window-150k", ["--model", "haiku", "--autocompact", "150000"], {}],
  [
    "process-env-wins",
    ["--autocompact", "200000"],
    { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" },
  ],
  [
    "settings-env-vs-flag",
    ["--autocompact", "200000"],
    { __settings: { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" } } },
  ],
  [
    "settings-window-vs-flag",
    ["--autocompact", "200000"],
    { __settings: { autoCompactWindow: 300000 } },
  ],
  [
    "pct-override",
    ["--autocompact", "200000"],
    { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" },
  ],
  ["disabled-env", ["--autocompact", "200000"], { DISABLE_AUTO_COMPACT: "1" }],
  [
    "disabled-settings",
    ["--autocompact", "200000"],
    { __settings: { autoCompactEnabled: false } },
  ],
];

const results = [];
for (const [name, args, env] of cases) {
  const r = await claude(name, args, { ...env }, [usage]);
  results.push({ ...r, summary: pick(r) });
}
// Plan quota on an API-key identity (no claude.ai login): expected
// rate_limits_available false, answered without a request.
const quota = await claude("get-usage-api-key", [], {}, [
  { subtype: "get_usage", skip_behaviors: true },
]);
const q = quota.answers.get_usage;
results.push({
  ...quota,
  answers: undefined,
  summary:
    q && !q.error
      ? {
          subscription_type: q.subscription_type ?? null,
          rate_limits_available: q.rate_limits_available,
          rate_limits: q.rate_limits ?? null,
          keys: Object.keys(q),
        }
      : q,
});

// Codex app-server: the configured model_auto_compact_token_limit read back.
async function codex(name, args) {
  const home = join(root, `codex-${name}`);
  mkdirSync(home, { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(
      process.env.DAISY_CODEX_BIN || "codex",
      ["app-server", ...args],
      {
        cwd: join(root, "work"),
        env: baseEnv({
          CODEX_HOME: home,
          OPENAI_API_KEY: "sk-probe-dummy-key-not-real",
          OPENAI_BASE_URL: UNREACHABLE,
        }),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let buf = "",
      n = 0;
    const waiting = new Map();
    const out = { case: `codex-${name}`, args };
    const timer = setTimeout(() => done("timeout"), 20000);
    function done(error) {
      clearTimeout(timer);
      if (error) out.error = error;
      child.kill("SIGKILL");
      resolve(out);
    }
    child.on("error", (e) => done(e.message));
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        const w = m.id !== undefined && !m.method && waiting.get(m.id);
        if (w) {
          waiting.delete(m.id);
          w(m);
        }
      }
    });
    const ask = (method, params) =>
      new Promise((ok) => {
        const id = ++n;
        waiting.set(id, ok);
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      });
    (async () => {
      const init = await ask("initialize", {
        clientInfo: { name: "daisy_probe", title: "probe", version: "0" },
        capabilities: { experimentalApi: true },
      });
      if (init.error) return done(`initialize: ${init.error.message}`);
      child.stdin.write(
        JSON.stringify({ method: "initialized", params: {} }) + "\n",
      );
      const r = await ask("config/read", { includeLayers: true });
      if (r.error) return done(`config/read: ${r.error.message}`);
      const c = r.result?.config || {};
      out.summary = {
        model_auto_compact_token_limit:
          c.model_auto_compact_token_limit ?? null,
        model_auto_compact_token_limit_scope:
          c.model_auto_compact_token_limit_scope ?? null,
        model_context_window: c.model_context_window ?? null,
        origin: r.result?.origins?.model_auto_compact_token_limit ?? null,
      };
      done();
    })();
  });
}
results.push(await codex("default", []));
results.push(
  await codex("limit-180000", [
    "-c",
    "model_auto_compact_token_limit=180000",
    "-c",
    'model_auto_compact_token_limit_scope="total"',
  ]),
);

rmSync(root, { recursive: true, force: true });
if (json) console.log(JSON.stringify(results, null, 2));
else
  for (const r of results)
    console.log(
      `${r.case.padEnd(26)} ${r.error ? `ERROR ${r.error}${r.stderr ? " · " + r.stderr.split("\n")[0] : ""}` : JSON.stringify(r.summary)}`,
    );
