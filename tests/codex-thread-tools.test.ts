import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/scheduler-harness.ts";
import { SCHEDULER_TOOL_NAMES } from "../packages/contracts/src/native-tools.ts";
/**
 * P4N-3 (ADR-127 note), local-only edition: Codex takes Daisy's dynamic tools
 * only at thread/start, so a conversation started before a tool existed
 * never gets it. Local turns get the scheduling/background tools only (no
 * agent-to-agent tools: those went with the A2A/team systems). Daisy records
 * the names a thread started with; on resume the owner is told once, in that
 * conversation, which ones it lacks and that /new has them, and the model is
 * told not to pretend (fake Codex app-server).
 */
test("P4N-3: Codex — a thread records the local tools it started with; one resumed without some tells the owner once and the model which ones it lacks", async () => {
  const h = await setup();
  try {
    const s = await h.create("codex");
    await h.turn(s.id, "你好");
    const start = h.lines(h.thread).find((x) => x.via === "thread/start");
    // ADR-154: a new thread gets Daisy's names and records version 2. Only
    // the local scheduling/background tools exist; none of the removed
    // agent-to-agent tools are offered.
    assert.ok(start.dynamicTools.includes("daisy_wakeup"));
    assert.ok(start.dynamicTools.includes("daisy_cancel"));
    for (const gone of ["daisy_agents", "daisy_call_agent", "daisy_call_result"]) {
      assert.ok(!start.dynamicTools.includes(gone), gone);
      assert.ok(!JSON.stringify(start).includes(gone), gone);
    }
    let snap = await h.c.snapshot(s.id);
    const thread = snap.session.nativeId!;
    // The names, for good.
    assert.deepEqual(snap.session.nativeTools, {
      thread,
      version: 2,
      names: [...SCHEDULER_TOOL_NAMES],
    });
    // A resume of a thread that has them all: no notice, no line.
    await h.restartRunner();
    await h.turn(s.id, "再来");
    let resume = h.lines(h.thread).filter((x) => x.via === "thread/resume").at(-1);
    assert.ok(resume, "resumed");
    assert.ok(!resume.developerInstructions.includes("缺少的 Daisy 工具"));
    snap = await h.c.snapshot(s.id);
    assert.ok(!snap.items.some((i) => i.id.endsWith(":tools-missing")));

    // The thread as one started before `cancel` existed (version 1, old
    // names, which it keeps — ADR-154): it lacks only that one (sure).
    const old = h.ctx.store.session(s.id)!;
    old.nativeTools = {
      thread,
      version: 1,
      names: [...SCHEDULER_TOOL_NAMES.filter((n) => n !== "cancel")],
    };
    h.ctx.store.save(old);
    await h.restartRunner();
    await h.turn(s.id, "取消那个后台任务");
    resume = h.lines(h.thread).filter((x) => x.via === "thread/resume").at(-1);
    // Nothing Codex would refuse: resume carries no tools.
    assert.deepEqual(resume.dynamicTools, []);
    // The model: the timers note stays, and which tool it lacks (old names).
    assert.match(resume.developerInstructions, /harbor_wakeup/);
    assert.match(
      resume.developerInstructions,
      /【这段对话缺少的 Daisy 工具】.*：harbor_cancel。不要假装调用/,
    );
    snap = await h.c.snapshot(s.id);
    const notices = snap.items.filter((i) => i.id.endsWith(":tools-missing"));
    assert.equal(notices.length, 1);
    assert.equal(notices[0].kind, "notice");
    assert.match(notices[0].text!, /这段对话开始时还没有 Daisy 的这些工具：取消后台/);
    assert.match(notices[0].text!, /输入 \/new 开一段新对话/);
    assert.match(notices[0].text!, /这段对话会保留/);
    assert.deepEqual(snap.session.nativeToolsNotice, {
      thread,
      names: ["cancel"],
    });
    // The record of what the thread has is not rewritten by a resume.
    assert.deepEqual(snap.session.nativeTools!.names, [
      ...SCHEDULER_TOOL_NAMES.filter((n) => n !== "cancel"),
    ]);

    // Once: the next resume tells the model again, the owner not.
    await h.restartRunner();
    await h.turn(s.id, "还是没有吗");
    resume = h.lines(h.thread).filter((x) => x.via === "thread/resume").at(-1);
    assert.match(resume.developerInstructions, /harbor_cancel/);
    snap = await h.c.snapshot(s.id);
    assert.equal(
      snap.items.filter((i) => i.id.endsWith(":tools-missing")).length,
      1,
    );
  } finally {
    await h.close();
  }
});

test("P4N-3: Codex — a version-1 record without names is sure of the local tool set; a new conversation starts with every local tool and none of the removed ones", async () => {
  const h = await setup();
  try {
    const s = await h.create("codex");
    await h.turn(s.id, "你好");
    const thread = (await h.c.snapshot(s.id)).session.nativeId!;
    const old = h.ctx.store.session(s.id)!;
    old.nativeTools = { thread, version: 1 };
    h.ctx.store.save(old);
    await h.restartRunner();
    await h.turn(s.id, "再来");
    const resume = h.lines(h.thread).filter((x) => x.via === "thread/resume").at(-1);
    // ADR-154: a version 1 thread keeps the old names its tools go by.
    assert.match(resume.developerInstructions, /^【Daisy 定时与后台】.*harbor_wakeup/);
    // The local tool set is the one a version-1 record already has: no
    // "may lack" line and no owner notice for tools that never existed here.
    assert.doesNotMatch(resume.developerInstructions, /可能缺少的 Daisy 工具|缺少的 Daisy 工具/);
    const snap = await h.c.snapshot(s.id);
    assert.ok(!snap.items.some((i) => i.id.endsWith(":tools-missing")));
    // A fresh conversation (another session, as /new makes): all local tools, no notice.
    const fresh = await h.create("codex", "新对话");
    await h.turn(fresh.id, "你好");
    const starts = h.lines(h.thread).filter((x) => x.via === "thread/start");
    assert.deepEqual(
      starts.at(-1).dynamicTools.map((x: string) => x.replace(/^daisy_/, "")).sort(),
      [...SCHEDULER_TOOL_NAMES].sort(),
    );
    const fs = await h.c.snapshot(fresh.id);
    assert.ok(!fs.items.some((i) => i.id.endsWith(":tools-missing")));
  } finally {
    await h.close();
  }
});
