import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import vm from "node:vm";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const esbuild = createRequire(import.meta.url)("esbuild");
const built = await esbuild.build({
  absWorkingDir: root,
  stdin: {
    contents: `
      import { themePreset, THEME_PRESETS } from "./packages/ui/src/theme-presets.ts";
      const dark = themePreset("black-orange");
      console.log(JSON.stringify({ presets: THEME_PRESETS, dark, daylightKeys: Object.keys(themePreset("daylight").colors) }));
    `,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  alias: { "react-native": "react-native-web" },
  resolveExtensions: [".web.tsx", ".web.ts", ".tsx", ".ts", ".js"],
  logLevel: "error",
});
const code = built.outputFiles[0]!.text;
let dark: any;
const log = console.log;
try {
  console.log = (value) => {
    dark = JSON.parse(value);
  };
  vm.runInThisContext(code);
} finally {
  console.log = log;
}

test("theme presets preserve daylight and provide every color for black-orange", () => {
  assert.deepEqual(dark.presets, ["daylight", "black-orange"]);
  assert.equal(dark.dark.colors.bg, "#0d0f10");
  assert.equal(dark.dark.colors.paper, "#141617");
  assert.equal(dark.dark.colors.paper, dark.dark.colors.sidebar);
  assert.equal(dark.dark.colors.accent, "#f28c38");
  assert.equal(dark.dark.colors.ink, "#f2ede7");
  assert.deepEqual(
    Object.keys(dark.dark.colors).sort(),
    dark.daylightKeys.sort(),
  );
  assert.ok(dark.dark.agents.kimi);
  assert.ok(dark.dark.agents.deepseek);
});
