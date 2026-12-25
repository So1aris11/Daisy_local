/**
 * P6-09: every file under examples/ is checked against Daisy's own code —
 * no network, no real harness, no real domain:
 *
 * - acp-harness: the JSON file through the real loader (`acpHarnessFromJson`,
 *   and a child process started with `DAISY_ACP_HARNESSES` pointing at it);
 * - plugin-hello: loaded by name through the plugin seam's own loader.
 *
 * The removed remote examples (A2A client, relay, `daisy-mcp`) are gone with
 * the remote systems. The local-only orchestrator MCP is built in and needs
 * no example.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { acpHarnessFromJson } from "../packages/contracts/src/acp-harnesses.ts";
import { createApp } from "../packages/daisy/src/app.ts";
import {
  activateRunnerPlugins,
  loadRunnerPlugins,
  pluginEnvKeys,
  pluginSelection,
  pluginSessionEnv,
} from "../packages/daisy/src/plugins/runner.ts";
import { loadServerPlugins } from "../packages/daisy/src/plugins/server.ts";
import { kindInLanguage } from "../packages/contracts/src/notifications.ts";
import { translator } from "../packages/contracts/src/i18n.ts";
import { loadPacks } from "../packages/contracts/src/i18n-node.ts";

const root = resolve(import.meta.dirname, "..");
const EX = join(root, "examples");
const scratch = mkdtempSync(join(tmpdir(), "daisy-examples-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("examples: every directory has a README; no real domain, address or credential anywhere", () => {
  const dirs = readdirSync(EX).filter((n) => statSync(join(EX, n)).isDirectory());
  assert.deepEqual(dirs.sort(), ["acp-harness", "plugin-hello"]);
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(EX);
  for (const d of dirs) assert.ok(files.includes(join(EX, d, "README.md")), d);
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    // Host names: only the reserved example domains (and the few public ones a reader needs).
    for (const m of text.matchAll(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|cn|ai)\b/gi)) {
      const host = m[0].toLowerCase();
      assert.ok(
        /(^|\.)example\.(com|net)$/.test(host) || host === "github.com" || /^[\w-]+\.(ts|md|json|mjs|js)$/.test(host),
        `${f}: ${host}`,
      );
    }
    for (const m of text.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g))
      assert.ok(/^(203\.0\.113\.|127\.|0\.0\.0\.0)/.test(m[0]), `${f}: ${m[0]}`);
    assert.doesNotMatch(text, /BEGIN [A-Z ]*PRIVATE KEY|"d"\s*:\s*"[A-Za-z0-9_-]{20,}"|sk-[A-Za-z0-9]{10,}/, f);
  }
});

// ── acp-harness ─────────────────────────────────────────────────────────

test("acp-harness: the example file loads through DAISY_ACP_HARNESSES — a new agent value, its command, its name", () => {
  const file = join(EX, "acp-harness", "acp-harnesses.json");
  const list = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(Array.isArray(list) && list.length >= 1);
  for (const x of list) {
    const h = acpHarnessFromJson(x);
    assert.equal(h.id, x.id);
    assert.equal(h.launch.command, x.launch.command);
  }
  // The real path: a process whose environment names the file.
  const probe = `
    const m = await import(${JSON.stringify(pathToFileURL(join(root, "packages/contracts/src/acp-harnesses.ts")).href)});
    const s = await import(${JSON.stringify(pathToFileURL(join(root, "packages/contracts/src/session.ts")).href)});
    const h = m.acpHarness("gemini");
    console.log(JSON.stringify({ agents: m.AGENT_IDS, parsed: s.AgentSchema.parse("gemini"), name: m.agentName("gemini"),
      command: m.agentCommand("gemini", {}), args: h.launch.args, tier: h.tier, readOnly: m.readOnlySupport("gemini") }));`;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probe], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DAISY_ACP_HARNESSES: file },
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
  assert.deepEqual(out.agents.slice(-1), ["gemini"]);
  assert.equal(out.parsed, "gemini");
  assert.equal(out.name, "Gemini CLI");
  assert.equal(out.command, "gemini");
  assert.deepEqual(out.args, ["--experimental-acp"]);
  assert.equal(out.tier, "experimental");
  // No modes declared: no read-only, takes no 「问」 (the README says so).
  assert.equal(out.readOnly, "none");
  const readme = readFileSync(join(EX, "acp-harness", "README.md"), "utf8");
  assert.match(readme, /DAISY_ACP_HARNESSES=/);
  // P6-11: the way that also reaches a Daisy started at boot.
  assert.match(readme, /"acpHarnesses": "acp-harnesses\.json"/);
  assert.match(readme, /profile create --agent gemini --auth-mode subscription/);
});

// ── plugin-hello ────────────────────────────────────────────────────────

test("plugin-hello: loaded by name through the seam (as if installed as @daisy-ai/example-hello) — both halves, the env it adds, a Daisy that starts with it", async () => {
  const PKG = "@daisy-ai/example-hello";
  const pkgJson = JSON.parse(readFileSync(join(EX, "plugin-hello", "package.json"), "utf8"));
  assert.equal(pkgJson.name, PKG);
  // Installed the way its README says (a link in the checkout's
  // node_modules): P6-16 review L1 — Daisy takes a plugin only from where it
  // is installed, so a resolve hook alone is not "installed" any more.
  const link = join(EX, "..", "node_modules", "@daisy-ai", "example-hello");
  let made = false;
  try {
    lstatSync(link);
  } catch {
    if (process.platform === "win32") symlinkSync(join(EX, "plugin-hello"), link, "junction");
    else symlinkSync(join("..", "..", "examples", "plugin-hello"), link, "dir");
    made = true;
  }
  after(() => {
    if (made) rmSync(link, { force: true });
  });
  assert.deepEqual([...pluginSelection(["example-hello"]).keys()], ["example-hello"]);
  const server = await loadServerPlugins(["example-hello"], { store: {} as any });
  assert.deepEqual(server.names, ["example-hello"]);
  // P6-28: its notification kind, declared in English and Chinese, said in the reader's language.
  const hello = server.notificationKinds.find((k) => k.id === "hello_ping")!;
  const say = (lang: string) => kindInLanguage(hello, translator(loadPacks().packs, lang));
  assert.deepEqual(say("en"), { id: "hello_ping", label: "Greeting", hint: "The example plugin's greeting" });
  assert.deepEqual(say("zh-CN"), { id: "hello_ping", label: "问候", hint: "例子插件的问候" });
  const list = await loadRunnerPlugins(new Map([["example-hello", { greeting: "你好" }]]), {
    api: async () => ({}),
    stateRoot: scratch,
    stateKey: "k",
    user: "me",
    log: () => {},
  });
  const off = activateRunnerPlugins(list);
  try {
    assert.deepEqual(pluginSessionEnv({ id: "s-1", agent: "codex" }), {
      HELLO_SESSION: "s-1",
      HELLO_AGENT: "codex",
      HELLO_GREETING: "你好",
    });
    assert.deepEqual(pluginEnvKeys().sort(), ["HELLO_AGENT", "HELLO_GREETING", "HELLO_SESSION"]);
  } finally {
    off();
  }
  const dir = mkdtempSync(join(scratch, "plugin-"));
  const ctx = await createApp({ pinGate: false, dataDir: dir, bootstrap: false, plugins: ["example-hello"] });
  await ctx.app.close();
});
