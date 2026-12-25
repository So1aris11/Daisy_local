import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveSpawn } from "../platform/spawn.ts";
import { activateDshProfile } from "./dsh-profile.ts";

type Probe = (args: string[]) => Promise<string>;
export interface Compatibility {
  goals?: boolean;
  checked: string[];
  missing: string[];
}

// Only inspect local help or the composed DSH profile. Never log stdout:
// the profile can include provider settings. No sessions or prompts here.
export async function checkHarness(
  agent: string,
  version: string,
  probe: Probe,
  prepare = activateDshProfile,
): Promise<Compatibility> {
  const checked: string[] = [],
    missing: string[] = [];
  const record = (k: string, ok: boolean) => {
    checked.push(k);
    if (!ok) missing.push(k);
  };
  const inspect = async (args: string[]) => {
    try {
      return await probe(args);
    } catch {
      return "";
    }
  };
  if (agent === "codex") {
    record(
      "app-server",
      /\bapp-server\b/i.test(await inspect(["app-server", "--help"])),
    );
    const goals = /^\s*goals\s+\S+\s+true\s*$/im.test(await inspect(["features", "list"]));
    return {checked, missing, goals: goals && !missing.length};
  } else if (agent === "kimi") {
    const [acp, web] = await Promise.all([
      inspect(["acp", "--help"]),
      inspect(["web", "--help"]),
    ]);
    record("acp", /\bacp\b/i.test(acp));
    record("kap", web.includes("--no-open") && web.includes("--json"));
  } else if (agent === "deepseek") {
    let profile = "daisy";
    try {
      profile = prepare(version);
    } catch {
      record("profile", false);
    }
    const config = await inspect(["--profile", profile, "--dump-config"]);
    const plugins = new Set(
      Array.from(
        config.matchAll(
          /^\s*(?:-\s*)?name:\s*['"]?([@a-z0-9_./-]+)['"]?\s*$/gim,
        ),
        (m) => m[1],
      ),
    );
    record("acp", plugins.has("@deepseek-ai/dsh-acp"));
    record(
      "bridge",
      /^[ \t]*-\s*id:\s*['"]?daisy-bridge['"]?\s*$/m.test(config) ||
        plugins.has("@daisy-ai/dsh-bridge"),
    );
    record(
      "auto",
      plugins.has("@deepseek-ai/dsh-experimental-auto-review") &&
        plugins.has("@deepseek-ai/dsh-permission-presets"),
    );
    record("compact", plugins.has("@deepseek-ai/dsh-compaction-basic"));
  }
  return { checked, missing };
}

export async function probeHarness(
  agent: string,
  bin: string,
  version: string,
) {
  return checkHarness(agent, version, async (args) => {
    const { stdout, stderr } = await promisify(execFile)(
      ...resolveSpawn(bin, args),
      {
        timeout: 6000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, DSH_TELEMETRY_DISABLED: "1" },
      },
    );
    return stdout || stderr;
  });
}
