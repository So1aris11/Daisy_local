import { z } from "zod";
import { cmd, exempt, group, json, route } from "./route.ts";
import type { Agent } from "../session.ts";

const ReviewLevel = z.enum(["legacy", "L1", "L2", "L3"]);
const ReviewPolicy = z.enum(["classic", "adaptive", "standard"]);
const ShareName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const SharedFile = z.union([
  z.strictObject({
    name: ShareName,
    workspaceId: z.string().min(1).max(100),
    path: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (path) =>
          !/[\\:*?\x00-\x1f]/.test(path) &&
          path.trim() === path &&
          path
            .split("/")
            .every((part) => part && part !== "." && part !== ".."),
      ),
  }),
  z.strictObject({ name: ShareName, revoke: z.literal(true) }),
]);
export type OrchestrationReviewLevel = z.infer<typeof ReviewLevel>;
export interface OrchestrationReview {
  reviewer_session?: string | null;
  updated?: number;
  ready_id: string;
  verdict_id?: string | null;
  round?: number;
  id: string;
  level: string;
  status: string;
  reason?: string | null;
  digest?: string | null;
  attempt: number;
  criteria: string[];
  checks: {
    id: string;
    kind: string;
    language: string;
    status: string;
    criterion: number;
    source_check?: string | null;
    input_versions?: string | null;
    replacesCheckId?: string | null;
    repairReason?: string | null;
    repairable?: boolean;
    exitCode?: number | null;
    output?: string;
    script?: string;
    started?: number | null;
    ended?: number | null;
    hash?: string | null;
  }[];
  results?: {
    criterion: number;
    status: "pass" | "fail" | "unverified";
    issue?:
      | "passed"
      | "product_defect"
      | "review_script_error"
      | "input_missing"
      | "environment_error"
      | "requirement_conflict"
      | "advisory";
    evidenceIds: string[];
    note: string;
    outputs?: string[];
    defectKey?: string;
  }[];
}

export const orchestration = group("session", {
  orchestrationList: route({
    method: "GET",
    path: "/api/orchestration/runs",
    scope: "daisy:session:read",
    output: json<OrchestrationRun[]>("OrchestrationRun[]"),
    cli: cmd("orchestration list"),
  }),
  orchestrationCreate: route({
    method: "POST",
    path: "/api/orchestration/runs",
    scope: "daisy:session:write",
    body: z.object({
      mainSessionId: z.string().min(1).max(100),
      reviewerProfileId: z.string().max(100).optional(),
      workerProfileId: z.string().max(100).optional(),
      scheduling: z.enum(["automatic", "manual"]).default("automatic"),
      reviewEnabled: z.boolean().optional(),
      reviewPolicy: ReviewPolicy.optional(),
      reviewLevel: z.enum(["L1", "L2", "L3"]).optional(),
      reviewMinimum: z.enum(["L1", "L2", "L3"]).optional(),
    }),
    output: json<OrchestrationRun>("OrchestrationRun"),
    cli: cmd("orchestration create"),
  }),
  orchestrationGet: route({
    method: "GET",
    path: "/api/orchestration/runs/:id",
    scope: "daisy:session:read",
    output: json<OrchestrationRun>("OrchestrationRun"),
    cli: cmd("orchestration show"),
  }),
  orchestrationRpc: route({
    method: "POST",
    path: "/api/sessions/:id/orchestration/rpc",
    scope: "daisy:tools",
    aiSelf: "id",
    channels: [],
    body: z.object({
      tool: z.string().regex(/^[a-z_]{1,60}$/),
      args: z.record(z.string(), z.unknown()).default({}),
    }),
    output: json<any>("OrchestrationResult"),
    cli: exempt(),
  }),
  orchestrationManage: route({
    method: "POST",
    path: "/api/orchestration/runs/:id/actions",
    scope: "daisy:session:write",
    body: z
      .object({
        action: z.enum([
          "enable",
          "retry",
          "cancel",
          "supersede",
          "review_policy",
          "review_toggle",
          "review_share",
        ]),
        sharedFile: SharedFile.optional(),
        reviewEnabled: z.boolean().optional(),
        applyToUnstarted: z.boolean().optional(),
        reviewPolicy: ReviewPolicy.optional(),
        reviewLevel: ReviewLevel.optional(),
        reviewMinimum: z.enum(["L1", "L2", "L3"]).optional(),
        crossReview: z.boolean().optional(),
        reviewParallelism: z.number().int().min(1).max(3).optional(),
        taskId: z.string().min(1).max(100).optional(),
        supersededBy: z.string().min(1).max(100).optional(),
        reason: z.string().min(1).max(1000).optional(),
      })
      .refine((body) => (body.action === "review_share") === !!body.sharedFile),
    output: json<OrchestrationRun>("OrchestrationRun"),
    cli: cmd("orchestration manage"),
  }),
});

export type OrchestrationStatus =
  | "pending"
  | "queued"
  | "running"
  | "ready"
  | "reviewing"
  | "review_wait"
  | "accepted"
  | "decision"
  | "approved"
  | "delivered"
  | "rejected"
  | "blocked"
  | "failed"
  | "cancelled"
  | "superseded";

export interface OrchestrationAssignment {
  id: string;
  task_id: string;
  attempt: number;
  role: "worker" | "reviewer";
  actor_session: string;
  job_id: string;
  status: "queued" | "running" | "ended";
  report_id: string | null;
  ready_report_id?: string | null;
  review_id?: string | null;
  report_error?: string | null;
  report_error_at?: number | null;
  created: number;
  started: number | null;
  ended: number | null;
}

export interface OrchestrationReport {
  id: string;
  task_id: string;
  attempt: number;
  actor_session: string;
  status: OrchestrationStatus | "progress";
  summary: string;
  evidence: string;
  files: string;
  created: number;
  assignment_id?: string | null;
}

export interface OrchestrationWorkerTask {
  id: string;
  title: string;
  status: OrchestrationStatus;
  summary?: string;
  files?: string[];
}

export interface OrchestrationWorker {
  run_id: string;
  name: string;
  session_id: string;
  agent: Agent;
  profile_id: string;
  instructions: string;
  responsibilities?: string;
  capabilities?: string[];
  worktree_path?: string | null;
  context_summary?: string;
  retired_at?: number | null;
  currentTask?: OrchestrationWorkerTask | null;
  recentTasks?: OrchestrationWorkerTask[];
  queuedTasks?: number;
  availability?: "idle" | "running" | "queued" | "offline" | "retired";
  created: number;
  updated: number;
}

export interface OrchestrationMessage {
  id: string;
  run_id: string;
  sender_session: string;
  recipient_session: string;
  body: string;
  created: number;
  kind?: "context" | "status" | "request";
  task_id?: string | null;
  delivered_job?: string | null;
  delivery_input?: string | null;
  read_at?: number | null;
}

export interface OrchestrationTask {
  acceptance_mode?: "auto" | "main";
  decisionToken?: string;
  rework_scope?: string | null;
  released_dependencies?: string[];
  decisions?: {
    action: "accept" | "partial" | "rework" | "revise";
    reason: string;
    actor_session: string;
    attempt: number;
    ready_id: string | null;
    verdict_id: string | null;
    changes?: string;
    releaseTasks?: string[];
    created: number;
  }[];
  review_enabled?: boolean;
  review_policy?: z.infer<typeof ReviewPolicy>;
  review_requirement?: "auto" | "report" | "read" | "run";
  review_runtime?: string | null;
  review_retry_at?: number | null;
  /** Automatic retries already started for this delivery. */
  review_retry_count?: number;
  /** Verified paths released for named downstream dependencies. */
  review_outputs?: string[];
  output_dependencies?: Record<string, string[]>;
  /** Original task IDs whose named outputs the host found available. */
  satisfied_output_dependencies?: string[];
  review_gaps?: { path: string; reason: string; resolvedPath?: string }[];
  review_clarifications?: { question: string; answer?: string }[];
  review_level?: OrchestrationReviewLevel;
  reviews?: OrchestrationReview[];
  repair_count?: number;
  repair_streak?: number;
  id: string;
  run_id: string;
  title: string;
  prompt: string;
  acceptance: string;
  phase?: "explore" | "validate" | "deliver" | null;
  criteria?: string[];
  review_brief?: string | null;
  optional_checks?: string | null;
  agent: Agent;
  profile_id: string;
  worker_session: string | null;
  worker_name?: string | null;
  routing_mode?: "reuse" | "new" | "auto" | null;
  routing_reason?: string;
  worktree_path?: string | null;
  execution_mode?: "queue" | "parallel" | null;
  status: OrchestrationStatus;
  attempt: number;
  created: number;
  updated: number;
  reports: OrchestrationReport[];
  depends_on?: string;
  /** JSON array of related task IDs, for context only. */
  reference_tasks?: string;
  required_capabilities?: string;
  resources?: string;
  priority?: number;
  preferred_worker?: string | null;
  required_worker?: string | null;
  wait_reason?: string | null;
  wait_detail?: string | null;
  superseded_by?: string | null;
  assignments?: OrchestrationAssignment[];
}

export interface OrchestrationRun {
  review_shares?: {
    name: string;
    workspace_id: string;
    path: string;
    revoked_at: number | null;
  }[];
  review_pool?: string[];
  review_parallelism?: number;
  review_cooldown?: number;
  review_inputs?: {
    name: string;
    path: string;
    sha256: string | null;
    size: number | null;
  }[];
  second_reviewer?: string | null;
  cross_review?: boolean;
  review_enabled?: boolean;
  review_policy?: z.infer<typeof ReviewPolicy>;
  review_level?: OrchestrationReviewLevel;
  review_minimum?: "L1" | "L2" | "L3";
  id: string;
  main_session: string;
  reviewer_session: string;
  reviewer_profile: string;
  workspace_id: string;
  /** completed is accepted from older servers; current projects stay active or idle. */
  status: "active" | "idle" | "completed";
  created: number;
  updated: number;
  tasks: OrchestrationTask[];
  workers?: OrchestrationWorker[];
  messages?: OrchestrationMessage[];
  scheduling?: "automatic" | "manual";
}
