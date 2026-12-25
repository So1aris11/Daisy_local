import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findOnPath,
  resolveCommand,
} from "../packages/daisy/src/platform/windows/cmdline.ts";
import {
  modelChoices,
  nativeModels,
} from "../packages/contracts/src/model-options.ts";
import { prepareDshProfile } from "../packages/daisy/src/harness/dsh-profile.ts";
import { checkHarness } from "../packages/daisy/src/harness/compatibility.ts";

test("startup checks probe feature entry points without launching sessions or recording configuration", async () => {
  const args: string[][] = [];
  const probe = async (a: string[]) => {
    args.push(a);
    return "name: '@deepseek-ai/dsh-acp'\nname: '@daisy-ai/dsh-bridge'\nprivate: private-data\n";
  };
  const result = await checkHarness(
    "deepseek",
    "0.3.0",
    probe,
    () => "daisy-local",
  );
  assert.deepEqual(result.missing, ["auto", "compact"]);
  assert.deepEqual(args, [["--profile", "daisy-local", "--dump-config"]]);
  assert.ok(!JSON.stringify(result).includes("private-data"));
  assert.deepEqual(
    (
      await checkHarness("kimi", "2", async (a) =>
        a[0] === "acp" ? "kimi acp" : "--json",
      )
    ).missing,
    ["kap"],
  );
  assert.deepEqual(
    (
      await checkHarness("codex", "1", async () => {
        throw Error("offline");
      })
    ).missing,
    ["app-server"],
  );
  assert.deepEqual(
    (await checkHarness("codex", "1", async () => "codex app-server --stdio"))
      .missing,
    [],
  );
});

test("Windows Store Codex moves after an update without breaking a pinned path or path precedence", () => {
  const root = "C:\\Program Files\\WindowsApps";
  const pkg = (ver: string) => "OpenAI.Codex_" + ver + "_x64__2p2nqsd0c76g0";
  const exe = (ver: string) =>
    root + "\\" + pkg(ver) + "\\app\\resources\\codex.exe";
  let files = new Set([exe("26.10.1.0"), exe("26.9.4.0")]);
  const env = {
    ProgramFiles: "C:\\Program Files",
    PATH: "D:\\tools",
    PATHEXT: ".EXE",
  };
  const fs = {
    isFile: (p: string) => files.has(p),
    read: () => "",
    codexPackages: () => [
      pkg("26.9.4.0"),
      pkg("26.10.1.0"),
      pkg("27.1.1.0"),
      "OpenAI.Codex_99.1.1.1_x64__other",
      "..\\fake",
    ],
  };
  assert.equal(
    resolveCommand(exe("26.8.3.0"), ["app-server"], env, fs)?.file,
    exe("26.10.1.0"),
  );
  assert.equal(findOnPath("codex", env, fs), exe("26.10.1.0"));
  assert.equal(findOnPath(exe("26.9.4.0"), env, fs), exe("26.9.4.0"));
  files.add("D:\\tools\\codex.exe");
  assert.equal(findOnPath("codex", env, fs), "D:\\tools\\codex.exe");
  for (const name of [
    "C:\\custom\\codex.exe",
    "D:\\untrusted\\" + pkg("26.8.3.0") + "\\app\\resources\\codex.exe",
    "kimi",
    "codex-other",
  ])
    assert.equal(findOnPath(name, env, fs), null);
  assert.equal(
    findOnPath(exe("26.8.3.0"), env, { ...fs, codexPackages: () => [] }),
    null,
  );
});

test("DSH 0.3 picks the shipped auto-review plugin and preserves the user's old profile", () => {
  const home = mkdtempSync(join(tmpdir(), "daisy-profile-upgrade-"));
  const dir = join(home, "profiles", "daisy");
  const plugin = "@deepseek-ai/dsh-experimental-auto-review";
  const original = {
    private: true,
    name: "dsh-profile-daisy",
    dependencies: {
      "@daisy-ai/dsh-bridge": "link:/old",
      [plugin]: "0.2.2-rc.5",
    },
    dsh: {
      profile: {
        bundles: [
          "@deepseek-ai/dsh-base",
          "@deepseek-ai/dsh-acp-app",
          "@daisy-ai/dsh-bridge",
          plugin,
        ],
      },
    },
  };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(original));
    writeFileSync(join(dir, "cordis.patch.yml"), "# preserved\n[]\n");
    assert.equal(prepareDshProfile("0.2.2-rc.5", home), "daisy");
    const name = prepareDshProfile("0.3.0-rc.4", home);
    assert.notEqual(name, "daisy");
    assert.equal(prepareDshProfile("0.3.0-rc.4", home), name);
    const active = join(home, "profiles", name);
    const manifest = JSON.parse(
      readFileSync(join(active, "package.json"), "utf8"),
    );
    assert.deepEqual(manifest.dsh, original.dsh);
    assert.equal(manifest.dependencies?.[plugin], undefined);
    assert.ok(
      existsSync(
        join(active, "node_modules/@daisy-ai/dsh-bridge/lib/index.js"),
      ),
    );
    assert.equal(
      readFileSync(join(active, "cordis.patch.yml"), "utf8"),
      "# preserved\n[]\n",
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
      original,
    );
    assert.equal(existsSync(join(home, "sessions")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("DSH choices use native effort values, grouped model identifiers and the catalog when available", () => {
  const value = '["deepseek-official","deepseek-v4-flash"]';
  const modelGroup = {
    group: "deepseek-official",
    name: "DeepSeek",
    options: [{ value, name: "Flash" }],
  };
  assert.deepEqual(
    nativeModels("deepseek", [modelGroup]).map((m) => m.value),
    [value],
  );
  assert.deepEqual(
    modelChoices("deepseek").efforts.map((e) => e.value),
    ["", "off", "low", "high", "max"],
  );
  assert.deepEqual(
    modelChoices("deepseek", {
      configOptions: [
        {
          id: "reasoning_effort",
          category: "thought_level",
          options: [{ value: "off" }, { value: "high" }],
        },
      ],
    }).efforts.map((e) => e.value),
    ["", "off", "high"],
  );
});
