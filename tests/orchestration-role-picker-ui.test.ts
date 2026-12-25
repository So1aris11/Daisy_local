import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { uiMessages } from "./ui-pack.ts";

test("the rendered role picker offers Codex as a selectable main, worker and reviewer", async () => {
  const root = resolve(import.meta.dirname, "..");
  const dir = mkdtempSync(join(tmpdir(), "daisy-role-picker-ui-"));
  const bundle = join(dir, "picker.cjs");
  try {
    await createRequire(import.meta.url)("esbuild").build({
      absWorkingDir: root,
      stdin: {
        contents: `
        import React from "react";
        import {renderToStaticMarkup} from "react-dom/server";
        import {OrchestrationRolePicker} from "./packages/ui/src/orchestration-role-picker";
        import {setUiPack} from "./packages/ui/src/i18n";
        setUiPack("en", ${JSON.stringify(uiMessages("en"))});
        const profiles=[{id:"kimi",agent:"kimi",nodeId:"node",label:"Kimi"},{id:"gpt",agent:"codex",nodeId:"node",label:"GPT"}];
        profiles.push(
          {id:"host",agent:"opencode",nodeId:"node",label:"Host"},
          {id:"project",agent:"opencode",nodeId:"node",label:"Temporary model",hiddenFromNewWork:true}
        );
        const render = (reviewEnabled, edit = true) => renderToStaticMarkup(React.createElement(OrchestrationRolePicker,{
          catalog:{profiles},nodeId:"node",mainProfileId:"kimi",workerProfileId:"gpt",reviewerProfileId:"kimi",onChange:()=>{},
          reviewEnabled,onReviewChange:edit ? ()=>{} : undefined,onPolicyChange:edit ? ()=>{} : undefined
        }));
        process.stdout.write(JSON.stringify([render(true),render(false),render(true,false)]));
      `,
        resolveDir: root,
        loader: "tsx",
        sourcefile: "role-picker-harness.tsx",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: bundle,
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
    const [html, direct, restricted] = JSON.parse(
      execFileSync(process.execPath, [bundle], {
        maxBuffer: 8 << 20,
      }).toString(),
    );
    assert.match(html, /new-project-review-toggle/);
    assert.match(html, /review-policy-standard/);
    assert.match(html, /review-policy-strict/);
    assert.match(html, /Ordinary review/);
    assert.match(html, /Strict review/);
    assert.doesNotMatch(html, /review-policy-(adaptive|classic)/);
    assert.doesNotMatch(direct + restricted, /review-policy-/);
    assert.match(direct, /new-project-review-toggle/);
    assert.match(direct, /orchestration-worker-gpt/);
    assert.doesNotMatch(direct, /orchestration-role-reviewer/);
    assert.match(direct, /standby/);
    assert.doesNotMatch(html + direct, /Temporary model|orchestration-(main|worker|reviewer)-project/);
    for (const role of ["main", "worker", "reviewer"])
      assert.match(html, new RegExp(`data-testid="orchestration-${role}-host"`));
    for (const role of ["main", "worker", "reviewer"])
      assert.match(html, new RegExp(`data-testid="orchestration-${role}-gpt"`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
