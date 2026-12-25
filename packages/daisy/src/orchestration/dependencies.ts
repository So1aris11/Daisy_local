import { id, hash, type Store } from "../store/index.ts";
import { jsonList, writeClaims, outputClaims } from "./allocation.ts";
import {
  settledReadyId,
  retryDelays,
  transientVerification,
} from "./recovery.ts";
import type {
  VerificationRequest,
  VerificationResult,
} from "./verification-backend.ts";

export { probeMissingInput } from "./recovery.ts";

type Invoke = (
  review: any,
  operation: VerificationRequest["op"],
  extra?: Partial<VerificationRequest>,
) => Promise<VerificationResult>;
type FileVersion = NonNullable<VerificationResult["files"]>[number];
type Output = {
  taskId: string;
  reviewId: string;
  readyId: string;
  attempt: number;
  digest: string;
  files: FileVersion[];
  full?: boolean;
};
type Gate = {
  ids: string[];
  resources: string[];
  unreviewed: string[];
  outputs?: Output[];
  handoffs?: { taskId: string; readyId: string; reason: string }[];
  claim?: string;
  validated?: number;
};

function same(a: FileVersion, b: FileVersion) {
  return a.path === b.path && a.sha256 === b.sha256 && a.size === b.size;
}

// For a partial handoff the review service publishes a receipt only after
// checking attribution. It is valid for exactly one delivery and review.
function outputReceipt(s: Store, d: any, paths: string[]): Output | undefined {
  if (
    !d.review_enabled ||
    d.review_level === "legacy" ||
    !Array.isArray(paths) ||
    !paths.length
  )
    return;
  const approved = d.status === "approved";
  if (
    !approved &&
    (!["review_wait", "rejected", "queued"].includes(d.status) ||
      d.wait_reason === "snapshot_stale" ||
      !d.review_output_version ||
      d.review_policy !== "adaptive")
  )
    return;
  const review = s.one(
    `SELECT v.id,v.ready_id,v.status,v.level,v.digest,v.manifest,v.verdict_id FROM orchestration_reviews v
    WHERE v.task_id=? AND v.attempt=? AND NOT EXISTS(
      SELECT 1 FROM orchestration_review_shares g WHERE g.run_id=? AND g.revoked_at IS NOT NULL
       AND g.name IN (SELECT value FROM json_each(?)))
    ORDER BY v.rowid DESC LIMIT 1`,
    d.id,
    d.attempt,
    d.run_id,
    d.review_inputs,
  );
  if (
    !review?.digest ||
    !review.verdict_id ||
    review.ready_id !== settledReadyId(s, d.id)
  )
    return;
  const manifest: FileVersion[] = JSON.parse(review.manifest ?? "[]");
  const version: Output | null = JSON.parse(d.review_output_version ?? "null");
  const declared =
    d.review_policy === "adaptive" &&
    review.level !== "L3" &&
    version !== null &&
    version.reviewId === review.id &&
    version.readyId === review.ready_id &&
    version.attempt === d.attempt &&
    version.digest === review.digest &&
    paths.every(
      (p) =>
        jsonList(d.review_outputs).includes(p) &&
        version.files.some(
          (f) => f.path === p && manifest.some((m) => same(m, f)),
        ),
    );
  if (
    approved
      ? review.status !== "approved"
      : !declared || !["blocked", "rejected"].includes(review.status)
  )
    return;
  const files = manifest.filter((f) => paths.includes(f.path));
  if (files.length !== paths.length) return;
  return {
    taskId: d.id,
    reviewId: review.id,
    readyId: review.ready_id,
    attempt: d.attempt,
    digest: review.digest,
    files,
    ...(!declared ? { full: true } : {}),
  };
}

// Follow an explicit replacement, but preserve the exact original path list.
export function dependency(s: Store, task: any, key: string) {
  const selected = JSON.parse(task.output_dependencies ?? "{}");
  const paths = Object.hasOwn(selected, key) ? selected[key] : undefined;
  const seen = new Set<string>();
  while (!seen.has(key)) {
    seen.add(key);
    const d = s.one(
      `SELECT id,run_id,title,status,superseded_by,review_enabled,review_level,resources,attempt,
       review_policy,standard_review,review_inputs,review_outputs,review_output_version,wait_reason
       FROM orchestration_tasks WHERE id=? AND run_id=?`,
      key,
      task.run_id,
    );
    if (!d) return;
    if (d.status === "superseded" && d.superseded_by) {
      key = d.superseded_by;
      continue;
    }
    if (paths !== undefined) {
      const output = outputReceipt(s, d, paths);
      return { ...d, output, available: !!output };
    }
    const release = JSON.parse(task.main_releases ?? "{}")[key];
    const partial =
      release &&
      release.taskId === d.id &&
      release.attempt === d.attempt &&
      ["decision", "review_wait", "queued", "rejected"].includes(d.status) &&
      d.wait_reason !== "snapshot_stale" &&
      release.readyId === settledReadyId(s, d.id);
    const accepted =
      d.status === "accepted" &&
      s.one(
        "SELECT task_id taskId,ready_id readyId,reason FROM orchestration_decisions WHERE task_id=? AND attempt=? AND action='accept' ORDER BY rowid DESC LIMIT 1",
        d.id,
        d.attempt,
      );
    const handoff = partial
      ? release
      : accepted && accepted.readyId === settledReadyId(s, d.id)
        ? accepted
        : undefined;
    return {
      ...d,
      handoff,
      available:
        !!handoff ||
        d.status === "approved" ||
        (d.status === "delivered" && !d.review_enabled),
    };
  }
}

export function dependencyClaims(task: any, deps: any[]): string[] {
  return deps.flatMap((d) =>
    d.output
      ? [
          ...outputClaims(d.output.files.map((f: FileVersion) => f.path)),
          ...(d.output.full ? writeClaims(d) : []),
        ]
      : task.review_policy === "adaptive" ||
          d.status === "delivered" ||
          d.review_level !== "legacy"
        ? writeClaims(d)
        : [],
  );
}

export function outputContext(task: any) {
  const gate: Gate | null = JSON.parse(task.dependency_gate ?? "null");
  return gate?.validated
    ? (gate.outputs ?? []).map(({ taskId, files }) => ({ taskId, files }))
    : [];
}

const keyFor = (g: Gate) =>
  hash(
    JSON.stringify([
      g.ids,
      g.unreviewed ?? [],
      g.outputs ?? [],
      ...(g.handoffs ? [g.handoffs] : []),
    ]),
  );

// The scheduler acquired the resource claims in this transaction. Persist
// them before doing any I/O. One claim id fences late replies and restarts.
export function prepareDependencies(s: Store, task: any, deps: any[]) {
  const full = deps.filter((d) => !d.output || d.output.full);
  const ids = full
    .filter(
      (d) =>
        d.status === "approved" &&
        !d.standard_review &&
        d.review_level !== "legacy",
    )
    .map(
      (d) =>
        s.one(
          "SELECT id FROM orchestration_reviews WHERE task_id=? AND status='approved' AND verdict_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
          d.id,
        )?.id ?? null,
    );
  const unreviewed = full
    .filter(
      (d) =>
        d.status === "delivered" ||
        (task.review_policy === "adaptive" &&
          d.status === "approved" &&
          d.review_level === "legacy"),
    )
    .map((d) => d.id);
  const outputs = deps.filter((d) => d.output).map((d) => d.output);
  const compare = ids.length || outputs.length;
  const handoffs = deps.flatMap((d) => (d.handoff ? [d.handoff] : []));
  const resources = dependencyClaims(task, deps);
  if (!compare && !unreviewed.length && !handoffs.length && !resources.length)
    return true;
  const gate: Gate = {
    ids,
    resources,
    unreviewed,
    ...(outputs.length ? { outputs } : {}),
    ...(handoffs.length ? { handoffs } : {}),
  };
  const key = keyFor(gate);
  const recovery = JSON.parse(task.dependency_recovery ?? "null");
  if (recovery && recovery.key !== key)
    s.run(
      "UPDATE orchestration_tasks SET dependency_recovery=NULL WHERE id=?",
      task.id,
    );
  if (recovery?.key === key && recovery.next > Date.now()) return false;
  const prior: Gate | null = JSON.parse(task.dependency_gate ?? "null");
  if (prior && keyFor(prior) === key) {
    if (!prior.validated) return false;
    if (Date.now() - prior.validated < 15000) return true;
  }
  if (compare) gate.claim = id();
  else gate.validated = Date.now();
  s.run(
    "UPDATE orchestration_tasks SET dependency_gate=?,wait_reason=?,wait_detail=NULL WHERE id=?",
    JSON.stringify(gate),
    compare ? "validating" : null,
    task.id,
  );
  return !compare;
}

export function pendingDependencies(s: Store) {
  return s.all(`SELECT t.id,t.dependency_gate,t.dependency_recovery FROM orchestration_tasks t
    JOIN orchestration_runs r ON r.id=t.run_id AND r.status='active' AND r.scheduling='automatic'
    WHERE t.status='queued' AND t.dependency_gate IS NOT NULL AND json_extract(t.dependency_gate,'$.validated') IS NULL
    ORDER BY t.updated,t.rowid LIMIT 3`);
}

export async function validateDependencies(
  s: Store,
  task: any,
  invoke: Invoke,
  notify: (task: any) => void,
) {
  const gate: Gate = JSON.parse(task.dependency_gate);
  const active = () =>
    s.one(
      "SELECT 1 FROM orchestration_tasks WHERE id=? AND status='queued' AND dependency_gate=?",
      task.id,
      task.dependency_gate,
    );
  function fail(code = "dependency_stale") {
    s.atomic(() => {
      if (!active()) return;
      const transient = transientVerification.has(code);
      const key = keyFor(gate);
      const previous = JSON.parse(task.dependency_recovery ?? "null");
      const retries = previous?.key === key ? previous.retries : 0;
      const retry = transient && retries < retryDelays.length;
      const delay = retry ? Date.now() + retryDelays[retries] : null;
      s.run(
        `UPDATE orchestration_tasks SET dependency_gate=NULL,dependency_recovery=?,status=?,wait_reason=?,wait_detail=?,updated=? WHERE id=?`,
        transient
          ? JSON.stringify({ key, retries: retries + 1, next: delay })
          : null,
        retry ? "queued" : "failed",
        transient ? "environment_error" : "dependency_stale",
        code,
        Date.now(),
        task.id,
      );
      if (!retry)
        notify(s.one("SELECT * FROM orchestration_tasks WHERE id=?", task.id));
    });
  }
  for (const key of gate.ids) {
    if (!active()) return;
    const r = s.one(
      "SELECT * FROM orchestration_reviews WHERE id=? AND status='approved'",
      key,
    );
    if (!r) return fail();
    const response = await invoke(r, "compare");
    if (response.state !== "done" || response.digest !== r.digest)
      return fail(response.reason);
  }
  for (const output of gate.outputs ?? []) {
    if (output.full) continue;
    const r = s.one(
      "SELECT * FROM orchestration_reviews WHERE id=? AND task_id=? AND attempt=? AND ready_id=? AND digest=?",
      output.reviewId,
      output.taskId,
      output.attempt,
      output.readyId,
      output.digest,
    );
    if (!r) return fail();
    for (const expected of output.files) {
      if (!active()) return;
      // The adaptive read hashes the original against the reviewed entry.
      // Other files may be blocked or changed; never request their contents.
      const result = await invoke(r, "read", {
        path: expected.path,
        metadataOnly: true,
      });
      if (
        result.state !== "done" ||
        result.digest !== output.digest ||
        !result.metadataOnly ||
        result.files?.length !== 1 ||
        !same(expected, result.files[0])
      )
        return fail(result.reason);
    }
  }
  s.run(
    "UPDATE orchestration_tasks SET dependency_gate=?,dependency_recovery=NULL WHERE status='queued' AND id=? AND dependency_gate=?",
    JSON.stringify({ ...gate, validated: Date.now() }),
    task.id,
    task.dependency_gate,
  );
}
