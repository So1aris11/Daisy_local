// CHROME_BIN=/path/to/chrome node --import tsx --import ./tests/no-network.mjs scripts/e2e-orchestration-board.ts
// Render the real aside at its desktop width. All browser requests are intercepted.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { uiMessages } from "../tests/ui-pack.ts";

const require = createRequire(import.meta.url);
const { chromePath } = require("./e2e-open.cjs");
const root = resolve(import.meta.dirname, "..");
const { outputFiles } = await require("esbuild").build({
  absWorkingDir: root,
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  alias: { "react-native": "react-native-web" },
  jsx: "automatic",
  loader: { ".js": "jsx", ".png": "dataurl", ".ttf": "dataurl" },
  resolveExtensions: [".web.tsx", ".web.ts", ".web.js", ".tsx", ".ts", ".js"],
  define: { "process.env.NODE_ENV": '"production"', __DEV__: "false" },
  stdin: {
    resolveDir: root,
    loader: "tsx",
    contents: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {DaisyOrchestrationAside} from "./packages/ui/src/orchestration";
    import {DaisyThemeProvider} from "./packages/ui/src/theme";
    import {themePreset} from "./packages/ui/src/theme-presets";
    import {setUiPack} from "./packages/ui/src/i18n";
    const root=createRoot(document.getElementById("root"));
    const client={me:async()=>({id:"owner",channel:"web"}),request:async(path,method,body)=>{
      if(path!=="/orchestration/runs/presets/actions" || method!=="POST" || body.action!=="review_policy")
        throw Error("Unexpected API request");
      window.savedPolicy=body;
      return {...window.run,review_level:body.reviewLevel,review_minimum:body.reviewMinimum,review_policy:body.reviewPolicy};
    }};
    const sessions=["main","worker","reviewer","second"].map(id=>({id,ownerId:"owner",agent:id==="worker"?"deepseek":"codex"}));
    window.renderBoard=({run,lang,pack})=>{
      window.run=run;
      setUiPack(lang,pack);
      const theme=themePreset(lang==="en"?"daylight":"black-orange");
      document.body.style.background=theme.colors.sidebar;
      root.render(<DaisyThemeProvider value={theme}>
        <DaisyOrchestrationAside run={run} client={client} sessions={sessions} sessionId="main" onNavigate={id=>window.opened=id}/>
      </DaisyThemeProvider>);
    };`,
  },
});
const base = {
  attempt: 1,
  agent: "deepseek",
  worker_name: "data-worker",
  worker_session: "worker",
  acceptance: "Original acceptance criteria",
  reports: [],
  created: 1,
  updated: 1,
  review_level: "L2",
};
const review = {
  id: "r1",
  attempt: 1,
  level: "L2",
  status: "blocked",
  criteria: ["Count rows"],
  checks: [
    {
      id: "c1",
      criterion: 1,
      kind: "read",
      status: "passed",
      script: "hidden_script",
      output: "hidden_output",
    },
  ],
};
const run = {
  id: "project",
  scheduling: "automatic",
  status: "active",
  main_session: "main",
  reviewer_session: "reviewer",
  second_reviewer: "second",
  review_enabled: true,
  review_level: "L2",
  review_minimum: "L2",
  workers: [
    {
      name: "data-worker",
      session_id: "worker",
      availability: "running",
      agent: "deepseek",
    },
  ],
  tasks: [
    {
      ...base,
      id: "work",
      title: "2025–2026 年样本扩充与独立交易日历验证，保留全部原始样本",
      status: "running",
      assignments: [
        {
          attempt: 1,
          role: "worker",
          status: "running",
          started: Date.now() - 720000,
        },
      ],
    },
    {
      ...base,
      id: "problem",
      title: "复合指数数据补全",
      status: "failed",
      wait_reason: "review_blocked",
      wait_detail: "isolation_unavailable",
      reports: [
        {
          id: "rep",
          attempt: 1,
          status: "ready",
          summary: "Ready to verify",
          actor_session: "worker",
        },
      ],
      reviews: [review],
    },
    {
      ...base,
      id: "double",
      title: "分类器独立验证",
      status: "reviewing",
      review_level: "L3",
      reviews: [
        { ...review, round: 1, level: "L3", status: "confirmed" },
        { ...review, id: "r2", round: 2, level: "L3", status: "checking" },
      ],
    },
    {
      ...base,
      id: "later",
      title: "特征工程与因子提取",
      status: "queued",
      attempt: 0,
      depends_on: '["work","direct"]',
      wait_reason: "dependency",
    },
    {
      ...base,
      id: "capacity",
      title: "样本分布统计",
      status: "queued",
      attempt: 0,
      wait_reason: "capacity",
    },
    {
      ...base,
      id: "direct",
      title: "免审样本统计",
      status: "delivered",
      review_enabled: false,
      updated: 50,
    },
    {
      ...base,
      id: "old",
      title: "旧版本",
      status: "superseded",
      superseded_by: "work",
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      ...base,
      id: "ok" + i,
      title: "归档样本 " + i,
      status: "approved",
      updated: 2 + i,
    })),
  ],
};
const browser = await chromium.launch({
  executablePath: chromePath(),
  headless: true,
});
try {
  const page = await browser.newPage({
    viewport: { width: 340, height: 1080 },
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(4000);
  await page.route("**/*", (route) =>
    route.request().resourceType() === "document"
      ? route.fulfill({
          contentType: "text/html",
          body: '<!DOCTYPE html><meta charset="UTF-8"><body style="margin:0"><div id="root" style="height:100vh;display:flex"></div></body>',
        })
      : route.abort(),
  );
  const openPage = async () => {
    await page.goto("http://127.0.0.1/fixture");
    await page.addScriptTag({ content: outputFiles[0].text });
  };
  const draw = async (data: typeof run, lang = "en", legacy = false) => {
    const pack = uiMessages(lang);
    if (legacy)
      for (const key in pack)
        if (
          key.startsWith("ui-orchestration.board.") ||
          key === "ui-orchestration.review.outcomes"
        )
          delete pack[key];
    await page.evaluate((payload) => (window as any).renderBoard(payload), {
      run: data,
      lang,
      pack,
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert.deepEqual(errors, []);
  };
  const id = (suffix: string) => page.getByTestId("orchestration-" + suffix);
  const text = () => page.locator("body").innerText();
  const click = (suffix: string) => id(suffix).click();
  await openPage();
  await draw(run, "zh-CN");
  assert.match(await text(), /前置任务 1\/2/);
  assert.match(await text(), /已运行 12 分钟/);
  assert.equal(await id("task-direct").count(), 0);
  assert.equal(await id("open-worker").count(), 0);
  assert.equal(await id("group-done").getAttribute("aria-expanded"), "false");
  if (process.env.BOARD_SCREENSHOT)
    await page.screenshot({ path: process.env.BOARD_SCREENSHOT });
  await draw(run);
  await click("progress");
  assert.match(await text(), /Submitted 2 · Approved 0 · Blocked 1/);
  await click("task-toggle-problem");
  assert.match(await text(), /L2 Independent verification/);
  assert.match(await text(), /Evidence · 1 check/);
  assert.match(await text(), /Retry review only/);
  assert.doesNotMatch(await text(), /hidden_script|hidden_output/);
  await draw({
    ...run,
    tasks: [
      ...run.tasks,
      {
        ...base,
        id: "stale",
        title: "Changed snapshot",
        status: "failed",
        wait_reason: "snapshot_stale",
      },
    ],
  });
  assert.equal(await id("details-problem").count(), 1);
  await click("task-toggle-stale");
  assert.equal(await id("retry-stale").count(), 0);
  await click("task-toggle-double");
  assert.match(await text(), /First review passed/);
  assert.match(await text(), /Second reviewer/);
  await click("group-active");
  assert.match(await id("group-active").innerText(), /Issues 2/);
  await click("group-done");
  assert.equal(await id("task-ok0").count(), 0);
  await click("more");
  assert.equal(await id("task-ok0").count(), 1);
  assert.equal(await id("task-old").count(), 0);
  await click("group-history");
  assert.equal(await id("task-old").count(), 1);
  await click("task-toggle-direct");
  assert.match(await text(), /Delivered · Unreviewed/);
  await id("task-ok0").scrollIntoViewIfNeeded();
  const top = (await id("task-ok0").boundingBox())?.y;
  await draw({
    ...run,
    tasks: run.tasks.map((t) =>
      t.id === "work" ? { ...t, updated: Date.now() } : t,
    ),
  });
  assert.equal((await id("task-ok0").boundingBox())?.y, top);
  assert.equal(await id("details-direct").count(), 1);
  await draw({ ...run, id: "other" });
  assert.equal(await id("task-direct").count(), 0);
  assert.equal(await id("task-work").count(), 1);
  await openPage();
  await draw(run);
  assert.equal(await id("task-work").count(), 0);
  assert.equal(await id("task-direct").count(), 1);
  assert.equal(await id("details-direct").count(), 0);
  await click("group-active");
  await click("task-toggle-work");
  await draw({
    ...run,
    tasks: run.tasks.map((t) =>
      t.id === "work"
        ? {
            ...base,
            id: "work",
            title: "Done",
            status: "approved",
            updated: 80,
          }
        : t,
    ),
  });
  assert.equal(
    await id("task-toggle-work").getAttribute("aria-expanded"),
    "false",
  );
  await click("group-workers");
  await click("open-worker");
  assert.equal(await page.evaluate(() => (window as any).opened), "worker");
  await draw({
    ...run,
    review_enabled: false,
    tasks: run.tasks.filter((t) => t.id === "direct"),
  });
  assert.match(await text(), /Disabled/);
  await draw({ ...run, tasks: run.tasks.filter((t) => t.id === "old") });
  assert.match(await text(), /History 1/);
  assert.match(await text(), /0 \/ 0/);
  await draw({ ...run, id: "legacy" }, "zh-CN", true);
  await click("group-done");
  assert.equal(await id("task-ok0").count(), 0);
  await click("more");
  assert.equal(await id("task-ok0").count(), 1);
  assert.doesNotMatch(await text(), /ui-orchestration\./);
  const presets = {
    ...run,
    id: "presets",
    review_policy: "adaptive",
    review_minimum: "L1",
    tasks: [
      {
        ...base,
        id: "paused",
        title: "Waiting for data",
        status: "review_wait",
        wait_reason: "input_missing",
        review_outputs: ["processed.csv"],
        review_gaps: [{ path: "raw.csv", reason: "snapshot_missing" }],
        review_clarifications: [
          { question: "Which sample?", answer: "Use May." },
        ],
        wait_detail: "snapshot_missing",
        reviews: [review],
        reports: [
          {
            id: "ready",
            actor_session: "worker",
            status: "ready",
            attempt: 1,
            summary: "Delivered",
          },
        ],
      },
      {
        ...base,
        id: "auto",
        title: "Recovering",
        status: "review_wait",
        wait_reason: "environment_error",
        review_retry_count: 1,
        review_retry_at: Date.now() + 60000,
      },
    ],
  };
  await draw(presets);
  const countdown = await page.getByText(/Auto-retry 2 in/).innerText();
  await click("review-policy-toggle");
  await page.getByTestId("review-policy-strict").click();
  for (const option of [
    "review-level-L1",
    "review-minimum-L2",
    "review-level-legacy",
  ])
    assert.equal(await page.getByTestId(option).isDisabled(), true);
  await page.getByTestId("review-policy-save").click();
  assert.deepEqual(await page.evaluate(() => (window as any).savedPolicy), {
    action: "review_policy",
    reviewPolicy: "adaptive",
    reviewLevel: "L3",
    reviewMinimum: "L3",
    crossReview: false,
  });
  await page.getByTestId("review-policy-adaptive").click();
  assert.equal(await page.getByTestId("review-level-L1").isDisabled(), false);
  await click("review-policy-toggle");
  await click("task-toggle-paused");
  assert.match(await text(), /processed\.csv/);
  assert.match(await text(), /raw\.csv/);
  assert.match(await text(), /Which sample\?/);
  assert.match(await text(), /Use May\./);
  assert.equal(await id("retry-paused").count(), 1);
  await page.waitForFunction(
    (old) => !document.body.innerText.includes(old),
    countdown,
  );
  assert.match(await text(), /Auto-retry 2 in/);
  assert.doesNotMatch(await text(), /ui-orchestration\./);
  assert.deepEqual(errors, []);
  console.log("Board interactions passed in offline Chromium");
} finally {
  await browser.close();
}
