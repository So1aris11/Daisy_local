import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

test("agent reports have identity-only, summary and full-report views in both languages", async () => {
  const root = resolve(import.meta.dirname, "..");
  const dir = mkdtempSync(join(tmpdir(), "daisy-report-ui-"));
  const file = join(dir, "view.cjs");
  try {
    await createRequire(import.meta.url)("esbuild").build({
      absWorkingDir: root,
      entryPoints: ["tests/fixtures/agent-report-ui.tsx"],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: file,
      alias: {
        "react-native": "react-native-web",
        "@daisy-ai/contracts": join(root, "packages/contracts/src/index.ts"),
        "@daisy-ai/client": join(root, "packages/client/src/index.ts"),
      },
      resolveExtensions: [
        ".web.tsx",
        ".web.ts",
        ".web.js",
        ".tsx",
        ".ts",
        ".js",
      ],
      define: { "process.env.NODE_ENV": '"production"', __DEV__: "false" },
      jsx: "automatic",
      loader: { ".js": "jsx", ".png": "dataurl", ".ttf": "dataurl" },
      logLevel: "error",
    });
    const result = JSON.parse(
      execFileSync(process.execPath, [file], { maxBuffer: 8 << 20 }).toString(),
    );
    for (const lang of ["en", "zh-CN"]) {
      const [collapsed, summary, full, initial] = result[lang];
      for (const html of [collapsed, summary, full, initial]) {
        assert.match(html, /ui-worker/);
        assert.match(html, /GPT/);
        assert.doesNotMatch(html, /INTERNAL MODEL INSTRUCTIONS|edit-message/);
      }
      assert.doesNotMatch(
        collapsed,
        /SUMMARY TEXT|Report task|COMPLETE EVIDENCE|chat\.tsx/,
      );
      assert.doesNotMatch(initial, /SUMMARY TEXT|COMPLETE EVIDENCE/);
      assert.match(summary, /SUMMARY TEXT/);
      assert.doesNotMatch(summary, /COMPLETE EVIDENCE|chat\.tsx/);
      assert.match(full, /SUMMARY TEXT/);
      assert.match(full, /COMPLETE EVIDENCE/);
      assert.match(full, /chat\.tsx/);
      assert.match(collapsed, /aria-expanded="false"/);
      assert.match(summary, /aria-expanded="true"/);
      assert.match(full, /aria-expanded="true"/);
    }
    assert.match(result["zh-CN"][0], /展开摘要/);
    assert.match(result["zh-CN"][1], /展开报告/);
    assert.match(result["zh-CN"][2], /收起报告/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
