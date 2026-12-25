import { resolve } from "node:path";
import { z } from "zod";
import { id, hash, type Store } from "../store/index.ts";
import { LocalizedError } from "../app/errors.ts";
import { ownerT } from "../platform/language.ts";
import { redact, sensitiveScript } from "../observe/redact.ts";
import { jsonList } from "./allocation.ts";
import {prepareDependencies,validateDependencies,pendingDependencies,probeMissingInput} from "./dependencies.ts";
import {canCorrect,evidencedOutputs,repairDisposition,type Gap} from "./review-progress.ts";
import {
  verificationBackend,
  type VerificationRequest,
  type VerificationResult,
} from "./verification-backend.ts";

import { parkReview,requestReviewRetry } from "./recovery.ts";
import {
  adaptiveRows,
  adaptiveApproval,
  adaptiveFault,
  satisfiesRead,
} from "./adaptive-review.ts";

const Levels = z.enum(["L1", "L2", "L3"]);
const Paths = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine(
        (p) =>
          !p.includes("\\") &&
          !/[:\x00-\x1f]/.test(p) &&
          p.split("/").every((s) => s && s !== "." && s !== ".."),
      ),
  )
  .min(1)
  .max(100);
const TaskOptions = z.object({
  phase: z.enum(["explore", "validate", "deliver"]).optional(),
  reviewBrief: z.string().trim().min(1).max(3000).optional(),
  optionalChecks: z.string().trim().min(1).max(1200).optional(),
  reviewLevel: Levels.optional(),
  reviewRequirement: z.enum(["auto", "report", "read", "run"]).optional(),
  reviewPaths: Paths.optional(),
  reviewRuntime: z.enum(["python", "sh", "sql"]).optional(),
  reviewInputs: z
    .array(
      z
        .object({
          name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
          path: Paths.element.optional(),
          sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
    )
    .min(1)
    .max(16)
    .optional(),
  reviewCriteria: z
    .array(z.string().trim().min(1).max(2000))
    .min(1)
    .max(12)
    .optional(),
});
const check = z
  .object({
    criterion: z.number().int().min(1).max(12),
    kind: z.enum(["test", "counterexample", "recompute"]),
    language: z.enum(["python", "sh", "sql"]),
    script: z.string().trim().min(1),
    replacesCheckId: z.string().min(1).max(100).optional(),
    timeoutSec: z.number().int().min(1).max(600).default(120),
  })
  .strict();
const results = z
  .array(
    z
      .object({
        criterion: z.number().int().min(1).max(12),
        status: z.enum(["pass", "fail", "unverified"]),
        issue: z
          .enum([
            "passed",
            "product_defect",
            "review_script_error",
            "input_missing",
            "environment_error",
            "requirement_conflict",
            "advisory",
          ])
          .optional(),
        note: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .transform((v) => redact(v)),
        evidenceIds: z.array(z.string().uuid()).max(40),
        outputs: Paths.optional(),
        defectKey:z.string().trim().min(1).max(100).transform(v=>redact(v)).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(12);

function invalid(reason: string): never {
  throw new LocalizedError(
    409,
    "orchestration_verification",
    "server-review.invalid",
    { reason },
  );
}
// Treat only recognizable errors in the reviewer's program as correctable.
// A negative SQL result, AssertionError, missing delivery or infrastructure
// failure remains evidence against approval.
// A list subclass used by the verifier may bind a builtin as a method.
// Require a verifier frame and the exact alias. No general TypeError waiver.
function aliasFault(c: any) {
  const match =
    /(?:^|\n)TypeError: (min|max) expected at least 1 argument, got 0\s*$/.exec(
      c.output || "",
    );
  if (!match || !/File "<check>", line \d+/.test(c.output)) return false;
  const cls =
    /^class [A-Za-z_]\w*\(\s*list\s*\):[ \t]*\n((?:[ \t]+.*(?:\n|$))+)/gm;
  return [...c.script.matchAll(cls)].some((m) =>
    m[1]
      .split("\n")
      .some(
        (line: string) => line.replace(/\s/g, "") === match[1] + "=" + match[1],
      ),
  );
}
function compatibleRepair(c: any, script: string) {
  if (c.language !== "python") return true;
  if (aliasFault(c)) {
    const normalize = (s: string) =>
      s
        .replace(
          /^([ \t]+)def (min|max)\(self\):\s*return \2\(self\)[ \t]*$/gm,
          "$1$2=$2",
        )
        .replace(/^([ \t]+)(min|max)\s*=\s*\2[ \t]*$/gm, "$1$2=$2");
    return (
      normalize(script) === normalize(c.script) &&
      /def (min|max)\(self\)/.test(script)
    );
  }
  const assertions = (source: string) =>
    source
      .split(/[\n;]/)
      .map((s) => s.trim())
      .filter((s) => /^assert\b/.test(s));
  return (
    JSON.stringify(assertions(c.script)) === JSON.stringify(assertions(script))
  );
}
function repairBatches(checks: any[]) {
  return new Set(
    checks.filter((c) => c.replacesCheckId).map((c) => c.assignment_id),
  ).size;
}
function scriptFault(c: any) {
  if (c.language === "sql")
    return c.status === "blocked" && c.output === "sql_invalid_query";
  if (c.status !== "failed" || !c.output || /AssertionError/.test(c.output))
    return false;
  if (c.language === "python") {
    if (aliasFault(c)) return true;
    const where = [
      ...String(c.output).matchAll(/File "([^"\n]+)", line \d+/g),
    ].at(-1)?.[1];
    if (where && where !== "<check>") return false;
    return /(?:^|\n)(?:SyntaxError|IndentationError|TabError|NameError|UnboundLocalError):[^\n]*$/.test(
      c.output.trimEnd(),
    );
  }
  return (
    c.language === "sh" &&
    c.exitCode === 2 &&
    /: (?:Syntax error|syntax error)[: ]/.test(c.output)
  );
}
function effective(checks: any[]) {
  const replaced = new Set(
    checks.map((c) => c.replacesCheckId).filter(Boolean),
  );
  return checks.filter((c) => !replaced.has(c.id));
}
function badCheck(index: number, field: string, reason: string): never {
  throw new LocalizedError(
    409,
    "orchestration_verification",
    "server-review.checkInvalid",
    {
      index: index + 1,
      field,
      reason,
    },
  );
}
const active = "('freezing','planning','checking','verdict','validating')";
const brief = (text: string) => redact(text).slice(0, 16000);
const readJson = (value: string | null) =>
  value ? JSON.parse(value) : undefined;

// One immutable delivery may have several independent review attempts. An attempt
// can span multiple model assignments, but never another worker report or digest.
export class IndependentReview {
  private pumping?: Promise<void>;
  constructor(
    private s: Store,
    private notify: (task: any) => void,
    private tick: () => void,
    private backend: typeof verificationBackend = verificationBackend,
  ) {}

  policy(run: any, level: unknown, minimum: unknown) {
    const min = Levels.safeParse(minimum);
    if (
      run.scheduling !== "automatic" ||
      !min.success ||
      (level === "legacy"
        ? min.data !== "L1"
        : !Levels.safeParse(level).success || String(level) < min.data)
    )
      invalid("review_policy");
    this.s.run(
      "UPDATE orchestration_runs SET review_level=?,review_minimum=?,updated=? WHERE id=?",
      level,
      min.data,
      Date.now(),
      run.id,
    );
  }

  share(run: any, value: unknown) {
    const name = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
    const data = z
      .union([
        z.object({ name, revoke: z.literal(true) }).strict(),
        z
          .object({ name, workspaceId: z.string().min(1), path: Paths.element })
          .strict(),
      ])
      .safeParse(value);
    if (!data.success) invalid("share_invalid");
    const v = data.data;
    if ("revoke" in v) {
      if (
        !this.s.run(
          "UPDATE orchestration_review_shares SET revoked_at=? WHERE run_id=? AND name=? AND revoked_at IS NULL",
          Date.now(),
          run.id,
          v.name,
        ).changes
      )
        invalid("share_unavailable");
      return;
    }
    // Local-only reviews read the run's own workspace; sharing a file from
    // another workspace is unavailable.
    invalid("share_unavailable");
  }

  configure(run: any, taskId: string, args: any, acceptance: string) {
    const parsed = TaskOptions.safeParse(args);
    if (!parsed.success) invalid("review_options");
    const options = parsed.data;
    // Pin the owner's policy when the order is created. Ordinary orders have
    // no file contract. Explicit verification requirements opt into versioning.
    if (
      run.standard_review &&
      options.reviewLevel !== "L3" &&
      !options.reviewInputs?.length &&
      !options.reviewRuntime &&
      !["read", "run"].includes(options.reviewRequirement ?? "auto")
    ) {
      this.s.run(
        "UPDATE orchestration_tasks SET standard_review=1,review_level=?,review_criteria=?,review_paths=?,phase=?,review_brief=?,optional_checks=? WHERE id=?",
        options.reviewLevel ?? run.review_level,
        JSON.stringify(options.reviewCriteria ?? [acceptance]),
        options.reviewPaths ? JSON.stringify(options.reviewPaths) : null,
        options.phase ?? null,
        options.reviewBrief ?? null,
        options.optionalChecks ?? null,
        taskId,
      );
      return;
    }
    if (options.reviewRequirement !== undefined) {
      if (run.review_policy !== "adaptive" || run.review_level === "legacy")
        invalid("adaptive_review_required");
      this.s.run(
        "UPDATE orchestration_tasks SET review_requirement=? WHERE id=?",
        options.reviewRequirement,
        taskId,
      );
    }
    if (options.phase || options.reviewBrief || options.optionalChecks) {
      this.s.run(
        "UPDATE orchestration_tasks SET phase=?,review_brief=?,optional_checks=? WHERE id=?",
        options.phase ?? null,
        options.reviewBrief ?? null,
        options.optionalChecks ?? null,
        taskId,
      );
    }
    if (
      run.review_level === "legacy" &&
      options.reviewLevel &&
      run.review_enabled
    )
      invalid("project_review_not_enabled");
    // Keep a valid policy in reserve for an owner who opts an unassigned
    // order back in. A level hint never overrides the owner's off switch.
    const level =
      !run.review_enabled &&
      (run.review_level === "legacy" ||
        (options.reviewLevel && options.reviewLevel < run.review_minimum))
        ? run.review_level
        : (options.reviewLevel ?? run.review_level);
    if (
      level === "L1" &&
      options.reviewRuntime &&
      run.review_policy !== "adaptive"
    )
      invalid("requirement_conflict_runtime");
    if (level === "legacy") {
      if (options.reviewInputs || options.reviewRuntime)
        invalid("independent_review_required");
      return;
    }
    const names = new Set<string>();
    for (const input of options.reviewInputs ?? []) {
      if (names.has(input.name)) invalid("duplicate_input");
      names.add(input.name);
      const old = this.s.one(
        "SELECT * FROM orchestration_review_inputs WHERE run_id=? AND name=?",
        run.id,
        input.name,
      );
      if (input.path?.startsWith("@shared/")) invalid("share_unavailable");
      if (old) {
        if (old.path.startsWith("@shared/")) {
          invalid("share_unavailable");
        }
        if (
          (input.path && input.path !== old.path) ||
          (input.sha256 && input.sha256 !== old.sha256)
        )
          invalid("requirement_conflict_input_version");
      } else {
        if (!input.path) invalid("input_missing_register_path");
        this.s.run(
          "INSERT INTO orchestration_review_inputs(run_id,name,path,sha256) VALUES(?,?,?,?)",
          run.id,
          input.name,
          input.path,
          input.sha256 ?? null,
        );
      }
    }
    this.s.run(
      "UPDATE orchestration_tasks SET review_inputs=?,review_runtime=? WHERE id=?",
      JSON.stringify([...names]),
      options.reviewRuntime ?? null,
      taskId,
    );
    if (run.scheduling !== "automatic" || level < run.review_minimum)
      invalid("review_minimum");
    this.s.run(
      "UPDATE orchestration_tasks SET review_level=?,review_criteria=?,review_paths=?,cross_review=? WHERE id=?",
      level,
      JSON.stringify(options.reviewCriteria ?? [acceptance]),
      options.reviewPaths ? JSON.stringify(options.reviewPaths) : null,
      run.cross_review,
      taskId,
    );
  }

  correctInput(task: any, value: unknown) {
    const parsed = TaskOptions.shape.reviewInputs
      .unwrap()
      .element.safeParse(value);
    const review = this.latest(task);
    if (
      !parsed.success ||
      !review ||
      review.digest ||
      !["input_missing", "requirement_conflict"].includes(review.reason)
    )
      invalid("input_correction_requires_unsealed_review");
    const { name, path, sha256 } = parsed.data;
    const prev = this.inputs(task.id).find((i) => i.name === name);
    if (
      !prev ||
      prev.path.startsWith("@shared/") ||
      path?.startsWith("@shared/") ||
      prev.size != null ||
      (!path && !sha256)
    )
      invalid("input_version_locked");
    if (
      this.s.one(
        `SELECT 1 FROM orchestration_tasks t JOIN orchestration_reviews v ON v.task_id=t.id,json_each(t.review_inputs) n
       WHERE t.run_id=? AND n.value=? AND v.status='freezing'`,
        task.run_id,
        name,
      )
    )
      invalid("input_freeze_in_progress");
    const next = {
      name,
      path: path ?? prev.path,
      sha256: sha256 ?? prev.sha256,
    };
    this.s.run(
      "UPDATE orchestration_review_inputs SET path=?,sha256=? WHERE run_id=? AND name=? AND size IS NULL",
      next.path,
      next.sha256,
      task.run_id,
      name,
    );
    return { before: prev, after: next };
  }
  inputs(taskId: string) {
    return this.s.all(
      `SELECT i.name,i.path,i.sha256,i.size FROM orchestration_tasks t,json_each(t.review_inputs) n
      JOIN orchestration_review_inputs i ON i.run_id=t.run_id AND i.name=n.value
      WHERE t.id=? ORDER BY n.key`,
      taskId,
    );
  }

  defects(taskId: string) {
    const verdict = this.s.one(
      "SELECT results FROM orchestration_reviews WHERE task_id=? AND status='rejected' ORDER BY rowid DESC LIMIT 1",
      taskId,
    );
    const rows = readJson(verdict?.results);
    if (!rows?.some((row: any) => row.status === "unverified")) return;
    return {
      summary: ownerT()("server-review.repairOnly"),
      evidence: rows
        .filter((row: any) => row.status === "fail")
        .map(
          (row: any) =>
            "#" +
            row.criterion +
            " " +
            row.note +
            " (" +
            row.evidenceIds.join(", ") +
            ")",
        )
        .join("\n"),
    };
  }

  parseOutputs(value: unknown, run: any): Record<string, string[]> {
    if (value === undefined) return {};
    const parsed = z.record(z.string().uuid(), Paths).safeParse(value);
    if (
      !parsed.success ||
      run.review_policy !== "adaptive" ||
      run.scheduling !== "automatic" ||
      Object.values(parsed.data).flat().length > 100 ||
      Object.values(parsed.data)
        .flat()
        .some((p) => p.startsWith("@shared/"))
    )
      invalid("invalid_output_dependencies");
    return parsed.data;
  }

  // Clarification belongs to one delivery, never to a future repair attempt.
  guideRetry(task: any, reason: string) {
    const previous = this.latest(task);
    if (!previous || previous.status !== "blocked") return;
    this.s.run(
      "UPDATE orchestration_reviews SET main_guidance=? WHERE id=? AND task_id=? AND ready_id=?",
      redact(reason.trim().slice(0, 3000)),
      previous.id,
      task.id,
      previous.ready_id,
    );
  }

  dialog(taskId: string, readyId: string) {
    return this.s
      .all(
        `SELECT question,answer,created FROM orchestration_clarifications WHERE task_id=? AND ready_id=?
         UNION ALL SELECT question,answer,created FROM orchestration_side_answers
         WHERE task_id=? AND ready_id=? AND answer IS NOT NULL ORDER BY created`,
        taskId,
        readyId,
        taskId,
        readyId,
      )
      .map((c) => ({
        question: c.question,
        ...(c.answer ? { answer: c.answer } : {}),
      }));
  }

  // Keep the full record for the UI and path resolution. Only the prompt
  // carries a rolling excerpt, so long conversations cannot crowd out the task.
  private promptDialog(taskId: string, readyId: string) {
    const pairs = this.dialog(taskId, readyId);
    let remaining = 12000;
    let start = pairs.length;
    while (start > 0) {
      const size = JSON.stringify(pairs[start - 1]).length + 1;
      if (size > remaining && start < pairs.length) break;
      remaining -= size;
      start--;
    }
    return pairs.slice(start);
  }

  clarification(actor: string, args: any) {
    const r = this.current(actor, args);
    const parsed = z.string().trim().min(4).max(1200).safeParse(args.question);
    if (
      r.review_policy !== "adaptive" ||
      (r.level === "L3" && !r.plan) ||
      !parsed.success
    )
      invalid("clarification_unavailable");
    return {
      review: r,
      question: redact(parsed.data),
      dialog: () => this.promptDialog(r.task_id, r.ready_id),
    };
  }

  // Finish questions already queued by a pre-ADR-198 process.
  reply(actor: string, args: any, jobId?: string) {
    const parsed = z.string().trim().min(1).max(3500).safeParse(args.answer);
    const c = this.s.one(
      `SELECT q.* FROM orchestration_clarifications q
      JOIN jobs j ON j.session_id=q.worker_session AND j.request_id='review-question:'||q.id
      JOIN orchestration_tasks t ON t.id=q.task_id AND t.worker_session=q.worker_session
      WHERE j.id=? AND j.status='running' AND j.cancel=0 AND q.task_id=? AND q.worker_session=?
      AND t.status='review_wait' AND t.wait_reason='clarification' AND json_extract(t.review_recovery,'$.phase.id')=q.review_id
      AND json_extract(t.review_recovery,'$.ready')=q.ready_id AND q.answer IS NULL`,
      jobId ?? "",
      String(args.taskId || ""),
      actor,
    );
    if (!parsed.success || !c) invalid("stale_clarification");
    this.s.run(
      "UPDATE orchestration_clarifications SET answer=?,answered=? WHERE id=?",
      redact(parsed.data),
      Date.now(),
      c.id,
    );
    if (
      !requestReviewRetry(
        this.s,
        this.s.one("SELECT * FROM orchestration_tasks WHERE id=?", c.task_id),
      )
    )
      invalid("stale_clarification");
    return { answered: true, questionId: c.id };
  }

  delivery(task: any, files: unknown) {
    if (task.review_policy === "adaptive") {
      const requested = readJson(task.review_paths) ?? [];
      const provided = files ?? [];
      if (
        !Array.isArray(provided) ||
        (provided.length && !Paths.safeParse(provided).success)
      )
        invalid("relative_delivery_paths_required");
      // Keep the union. A parent directory already covers its descendants.
      const unique = [...new Set<string>([...requested, ...provided])];
      const paths = unique.filter(
        (p) => !unique.some((d) => p.startsWith(d + "/")),
      );
      if (paths.length > 100) invalid("relative_delivery_paths_required");
      return paths;
    }
    const paths = Paths.safeParse(readJson(task.review_paths) ?? files);
    if (!paths.success) invalid("relative_delivery_paths_required");
    return paths.data;
  }

  latest(task: any) {
    return this.s.one(
      "SELECT * FROM orchestration_reviews WHERE task_id=? AND attempt=? ORDER BY rowid DESC LIMIT 1",
      task.id,
      task.attempt,
    );
  }
  private checks(reviewId: string, full = true) {
    return this.s.all(
      `SELECT id,assignment_id,kind,language,status,criterion,started,ended,exit_code exitCode,hash,source_check,input_versions,replaces_id replacesCheckId,repair_reason repairReason${full ? ",script,output" : ""} FROM orchestration_checks WHERE review_id=? ORDER BY rowid`,
      reviewId,
    );
  }
  history(taskId: string, full: boolean) {
    return this.s
      .all(
        "SELECT id,reviewer_session,updated,level,status,reason,digest,attempt,ready_id,verdict_id,criteria,results,round FROM orchestration_reviews WHERE task_id=? ORDER BY rowid",
        taskId,
      )
      .map((r) => ({
        ...r,
        criteria: readJson(r.criteria),
        results: readJson(r.results),
        checks: this.checks(r.id, full),
      }));
  }
  prepare(task: any) {
    const ready = this.s.one(
      "SELECT id,files FROM orchestration_reports WHERE task_id=? AND status='ready' AND attempt=? ORDER BY rowid DESC LIMIT 1",
      task.id,
      task.attempt,
    );
    if (!ready) return invalid("missing_delivery");
    if (task.standard_review) {
      // No file is a prerequisite for a conversation. Files selected by
      // review_read acquire their own immutable scope only if the reviewer asks.
      const now = Date.now(),
        key = id();
      this.s.run(
        `INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,manifest,created,updated)
        VALUES(?,?,?,?,?,?,'planning','[]',?,'[]',?,?)`,
        key,
        task.id,
        task.attempt,
        ready.id,
        key,
        task.review_level,
        task.review_criteria,
        now,
        now,
      );
      this.s.run(
        "UPDATE orchestration_tasks SET status='ready',wait_reason='reviewer',wait_detail=NULL WHERE id=?",
        task.id,
      );
      return;
    }
    const old = this.latest(task);
    const retry = old?.ready_id === ready.id && !!old.digest;
    const key = id(),
      now = Date.now();
    this.s.run(
      `INSERT INTO orchestration_reviews(id,task_id,attempt,ready_id,source_id,level,status,paths,criteria,digest,manifest,created,updated)
      VALUES(?,?,?,?,?,?,'freezing',?,?,?,?,?,?)`,
      key,
      task.id,
      task.attempt,
      ready.id,
      retry ? old.source_id : key,
      old?.level ?? task.review_level,
      retry
        ? old.paths
        : JSON.stringify(this.delivery(task, readJson(ready.files))),
      task.review_criteria,
      retry ? old.digest : null,
      retry ? old.manifest : null,
      now,
      now,
    );
    // A review-only retry is still the same delivery. Preserve real failed
    // assertions even if a reviewer first reported an unrelated blocker.
    // This never carries failures to a new worker attempt or cross-review.
    if (
      retry &&
      task.review_policy === "adaptive" &&
      old.status === "blocked"
    ) {
      for (const c of effective(this.checks(old.id))) {
        if (c.status !== "failed" || scriptFault(c) || adaptiveFault(c))
          continue;
        this.s.run(
          `INSERT INTO orchestration_checks(id,review_id,assignment_id,criterion,kind,language,status,started,ended,exit_code,output,hash,source_check,input_versions)
           SELECT ?,?,assignment_id,criterion,kind,language,status,started,ended,exit_code,output,hash,COALESCE(source_check,id),input_versions
           FROM orchestration_checks WHERE id=?`,
          id(),
          key,
          c.id,
        );
      }
    }
    if (retry)
      this.s.run(
        "UPDATE orchestration_reviews SET gaps=? WHERE id=?",
        old.gaps,
        key,
      );
    if (retry && old.runtime_info)
      this.s.run(
        "UPDATE orchestration_reviews SET runtime_info=? WHERE id=?",
        old.runtime_info,
        key,
      );
    if (retry && (old.round === 2 || old.status === "confirmed"))
      this.s.run("UPDATE orchestration_reviews SET round=2 WHERE id=?", key);
    this.s.run(
      "UPDATE orchestration_tasks SET status='reviewing',wait_reason='freezing',wait_detail=NULL WHERE id=?",
      task.id,
    );
  }
  private current(actor: string, args: any) {
    const r = this.s.one(
      `SELECT v.*,t.standard_review,t.review_policy,t.review_requirement,t.review_runtime,a.id assignment_id FROM orchestration_reviews v
      JOIN orchestration_assignments a ON a.review_id=v.id AND a.task_id=v.task_id AND a.attempt=v.attempt AND a.ready_report_id=v.ready_id
      JOIN jobs j ON j.id=a.job_id JOIN orchestration_tasks t ON t.id=v.task_id AND t.attempt=v.attempt
      JOIN orchestration_runs r ON r.id=t.run_id AND (CASE WHEN v.round=2 THEN r.second_reviewer ELSE COALESCE(v.reviewer_session,r.reviewer_session) END)=a.actor_session
      AND (a.actor_session IN (r.reviewer_session,r.second_reviewer) OR a.actor_session IN (SELECT value FROM json_each(r.review_pool)))
      WHERE v.task_id=? AND a.id=? AND a.actor_session=? AND a.role='reviewer' AND a.status IN ('queued','running')
        AND j.status='running' AND j.cancel=0 AND r.status='active' AND t.status IN ('ready','reviewing')
        AND v.status IN ('planning','verdict')`,
      String(args.taskId || ""),
      String(args.assignmentId || ""),
      actor,
    );
    if (!r)
      throw new LocalizedError(
        409,
        "orchestration_stale",
        "server-orchestration.scheduler.stale",
      );
    return r;
  }

  private spec(
    review: any,
    op: VerificationRequest["op"],
  ): VerificationRequest {
    const root = this.s.one(
      `SELECT t.run_id,t.review_policy,t.review_runtime,t.review_inputs,w.path,n.kind,n.revoked_at FROM orchestration_tasks t
      JOIN orchestration_runs r ON r.id=t.run_id JOIN workspaces w ON w.id=r.workspace_id JOIN nodes n ON n.id=w.node_id
      WHERE t.id=?`,
      review.task_id,
    );
    if (
      !root ||
      root.revoked_at ||
      root.kind !== "local"
    )
      invalid("node_unavailable");
    const inputs = this.inputs(review.task_id).filter(
      (i) => !review.probeName || i.name === review.probeName,
    );
    if (review.probeName && inputs.length !== 1)
      invalid("unknown_review_input");
    return {
      op,
      ...(root.review_policy === "adaptive" ? { adaptive: true } : {}),
      root: root.path,
      stateDir: resolve(this.s.dir, "reviews"),
      runId: root.run_id,
      taskId: review.task_id,
      reviewId: review.source_id,
      ...(op === "freeze"
        ? {
            level: review.level,
            runtime:
              root.review_runtime ??
              (root.review_policy !== "adaptive" && review.level === "L1"
                ? "read"
                : undefined),
            inputs: inputs.map((i) => ({
              name: i.name,
              path: i.path,
              sha256: i.sha256 ?? undefined,
            })),
          }
        : {}),
      ...(review.digest ? { digest: review.digest } : {}),
    };
  }
  private async invoke(
    r: any,
    op: VerificationRequest["op"],
    extra: Partial<VerificationRequest> = {},
  ): Promise<VerificationResult> {
    try {
      // An immutable report without file inputs needs neither a Runner nor Python.
      if (
        (op === "freeze" || op === "compare") &&
        !extra.reviewId &&
        r.paths === "[]" &&
        (!r.gaps || r.gaps === "[]") &&
        r.ready_id
      ) {
        const entry = this.s.one(
          "SELECT t.review_policy,t.review_inputs,t.review_runtime,p.summary,p.evidence,p.files FROM orchestration_tasks t JOIN orchestration_reports p ON p.task_id=t.id WHERE t.id=? AND p.id=? AND p.status='ready'",
          r.task_id,
          r.ready_id,
        );
        if (
          entry?.review_policy === "adaptive" &&
          entry.review_inputs === "[]" &&
          !entry.review_runtime
        ) {
          const digest = hash(
            JSON.stringify([
              r.task_id,
              r.ready_id,
              entry.summary,
              entry.evidence,
              entry.files,
            ]),
          );
          return r.digest && r.digest !== digest
            ? { state: "blocked", reason: "snapshot_stale" }
            : { state: "done", files: [], digest };
        }
      }
      const request = { ...this.spec(r, op), ...extra };
      if (request.adaptive && op === "freeze" && r.ready_id && !r.probeName) {
        // Only original delivery declarations can authorize a SQLite file.
        const t = this.s.one(
          "SELECT t.standard_review,t.review_policy,t.review_paths,p.files FROM orchestration_tasks t JOIN orchestration_reports p ON p.task_id=t.id WHERE t.id=? AND p.id=?",
          r.task_id,
          r.ready_id,
        );
        request.deliveryPaths = t.standard_review
          ? []
          : this.delivery(t, readJson(t.files));
        request.resolveMissing = !r.digest && !extra.reviewId;
      }
      return await this.backend(request);
    } catch (error) {
      if (error instanceof LocalizedError)
        return { state: "blocked", reason: "verification_scope_unavailable" };
      return { state: "blocked", reason: "verification_unavailable" };
    }
  }

  prompt(r: any) {
    const t = ownerT();
    const target = {
      level: r.level,
      digest: r.digest,
      criteria: readJson(r.criteria)
        .map((c: string, i: number) => i + 1 + ". " + c)
        .join("\n"),
    };
    const task = this.s.one(
      "SELECT run_id,standard_review,review_paths,review_policy,review_requirement,review_runtime FROM orchestration_tasks WHERE id=?",
      r.task_id,
    );
    if (task.standard_review) {
      const worker = this.s.one(
        "SELECT id,summary,evidence,files FROM orchestration_reports WHERE id=? AND task_id=? AND status='ready'",
        r.ready_id,
        r.task_id,
      );
      const reports = this.promptDialog(r.task_id, r.ready_id);
      const guidance = this.s
        .all(
          `SELECT p.summary AS question, v.main_guidance AS answer FROM orchestration_reviews v
        LEFT JOIN orchestration_reports p ON p.id=v.verdict_id WHERE v.task_id=? AND v.ready_id=?
        AND v.main_guidance IS NOT NULL ORDER BY v.rowid DESC LIMIT 3`,
          r.task_id,
          r.ready_id,
        )
        .reverse();
      const files = [
        ...new Set(
          [
            ...(readJson(task.review_paths) ?? []),
            ...(readJson(worker.files) ?? []),
          ].map((path: string) => path),
        ),
      ];
      const tools = effective(this.checks(r.id))
        .filter((c) => c.kind !== "read")
        .map((c) => ({
          kind: c.kind,
          status: c.status,
          output: c.output?.slice(-1500),
        }));
      return [
        t("server-review.adaptiveReport", {
          report: brief(
            JSON.stringify({
              id: worker.id,
              summary: worker.summary,
              evidence: worker.evidence,
            }),
          ),
        }),
        ...(files.length
          ? [
              t("server-review.standardFiles", {
                files: brief(JSON.stringify(files)),
              }),
            ]
          : []),
        ...(guidance.length
          ? [
              t("server-review.standardGuidance", {
                details: brief(JSON.stringify(guidance)),
              }),
            ]
          : []),
        ...(reports.length || tools.length
          ? [
              t("server-review.standardContext", {
                details: brief(JSON.stringify({ reports, tools })),
              }),
            ]
          : []),
      ].join("\n");
    }
    if (task.review_policy === "adaptive") {
      const files = readJson(r.manifest) ?? [];
      for (const x of this.inputs(r.task_id))
        if (x.path === "@shared/" + x.name) invalid("share_unavailable");
      const details = [
        t("server-review.adaptiveTarget", {
          level: r.level,
          requirement: task.review_runtime ? "run" : task.review_requirement,
          criteria: target.criteria,
          files: JSON.stringify(files.map((f: any) => f.path)).slice(0, 10000),
          runtime: JSON.stringify({
            requested: task.review_runtime ?? "auto",
            ...readJson(r.runtime_info),
            ...(files.some(
              (f: any) => f.size > 2 << 20 || f.path.startsWith("@shared/"),
            ) || files.reduce((n: number, f: any) => n + f.size, 0) > 8 << 20
              ? { sql: false }
              : {}),
            mounts: this.inputs(r.task_id).map((x) => ({
              name: x.name,
              mount: "/shared/" + x.name,
            })),
          }),
        }),
      ];
      if (r.plan)
        details.push(t("server-review.adaptivePlan", { plan: r.plan }));
      if (r.level === "L3" && !r.plan)
        details.push(t("server-review.deepPlan"));
      else {
        const worker = this.s.one(
          "SELECT id,summary,evidence FROM orchestration_reports WHERE id=?",
          r.ready_id,
        );
        details.push(
          t("server-review.adaptiveReport", {
            report: brief(JSON.stringify(worker)),
          }),
        );
      }
      const checks = effective(this.checks(r.id));
      if (checks.length) {
        const repairable = canCorrect(this.checks(r.id));
        const summary = checks.map((c) => ({
          criterion: c.criterion,
          kind: c.kind,
          status: c.status,
          prior: c.source_check ?? undefined,
          output: c.output?.slice(-1200),
          ...(repairable && (scriptFault(c) || adaptiveFault(c))
            ? { repairable: true, id: c.id, script: c.script }
            : {}),
        }));
        details.push(
          t("server-review.adaptiveChecks", {
            checks: JSON.stringify(summary).slice(0, 20000),
          }),
        );
      }
      details.push(
        t("server-review.handoff", {
          gaps: r.gaps || "[]",
          dialog: JSON.stringify(this.promptDialog(r.task_id, r.ready_id)),
        }),
      );
      details.push(t("server-review.adaptiveVerdict"));
      return details.join("\n\n");
    }
    const details: string[] = [t("server-review.classify")];
    const shared = this.inputs(r.task_id).map((i) => ({
      ...i,
      mount: i.size > 32 << 20 ? "/shared/" + i.name : "/input/" + i.path,
    }));
    const runtime = this.s.one(
      "SELECT review_runtime FROM orchestration_tasks WHERE id=?",
      r.task_id,
    )?.review_runtime;
    if (shared.length || runtime)
      details.push(
        t("server-review.shared", {
          inputs: JSON.stringify(shared),
          runtime: runtime ?? "auto",
        }),
      );
    if (r.status === "planning") {
      const files = readJson(r.manifest).map((f: any) => f.path);
      details.push(
        t("server-review.target", {
          ...target,
          files: JSON.stringify(files).slice(0, 12000),
        }),
      );
      details.push(
        runtime !== "sql" && process.platform === "linux"
          ? t("server-review.linux")
          : t("server-review.local"),
      );
      details.push(t("server-review.plan"));
    } else {
      details.push(t("server-review.verdictTarget", target));
      const records = effective(this.checks(r.id));
      const canRepair =
        repairBatches(this.checks(r.id, false)) < 2 &&
        records.some(scriptFault);
      if (canRepair) details.push(t("server-review.correct"));
      details.push(
        t("server-review.verdict", {
          plan: r.plan,
          checks: JSON.stringify(
            records.map((c) => ({
              id: c.id,
              criterion: c.criterion,
              kind: c.kind,
              language: c.language,
              status: c.status,
              exitCode: c.exitCode,
              ...(canRepair && scriptFault(c)
                ? { repairable: true, script: c.script }
                : {}),
              output: c.output?.slice(-1500),
            })),
          ),
        }),
      );
    }
    return details.join("\n\n");
  }
  plan(actor: string, args: any) {
    const r = this.current(actor, args);
    const plan = z.string().trim().min(10).max(4000).safeParse(args.plan);
    const level = args.level ?? r.level;
    if (r.status !== "planning") invalid("plan_already_submitted");
    if (!plan.success) invalid("plan_length_10_to_4000");
    if (!Levels.safeParse(level).success || level < r.level)
      invalid("plan_level_below_required");
    // L1/L2 have already received the report. They may run more checks,
    // but a plan written now cannot qualify as an independent L3 plan.
    if (r.review_policy === "adaptive" && r.level !== "L3" && level === "L3")
      invalid("blind_plan_requires_initial_L3");
    if (r.plan && (r.plan !== redact(plan.data) || r.level !== level))
      invalid("plan_already_fixed");
    this.s.run(
      "UPDATE orchestration_reviews SET plan=?,level=?,updated=? WHERE id=?",
      redact(plan.data),
      level,
      Date.now(),
      r.id,
    );
    const worker = this.s.one(
      "SELECT id,summary,evidence,files FROM orchestration_reports WHERE id=?",
      r.ready_id,
    );
    return {
      level,
      snapshotId: r.digest,
      worker: {
        ...worker,
        summary: brief(worker.summary),
        evidence: brief(worker.evidence),
      },
      files: readJson(r.manifest),
    };
  }
  // Add a file to this review only. Never let an extension silently
  // substitute changed bytes for a file that was already inspected.
  private async extend(actor: string, args: any, r: any) {
    if (args.path.startsWith("@shared/")) invalid("share_unavailable");
    if (r.round === 2 || r.status !== "planning") invalid("version_locked");
    const paths: string[] = readJson(r.paths);
    if (
      paths.length >= 100 ||
      paths.some(
        (p) => args.path.startsWith(p + "/") || p.startsWith(args.path + "/"),
      )
    )
      invalid("snapshot_path");
    const source = id();
    const out = await this.invoke(r, "freeze", {
      reviewId: source,
      digest: undefined,
      paths: [...paths, args.path],
      probeRuntime: !r.runtime_info,
    });
    const live = this.current(actor, args);
    if (
      live.digest !== r.digest ||
      live.id !== r.id ||
      live.status !== "planning"
    )
      invalid("scope_changed_retry_read");
    if (out.state !== "done" || !out.digest || !out.files || out.gaps?.length)
      invalid(out.reason ?? out.gaps?.[0]?.reason ?? "snapshot_read");
    const old = readJson(r.manifest);
    const byPath = new Map(out.files.map((f) => [f.path, f.sha256]));
    if (
      out.files.length !== old.length + 1 ||
      !byPath.has(args.path) ||
      old.some((f: any) => byPath.get(f.path) !== f.sha256)
    )
      invalid("snapshot_stale");
    this.s.run(
      "UPDATE orchestration_reviews SET source_id=?,paths=?,digest=?,manifest=?,runtime_info=coalesce(runtime_info,?),updated=? WHERE id=?",
      source,
      JSON.stringify([...paths, args.path]),
      out.digest,
      JSON.stringify(out.files),
      out.runtimeInfo ? JSON.stringify(out.runtimeInfo) : null,
      Date.now(),
      r.id,
    );
    return this.current(actor, args);
  }

  async read(actor: string, args: any) {
    let r = this.current(actor, args);
    if (
      r.review_policy !== "adaptive" &&
      (args.action !== undefined || args.query !== undefined)
    )
      invalid("snapshot_path");
    if (r.review_policy === "adaptive") {
      args = { criterion: 1, ...args };
      if (
        !Number.isSafeInteger(args.offset ?? 0) ||
        (args.offset ?? 0) < 0 ||
        !Number.isSafeInteger(args.criterion) ||
        args.criterion < 1 ||
        args.criterion > readJson(r.criteria).length
      )
        invalid("snapshot_path");
      if (args.action === "list") {
        if (
          typeof args.path !== "string" ||
          (args.path !== "." && !Paths.safeParse([args.path]).success) ||
          (args.query !== undefined &&
            (typeof args.query !== "string" || args.query.length > 120))
        )
          invalid("snapshot_path");
        const out = await this.invoke(r, "list", {
          path: args.path,
          query: args.query,
          offset: args.offset ?? 0,
        });
        this.current(actor, args);
        if (out.state !== "done") invalid(out.reason ?? "snapshot_read");
        return { entries: out.entries, nextOffset: out.nextOffset };
      }
      if (
        !Paths.safeParse([args.path]).success ||
        !["read", "inspect"].includes(args.action ?? "read")
      )
        invalid("snapshot_path");
      if (!readJson(r.manifest).some((f: any) => f.path === args.path))
        r = await this.extend(actor, args, r);
    }
    if (
      !Number.isSafeInteger(args.criterion) ||
      args.criterion < 1 ||
      args.criterion > readJson(r.criteria).length ||
      typeof args.path !== "string" ||
      !readJson(r.manifest).some((f: any) => f.path === args.path) ||
      !Number.isSafeInteger(args.offset ?? 0) ||
      (args.offset ?? 0) < 0
    )
      invalid("snapshot_path");
    const response = await this.invoke(r, "read", {
      path: args.path,
      ...(r.review_policy === "adaptive" && args.action === "inspect"
        ? { metadataOnly: true }
        : {}),
      offset: args.offset ?? 0,
    });
    if (response.state !== "done") invalid(response.reason ?? "snapshot_read");
    if (this.current(actor, args).digest !== r.digest)
      invalid("scope_changed_retry_read");
    const file = readJson(r.manifest).find((f: any) => f.path === args.path);
    const evidenceId = id(),
      now = Date.now();
    const output = JSON.stringify({
      path: args.path,
      offset: args.offset ?? 0,
      nextOffset: response.nextOffset ?? null,
      ...(r.review_policy === "adaptive"
        ? {
            sha256: file.sha256,
            size: file.size,
            metadataOnly: !!response.metadataOnly,
            bytes: Buffer.byteLength(response.text ?? ""),
          }
        : {}),
    });
    if (args.resolves !== undefined) {
      const gaps: Gap[] = readJson(r.gaps) ?? [];
      const gap = gaps.find((g) => g.path === args.resolves);
      if (
        r.review_policy !== "adaptive" ||
        !gap ||
        r.round === 2 ||
        !["snapshot_missing", "snapshot_ambiguous"].includes(gap.reason) ||
        args.path.startsWith("@shared/") ||
        !satisfiesRead({
          id: evidenceId,
          status: "passed",
          kind: "read",
          language: "file",
          criterion: args.criterion,
          output,
        })
      )
        invalid("invalid_file_resolution");
      if (
        args.path.split("/").at(-1) !== gap.path.split("/").at(-1) &&
        !this.dialog(r.task_id, r.ready_id).some((d) =>
          d.answer?.includes(args.path),
        )
      )
        invalid("clarify_file_resolution");
      gap.resolvedPath = args.path;
      this.s.run(
        "UPDATE orchestration_reviews SET gaps=? WHERE id=?",
        JSON.stringify(gaps),
        r.id,
      );
    }
    const prev = this.s.one(
      "SELECT id FROM orchestration_checks WHERE review_id=? AND kind='read' AND output=? AND criterion=? AND source_check IS NULL",
      r.id,
      output,
      args.criterion,
    );
    if (!prev) {
      if (
        this.s.one(
          "SELECT count(*) n FROM orchestration_checks WHERE review_id=? AND kind='read' AND source_check IS NULL",
          r.id,
        ).n >= 128
      )
        invalid("read_budget");
      this.s.run(
        `INSERT INTO orchestration_checks(id,review_id,assignment_id,criterion,kind,language,status,started,ended,output,hash)
        VALUES(?,?,?,?,'read','file','passed',?,?,?,?)`,
        evidenceId,
        r.id,
        args.assignmentId,
        args.criterion,
        now,
        now,
        output,
        hash(response.text ?? ""),
      );
    }
    return {
      snapshotId: r.digest,
      evidenceId: prev?.id ?? evidenceId,
      text: brief(response.text ?? ""),
      ...(r.review_policy === "adaptive"
        ? { file, metadataOnly: !!response.metadataOnly }
        : {}),
      nextOffset: response.nextOffset,
    };
  }

  submit(actor: string, args: any) {
    const r = this.current(actor, args);
    const adaptive = r.review_policy === "adaptive";
    if (r.standard_review && !r.digest) invalid("inspect_input_before_check");
    if (!r.plan && (!adaptive || r.level === "L3"))
      invalid("submit_plan_before_checks");
    if (r.level === "L1" && !adaptive) invalid("L1_use_review_read");
    if (
      !Array.isArray(args.checks) ||
      !args.checks.length ||
      args.checks.length > 12
    )
      invalid("checks_count_1_to_12");
    if (
      adaptive &&
      !readJson(r.manifest).length &&
      r.paths === "[]" &&
      !r.review_runtime
    )
      invalid("read_input_before_checks");
    const count = readJson(r.criteria).length;
    const batch = (args.checks as unknown[]).map((value, i) => {
      const parsed = check.safeParse(value);
      if (!parsed.success) {
        const field = String(parsed.error.issues[0].path[0] || "object");
        const rules: Record<string, string> = {
          criterion: "1.." + count,
          kind: "test | counterexample | recompute",
          language: "python | sh | sql",
          timeoutSec: "1..600",
          script: "non_empty_string",
          replacesCheckId: "check_id",
        };
        badCheck(i, field, rules[field] || "invalid_fields");
      }
      const c = parsed.data;
      if (c.criterion > count) badCheck(i, "criterion", "1.." + count);
      if (c.script.includes("\x00")) badCheck(i, "script", "NUL");
      if (Buffer.byteLength(c.script) > 12288)
        badCheck(i, "script", "UTF-8 > 12288 B");
      if (sensitiveScript(c.script, c.language))
        badCheck(i, "script", "sensitive_value");
      return c;
    });
    const runtime = this.s.one(
      "SELECT review_runtime FROM orchestration_tasks WHERE id=?",
      r.task_id,
    )?.review_runtime;
    if (
      batch.some(
        (c) =>
          (runtime && c.language !== runtime) ||
          (c.language === "sql" &&
            this.inputs(r.task_id).some(
              (i) =>
                i.size > 32 << 20 ||
                (adaptive && i.path === "@shared/" + i.name),
            )),
      )
    )
      invalid("requirement_conflict_runtime");
    let reason: string | null = null;
    // Ordinary reviewers may request another independent check after seeing
    // the results. Keep the whole history; nothing is silently replaced.
    if (
      r.status === "verdict" &&
      (!r.standard_review || batch.some((c) => c.replacesCheckId !== undefined))
    ) {
      if (
        (!adaptive || args.snapshotId !== undefined) &&
        args.snapshotId !== r.digest
      )
        invalid("repair_snapshot_mismatch");
      const note = z
        .string()
        .trim()
        .min(10)
        .max(500)
        .safeParse(args.repairReason);
      if (!note.success || redact(note.data) !== note.data)
        invalid("repairReason_required_10_to_500");
      reason = note.data;
      const existing = this.checks(r.id);
      if (adaptive ? !canCorrect(existing) : repairBatches(existing) >= 2)
        invalid("repair_limit_reached");
      const faults = effective(existing).filter(
        (c) => scriptFault(c) || (adaptive && adaptiveFault(c)),
      );
      const seen = new Set<string>();
      for (const [i, c] of batch.entries()) {
        const prev = faults.find((p) => p.id === c.replacesCheckId);
        if (
          !prev ||
          seen.has(prev.id) ||
          prev.criterion !== c.criterion ||
          prev.kind !== c.kind ||
          prev.language !== c.language ||
          !compatibleRepair(prev, c.script) ||
          prev.script === c.script
        )
          badCheck(i, "replacesCheckId", "invalid_repair_target");
        seen.add(prev.id);
      }
      if (!adaptive && seen.size !== faults.length)
        invalid("repair_all_script_faults_in_one_batch");
    } else {
      if (
        args.repairReason !== undefined ||
        batch.some((c) => c.replacesCheckId !== undefined)
      )
        invalid("repair_only_at_verdict");
      if (args.snapshotId !== undefined && args.snapshotId !== r.digest)
        invalid("snapshot_mismatch");
      const missing = Array.from({ length: count }, (_, i) => i + 1).filter(
        (n) => !batch.some((c) => c.criterion === n),
      );
      if (missing.length && (!adaptive || r.level === "L3"))
        invalid("missing_criteria_" + missing.join("_"));
      if (r.level === "L3" && !batch.some((c) => c.kind === "counterexample"))
        invalid("L3_counterexample_required");
    }
    for (const c of batch)
      this.s.run(
        "INSERT INTO orchestration_checks(id,review_id,assignment_id,criterion,kind,language,status,script,timeout,hash,replaces_id,repair_reason,input_versions) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?,?)",
        id(),
        r.id,
        r.assignment_id,
        c.criterion,
        c.kind,
        c.language,
        c.script,
        c.timeoutSec,
        hash(c.script),
        c.replacesCheckId ?? null,
        reason,
        adaptive ? hash(r.manifest) : null,
      );
    this.yield(r, "checking", "verification", args);
    return {
      submitted: true,
      reviewId: r.id,
      checks: this.checks(r.id, false),
      next: ownerT()("server-review.submitted"),
    };
  }
  // A lost MCP response must not enqueue another script or publish another verdict.
  // Only acknowledge the exact request on the original actor/assignment.
  duplicate(actor: string, tool: string, args: any) {
    if (!args.assignmentId || !args.taskId) return;
    const row = this.s.one(
      `SELECT review_id,receipt_hash FROM orchestration_assignments
      WHERE id=? AND actor_session=? AND task_id=? AND status='ended' AND review_id IS NOT NULL`,
      String(args.assignmentId),
      actor,
      String(args.taskId),
    );
    if (
      !row?.receipt_hash ||
      row.receipt_hash !== hash(JSON.stringify([tool, args]))
    )
      return;
    return { duplicate: true, submitted: true, reviewId: row.review_id };
  }
  private yield(r: any, status: string, reason: string, args: any) {
    const now = Date.now();
    this.s.run(
      "UPDATE orchestration_reviews SET status=?,updated=? WHERE id=?",
      status,
      now,
      r.id,
    );
    const receipt = hash(
      JSON.stringify([
        status === "checking" ? "orchestrator_review_submit" : "orchestrator_report",
        args,
      ]),
    );
    this.s.run(
      "UPDATE orchestration_assignments SET status='ended',ended=?,report_error=NULL,report_error_at=NULL,receipt_hash=? WHERE id=?",
      now,
      receipt,
      r.assignment_id,
    );
    this.s.run(
      "UPDATE orchestration_tasks SET status='reviewing',wait_reason=?,updated=? WHERE id=?",
      reason,
      now,
      r.task_id,
    );
  }

  verdict(actor: string, args: any) {
    const r = this.current(actor, args);
    let status = args.status;
    if (r.standard_review && status !== "blocked") {
      if (!["approved", "rejected"].includes(status))
        invalid("review_decision_required");
      const summary = brief(String(args.summary).trim());
      const evidence = brief(String(args.evidence ?? ""));
      // No host-produced pass rows or file receipts. A single rejection is
      // still tracked for loop protection; the reviewer owns the decision.
      const submission = JSON.stringify({
        assignmentId: r.assignment_id,
        actor,
        status,
        summary,
        evidence,
      });
      this.s.run(
        "UPDATE orchestration_reviews SET submission=?,results='[]' WHERE id=?",
        submission,
        r.id,
      );
      this.yield(r, "validating", "validating", args);
      this.complete({ ...r, submission, results: "[]" });
      return;
    }
    if (status === "blocked" && (r.standard_review || !args.results)) {
      this.yield(r, "blocked", "review_blocked", args);
      const reportId = id();
      this.s.run(
        `INSERT INTO orchestration_reports(id,task_id,attempt,actor_session,status,summary,evidence,files,created,assignment_id)
        VALUES(?,?,?,?,'blocked',?,?,'[]',?,?)`,
        reportId,
        r.task_id,
        r.attempt,
        actor,
        brief(args.summary),
        brief(String(args.evidence || "")),
        Date.now(),
        r.assignment_id,
      );
      this.s.run(
        "UPDATE orchestration_assignments SET report_id=? WHERE id=?",
        reportId,
        r.assignment_id,
      );
      this.s.run(
        "UPDATE orchestration_reviews SET verdict_id=? WHERE id=?",
        reportId,
        r.id,
      );
      this.block(r, "review_blocked", brief(args.summary));
      return;
    }
    const adaptive = r.review_policy === "adaptive";
    const reportOnly =
      adaptive &&
      r.level !== "L3" &&
      !r.review_runtime &&
      ["auto", "report"].includes(r.review_requirement) &&
      readJson(r.manifest).length === 0;
    if (reportOnly) {
      // Bind the immutable delivery displayed in the prompt, without claiming
      // a file was read or a script ran. This cannot meet read/run requirements.
      for (const [n] of readJson(r.criteria).entries()) {
        const now = Date.now();
        this.s.run(
          "INSERT INTO orchestration_checks(id,review_id,assignment_id,criterion,kind,language,status,started,ended,output,hash) VALUES(?,?,?,?,'report','report','passed',?,?,?,?)",
          id(),
          r.id,
          r.assignment_id,
          n + 1,
          now,
          now,
          JSON.stringify({ reportId: r.ready_id }),
          r.digest,
        );
      }
    }
    const checks = effective(this.checks(r.id));
    const parsed = results.safeParse(
      adaptive ? adaptiveRows(r, args, checks) : args.results,
    );
    if (
      (!r.plan && (!adaptive || r.level === "L3")) ||
      !parsed.success ||
      ((!adaptive || args.snapshotId !== undefined) &&
        args.snapshotId !== r.digest) ||
      !["approved", "rejected", "blocked"].includes(status)
    )
      invalid("plan_snapshot_and_results_required");
    const rows = parsed.data.map((row) => ({
      ...row,
      issue:
        row.issue ??
        (row.status === "pass"
          ? "passed"
          : row.status === "fail"
            ? "product_defect"
            : "input_missing"),
    }));
    const count = readJson(r.criteria).length;
    for (const row of rows) {
      const expected =
        row.issue === "passed" || row.issue === "advisory"
          ? "pass"
          : row.issue === "product_defect"
            ? "fail"
            : "unverified";
      if (row.status !== expected) invalid("issue_status_conflict");
      if (
        row.status === "fail" &&
        !checks.some(
          (c) =>
            row.evidenceIds.includes(c.id) &&
            !scriptFault(c) &&
            (!adaptive ||
              (!adaptiveFault(c) &&
                (satisfiesRead(c) ||
                  (reportOnly &&
                    c.kind === "report" &&
                    row.note.trim().length >= 10)) &&
                (!c.source_check || c.status === "failed"))) &&
            ["passed", "failed"].includes(c.status),
        )
      )
        invalid("specific_defect_required");
    }
    if (status === "blocked" && rows.some((row) => row.status === "fail"))
      status = "rejected";
    if (
      rows.length !== count ||
      new Set(rows.map((c) => c.criterion)).size !== count ||
      !rows.every(
        (row) =>
          row.criterion <= count &&
          (row.status === "unverified" ||
            !!row.evidenceIds.length ||
            (adaptive && row.status === "pass" && r.level !== "L3")) &&
          row.evidenceIds.every((key) =>
            checks.some(
              (c) =>
                c.id === key &&
                c.criterion === row.criterion &&
                (["passed", "failed"].includes(c.status) ||
                  (c.status === "blocked" && row.status === "unverified")),
            ),
          ),
      )
    )
      invalid("evidence_scope");
    if (status === "approved") {
      if (adaptive) {
        if ((readJson(r.gaps) ?? []).some((g: Gap) => !g.resolvedPath))
          invalid("unresolved_delivery_paths");
        if (!adaptiveApproval(r, rows, checks))
          invalid("mandatory_verification_incomplete");
        if (r.attempt > 1) {
          const previous = this.s.one(
            "SELECT results FROM orchestration_reviews WHERE task_id=? AND attempt=? AND status='rejected' ORDER BY rowid DESC LIMIT 1",
            r.task_id,
            r.attempt - 1,
          );
          for (const old of readJson(previous?.results) ?? []) {
            if (old.status !== "fail") continue;
            const current = rows.find((row) => row.criterion === old.criterion);
            if (
              !checks.some(
                (c) =>
                  current?.evidenceIds.includes(c.id) &&
                  !c.source_check &&
                  c.status === "passed" &&
                  (satisfiesRead(c) || (reportOnly && c.kind === "report")),
              )
            )
              invalid("repair_requires_fresh_evidence_" + old.criterion);
          }
        }
      } else if (
        (r.level !== "L1" && r.status !== "verdict") ||
        rows.some(
          (row) =>
            row.status !== "pass" ||
            !checks.some(
              (c) =>
                row.evidenceIds.includes(c.id) &&
                c.status === "passed" &&
                (r.level === "L1" || c.kind !== "read"),
            ),
        ) ||
        checks.some((c) => c.status !== "passed") ||
        (r.level === "L3" &&
          !checks.some(
            (c) =>
              c.kind === "counterexample" &&
              rows.some((row) => row.evidenceIds.includes(c.id)),
          ))
      )
        invalid("mandatory_verification_incomplete");
    } else if (status === "blocked") {
      if (!rows.some((row) => row.status === "unverified"))
        invalid("unverified_required");
    } else if (!rows.some((row) => row.status === "fail"))
      invalid("specific_defect_required");
    const outputs = evidencedOutputs(r, rows, checks);
    if (!outputs) invalid("invalid_output_evidence");
    const gaps = rows
      .filter((row) => row.status === "unverified")
      .map((row) => "#" + row.criterion + " [" + row.issue + "] " + row.note)
      .join("\n");
    const summary = brief(
      [gaps, args.summary.trim()].filter(Boolean).join("\n"),
    );
    const evidence = [
      brief(String(args.evidence || "")),
      ...rows.map(
        (row) =>
          `#${row.criterion} [${row.status}] [${row.issue}] ${row.note} (${row.evidenceIds.join(", ")})`,
      ),
    ]
      .filter(Boolean)
      .join("\n");
    this.s.run(
      "UPDATE orchestration_reviews SET submission=?,results=? WHERE id=?",
      JSON.stringify({
        assignmentId: r.assignment_id,
        outputs,
        actor,
        status,
        summary,
        evidence,
      }),
      JSON.stringify(rows),
      r.id,
    );
    this.yield(r, "validating", "validating", args);
  }

  fail(task: any, reason: string) {
    this.s.run(
      `UPDATE orchestration_reviews SET status='blocked',reason=?,updated=? WHERE task_id=? AND status IN ${active}`,
      reason,
      Date.now(),
      task.id,
    );
  }
  cancel(taskId: string) {
    this.s.run(
      `UPDATE orchestration_reviews SET status='cancelled',updated=? WHERE task_id=? AND status IN ${active}`,
      Date.now(),
      taskId,
    );
    this.s.run(
      "UPDATE orchestration_checks SET status='cancelled',ended=? WHERE status='queued' AND review_id IN (SELECT id FROM orchestration_reviews WHERE task_id=?)",
      Date.now(),
      taskId,
    );
  }
  private block(r: any, code: string, detail?: string, cause?: string) {
    const stale = ["snapshot_stale", "snapshot_invalid"].includes(code);
    const now = Date.now();
    this.s.run(
      "UPDATE orchestration_reviews SET status=?,reason=?,updated=? WHERE id=?",
      stale ? "stale" : "blocked",
      code,
      now,
      r.id,
    );
    if (
      this.s.one(
        "SELECT review_policy FROM orchestration_tasks WHERE id=?",
        r.task_id,
      )?.review_policy === "adaptive"
    ) {
      parkReview(
        this.s,
        r.task_id,
        stale ? "snapshot_stale" : code,
        (detail || code).slice(0, 240),
        this.notify,
        { cause },
      );
      return;
    }
    this.s.run(
      "UPDATE orchestration_tasks SET status='failed',wait_reason=?,wait_detail=?,updated=? WHERE id=?",
      stale ? "snapshot_stale" : "review_blocked",
      (detail || code).slice(0, 240),
      now,
      r.task_id,
    );
    this.notify(
      this.s.one("SELECT * FROM orchestration_tasks WHERE id=?", r.task_id),
    );
  }
  private complete(r: any) {
    const sub = readJson(r.submission);
    const a = this.s.one(
      `SELECT a.id,t.cross_review,t.acceptance_mode FROM orchestration_assignments a JOIN orchestration_reviews v ON v.id=a.review_id
      JOIN orchestration_tasks t ON t.id=a.task_id AND t.attempt=a.attempt
      JOIN orchestration_runs x ON x.id=t.run_id AND (CASE WHEN v.round=2 THEN x.second_reviewer ELSE COALESCE(v.reviewer_session,x.reviewer_session) END)=a.actor_session
      AND (a.actor_session IN (x.reviewer_session,x.second_reviewer) OR a.actor_session IN (SELECT value FROM json_each(x.review_pool)))
      JOIN jobs j ON j.id=a.job_id
      WHERE a.id=? AND a.actor_session=? AND a.review_id=? AND a.ready_report_id=? AND a.status='ended'
      AND a.report_id IS NULL AND j.cancel=0 AND x.status='active' AND t.status='reviewing'`,
      sub.assignmentId,
      sub.actor,
      r.id,
      r.ready_id,
    );
    if (!a) return this.block(r, "stale_assignment");
    const verdictId = id(),
      now = Date.now();
    const secondRequired =
      sub.status === "approved" &&
      a.cross_review &&
      r.level === "L3" &&
      r.round === 1;
    if (
      r.round === 2 &&
      !this.s.one(
        `SELECT 1 FROM orchestration_reviews v JOIN orchestration_reports p ON p.id=v.verdict_id
      WHERE v.task_id=? AND v.attempt=? AND v.round=1 AND v.status='confirmed' AND v.digest=? AND v.ready_id=? AND p.actor_session<>?`,
        r.task_id,
        r.attempt,
        r.digest,
        r.ready_id,
        sub.actor,
      )
    )
      return this.block(r, "cross_review_missing");
    this.s.run(
      `INSERT INTO orchestration_reports(id,task_id,attempt,actor_session,status,summary,evidence,files,created,assignment_id)
      VALUES(?,?,?,?,?,?,?,'[]',?,?)`,
      verdictId,
      r.task_id,
      r.attempt,
      sub.actor,
      secondRequired ? "progress" : sub.status,
      sub.summary,
      sub.evidence,
      now,
      sub.assignmentId,
    );
    this.s.run(
      "UPDATE orchestration_assignments SET report_id=? WHERE id=?",
      verdictId,
      sub.assignmentId,
    );
    this.s.run(
      "UPDATE orchestration_reviews SET status=?,verdict_id=?,updated=? WHERE id=?",
      secondRequired ? "confirmed" : sub.status,
      verdictId,
      now,
      r.id,
    );
    if (secondRequired) {
      this.s.run(
        "UPDATE orchestration_tasks SET status='ready',wait_reason='reviewer',updated=? WHERE id=?",
        now,
        r.task_id,
      );
      return;
    }
    this.s.run(
      "UPDATE orchestration_tasks SET review_outputs='[]',review_output_version=NULL WHERE id=?",
      r.task_id,
    );
    if (sub.outputs?.length) {
      const version = {
        reviewId: r.id,
        readyId: r.ready_id,
        attempt: r.attempt,
        digest: r.digest,
        files: readJson(r.manifest).filter((f: any) =>
          sub.outputs.includes(f.path),
        ),
      };
      this.s.run(
        "UPDATE orchestration_tasks SET review_outputs=?,review_output_version=? WHERE id=?",
        JSON.stringify(sub.outputs),
        JSON.stringify(version),
        r.task_id,
      );
    }
    if (sub.status === "blocked") {
      const gap = readJson(r.results).find(
        (row: any) => row.status === "unverified",
      );
      return this.block(r, gap?.issue || "review_blocked", sub.summary);
    }
    const confirm = a.acceptance_mode === "main";
    let repairAdvisory = false;
    if (sub.status === "rejected") {
      const task = this.s.one(
        "SELECT * FROM orchestration_tasks WHERE id=?",
        r.task_id,
      );
      if (task.review_policy === "adaptive") {
        const progress = repairDisposition(
          task,
          task.standard_review
            ? [{ criterion: 1, status: "fail", note: sub.summary }]
            : readJson(r.results),
        );
        // Repeated defects are a signal to the main, never a new business verdict.
        repairAdvisory = !confirm && progress.advisory;
        this.s.run(
          "UPDATE orchestration_tasks SET repair_count=repair_count+1,repair_streak=?,repair_window=?,repair_signature=?,rework_scope=NULL,dependency_gate=NULL,status=?,wait_reason=?,updated=? WHERE id=?",
          progress.repair_streak,
          progress.repair_window,
          progress.repair_signature,
          confirm ? "decision" : "queued",
          confirm ? "main_decision" : "repair",
          now,
          r.task_id,
        );
      } else
        this.s.run(
          `UPDATE orchestration_tasks SET repair_count=repair_count+1,rework_scope=NULL,dependency_gate=NULL,
        status=CASE WHEN acceptance_mode='main' THEN 'decision' ELSE 'queued' END,
        wait_reason=CASE WHEN acceptance_mode='main' THEN 'main_decision' ELSE 'repair' END,updated=? WHERE id=?`,
          now,
          r.task_id,
        );
    } else
      this.s.run(
        "UPDATE orchestration_tasks SET status=?,wait_reason=?,wait_detail=NULL,updated=? WHERE id=?",
        confirm ? "decision" : "approved",
        confirm ? "main_decision" : null,
        now,
        r.task_id,
      );
    const updated = this.s.one(
      "SELECT * FROM orchestration_tasks WHERE id=?",
      r.task_id,
    );
    this.notify({
      ...updated,
      repairAdvisory:
        repairAdvisory ||
        (!confirm &&
          updated.review_policy === "classic" &&
          sub.status === "rejected" &&
          updated.repair_count % 3 === 0),
    });
  }
  dependencies(task: any, deps: any[]) {
    return prepareDependencies(this.s, task, deps);
  }
  private live(r: any) {
    return this.s.one(
      `SELECT 1 FROM orchestration_reviews v JOIN orchestration_tasks t ON t.id=v.task_id AND t.attempt=v.attempt
      WHERE v.id=? AND v.status=? AND t.status='reviewing'`,
      r.id,
      r.status,
    );
  }
  private async advance(r: any) {
    const adaptive =
      this.s.one(
        "SELECT review_policy FROM orchestration_tasks WHERE id=?",
        r.task_id,
      )?.review_policy === "adaptive";
    const freeze = r.status === "freezing" && !r.digest;
    const result = await this.invoke(
      r,
      freeze ? "freeze" : "compare",
      freeze ? { paths: readJson(r.paths) } : {},
    );
    this.s.atomic(() => {
      if (!this.live(r)) return;
      if (
        result.state !== "done" ||
        !result.digest ||
        (r.digest && result.digest !== r.digest) ||
        (freeze &&
          (!result.files ||
            (!result.files.length &&
              (!adaptive || (r.paths !== "[]" && !result.gaps?.length)))))
      ) {
        const reason = result.reason || "snapshot_invalid";
        if (
          !freeze ||
          reason === "snapshot_stale" ||
          reason === "snapshot_invalid"
        )
          return this.block(r, reason);
        const category = [
          "snapshot_missing",
          "input_hash_mismatch",
          "snapshot_empty",
        ].includes(reason)
          ? "input_missing"
          : [
                "sql_input_limit",
                "sql_invalid_csv",
                "snapshot_paths",
                "input_scope_conflict",
                "snapshot_limit",
                "snapshot_path",
                "snapshot_sensitive",
                "verification_request_limit",
              ].includes(reason)
            ? "requirement_conflict"
            : "environment_error";
        return this.block(
          r,
          category,
          ownerT()("server-review.preflight", {
            category,
            reason,
            inputs:
              this.inputs(r.task_id)
                .map((i) => i.name)
                .join(", ") || r.paths,
          }),
          reason,
        );
      }
      if (r.status === "validating") return this.complete(r);
      if (freeze) {
        if (adaptive && (result.gaps?.length || result.corrections?.length)) {
          const changes = new Map(
            (result.corrections ?? []).map((c) => [c.from, c.to]),
          );
          const missing = new Set((result.gaps ?? []).map((g) => g.path));
          const paths = readJson(r.paths)
            .filter(
              (p: string) =>
                !missing.has(p) ||
                result.files?.some((f) => f.path.startsWith(p + "/")),
            )
            .map((p: string) => changes.get(p) ?? p);
          const gaps = [
            ...(result.gaps ?? []),
            ...(result.corrections ?? []).map((c) => ({
              path: c.from,
              resolvedPath: c.to,
              reason: "corrected",
            })),
          ];
          this.s.run(
            "UPDATE orchestration_reviews SET paths=?,gaps=? WHERE id=?",
            JSON.stringify([...new Set(paths)]),
            JSON.stringify(gaps),
            r.id,
          );
        }
        if (adaptive && result.runtimeInfo)
          this.s.run(
            "UPDATE orchestration_reviews SET runtime_info=? WHERE id=?",
            JSON.stringify(result.runtimeInfo),
            r.id,
          );
        if (result.sqlOnly && !adaptive)
          this.s.run(
            "UPDATE orchestration_tasks SET review_runtime='sql' WHERE id=? AND review_runtime IS NULL",
            r.task_id,
          );
        const pins = this.inputs(r.task_id).map((i) => ({
          i,
          file: result.files!.find((f) => f.path === i.path),
        }));
        for (const { i, file } of pins)
          if (!file || (i.sha256 && file.sha256 !== i.sha256))
            return this.block(
              r,
              "input_missing",
              "input_hash_mismatch " + i.name,
            );
        for (const { i, file } of pins)
          this.s.run(
            `UPDATE orchestration_review_inputs SET sha256=?,size=? WHERE name=? AND run_id=(SELECT run_id FROM orchestration_tasks WHERE id=?)`,
            file!.sha256,
            file!.size,
            i.name,
            r.task_id,
          );
      }
      if (freeze && adaptive && r.attempt > 1 && r.level !== "L3")
        this.reuseReads(r, result.files ?? []);
      this.s.run(
        "UPDATE orchestration_reviews SET status='planning',digest=?,manifest=?,updated=? WHERE id=?",
        result.digest,
        freeze ? JSON.stringify(result.files) : r.manifest,
        Date.now(),
        r.id,
      );
      this.s.run(
        "UPDATE orchestration_tasks SET status='ready',wait_reason='reviewer' WHERE id=?",
        r.task_id,
      );
    });
  }

  // A file read proves exactly the bytes that were examined. Never carry a
  // program result through a worker repair: scripts may depend on other inputs.
  private reuseReads(r: any, files: NonNullable<VerificationResult["files"]>) {
    const prev = this.s.one(
      "SELECT * FROM orchestration_reviews WHERE task_id=? AND attempt=? AND status='rejected' AND criteria=? AND level=? ORDER BY rowid DESC LIMIT 1",
      r.task_id,
      r.attempt - 1,
      r.criteria,
      r.level,
    );
    if (!prev?.results) return;
    const passed = new Set<string>(
      readJson(prev.results)
        .filter((row: any) => row.status === "pass")
        .flatMap((row: any) => row.evidenceIds),
    );
    const digests = new Map(files.map((f) => [f.path, f.sha256]));
    for (const c of this.checks(prev.id)) {
      if (
        c.kind !== "read" ||
        c.status !== "passed" ||
        !passed.has(c.id) ||
        !satisfiesRead(c)
      )
        continue;
      const read = readJson(c.output);
      if (!read?.sha256 || digests.get(read.path) !== read.sha256) continue;
      // Preserve the actual actor, original timestamps and receipt chain.
      this.s.run(
        "INSERT INTO orchestration_checks(id,review_id,assignment_id,criterion,kind,language,status,started,ended,output,hash,source_check) VALUES(?,?,?,?,'read','file','passed',?,?,?,?,?)",
        id(),
        r.id,
        c.assignment_id,
        c.criterion,
        c.started,
        c.ended,
        c.output,
        c.hash,
        c.source_check ?? c.id,
      );
    }
  }

  private async runCheck(c: any) {
    const cancelling = c.review_status !== "checking";
    const op = cancelling ? "cancel" : c.status === "queued" ? "run" : "poll";
    const now = Date.now();
    if (op === "run")
      this.s.run(
        "UPDATE orchestration_checks SET status='running',started=? WHERE id=? AND status='queued'",
        now,
        c.check_id,
      );
    const response = await this.invoke(c, op, {
      checkId: c.check_id,
      language: c.language,
      script: c.script,
      timeoutSec: c.timeout,
    });
    if (!cancelling && !this.live({ id: c.id, status: "checking" })) return;
    if (
      !cancelling &&
      response.state === "running" &&
      Date.now() - (c.started || now) < (c.timeout + 90) * 1000
    )
      return;
    const blocked =
      response.state !== "done" || !Number.isSafeInteger(response.exitCode);
    const status = cancelling
      ? "cancelled"
      : blocked
        ? "blocked"
        : response.exitCode === 0
          ? "passed"
          : "failed";
    const output = brief(
      blocked
        ? (response.reason ?? "verification_timeout")
        : (response.output ?? ""),
    );
    this.s.run(
      `UPDATE orchestration_checks SET status=?,output=?,started=COALESCE(?,started),ended=?,exit_code=?,hash=?
      WHERE id=? AND status='running'`,
      status,
      output,
      response.started ?? null,
      response.ended ?? Date.now(),
      response.exitCode ?? null,
      hash(
        JSON.stringify([
          c.digest,
          c.check_id,
          c.hash,
          response.exitCode,
          output,
        ]),
      ),
      c.check_id,
    );
  }

  // Durable queue, process-local concurrency limit. A new host polls a claimed
  // check by its exact id. It never replays the worker or blindly reruns a script.
  pump() {
    return (this.pumping ??= this.sweep().finally(() => {
      this.pumping = undefined;
    }));
  }
  async drain() {
    await this.pumping;
  }
  private async sweep() {
    const jobs = this.s
      .all(`SELECT v.id,v.task_id,v.source_id,v.digest,v.status review_status,c.id check_id,c.language,c.script,c.status,c.timeout,c.started,c.hash
      FROM orchestration_checks c JOIN orchestration_reviews v ON v.id=c.review_id
      WHERE c.status='running' OR (c.status='queued' AND v.status='checking') ORDER BY (c.status='running') DESC, c.rowid LIMIT 3`);
    const actions = this.s.all(
      "SELECT * FROM orchestration_reviews WHERE status IN ('freezing','validating') ORDER BY updated LIMIT 3",
    );
    const waiting = pendingDependencies(this.s);
    const probe = probeMissingInput(this.s, this.invoke.bind(this));
    if (
      !jobs.length &&
      !actions.length &&
      !waiting.length &&
      !probe &&
      !this.s.one(
        "SELECT 1 FROM orchestration_reviews WHERE status='checking' LIMIT 1",
      )
    )
      return;
    await Promise.all([
      ...jobs.map((c) => this.runCheck(c)),
      ...actions.map((r) => this.advance(r)),
      probe,
      ...waiting.map((t) =>
        validateDependencies(this.s, t, this.invoke.bind(this), this.notify),
      ),
    ]);
    this.s.atomic(() => {
      for (const r of this.s
        .all(`SELECT v.*, t.standard_review FROM orchestration_reviews v JOIN orchestration_tasks t ON t.id=v.task_id WHERE v.status='checking' AND NOT EXISTS(
        SELECT 1 FROM orchestration_checks WHERE review_id=v.id AND status IN ('queued','running'))`)) {
        const remaining = effective(this.checks(r.id));
        const adaptive =
          this.s.one(
            "SELECT review_policy FROM orchestration_tasks WHERE id=?",
            r.task_id,
          )?.review_policy === "adaptive";
        const corrected = adaptive
          ? !canCorrect(this.checks(r.id))
          : repairBatches(this.checks(r.id, false)) >= 2;
        const bad = remaining.find(
          (c) => c.status === "blocked" && (corrected || !scriptFault(c)),
        );
        if (
          !r.standard_review &&
          bad &&
          !remaining.some(
            (c) =>
              (c.status === "failed" && !scriptFault(c)) ||
              (!corrected && scriptFault(c)),
          )
        ) {
          const code = bad.output || "review_blocked";
          const issue = scriptFault(bad)
            ? "review_script_error"
            : code === "snapshot_stale" || code === "snapshot_invalid"
              ? code
              : ["sql_input_limit", "input_scope_conflict"].includes(code)
                ? "requirement_conflict"
                : "environment_error";
          this.block(r, issue, code, code);
        } else {
          this.s.run(
            "UPDATE orchestration_reviews SET status='verdict',updated=? WHERE id=?",
            Date.now(),
            r.id,
          );
          this.s.run(
            "UPDATE orchestration_tasks SET status='ready',wait_reason='reviewer' WHERE id=?",
            r.task_id,
          );
        }
      }
    });
    this.tick();
  }
}
