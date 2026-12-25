import type { RunnerJob } from "../../../contracts/src/runner-job.ts";

/** Set by the host on independent assignments only. Never infer it from a prompt. */
export function independentReview(
  session?: Pick<RunnerJob["session"], "orchestration"> | null,
) {
  const role = session?.orchestration;
  return (role?.role === "reviewer" && role.independentReview === true) || (role?.role==="worker" && role.reviewReply===true);
}

// The native adapter may prompt a human for these tools in strict mode.
// Allowing such a prompt does not grant the tool: the orchestration RPC
// separately enforces its assignment, phase and evidence constraints.
const reviewerTools = new Set([
  "orchestrator_review_plan",
  "orchestrator_review_clarify",
  "orchestrator_review_read",
  "orchestrator_review_submit",
  "orchestrator_status",
  "orchestrator_report",
  "orchestrator_report_read",
]);
export const isReviewTool = (name: string) => reviewerTools.has(name);
export function reviewMcpTool(job: RunnerJob, server: unknown, tool: unknown) {
  if (job.session.sidecar || typeof tool !== "string")
    return false;
  if(job.session.orchestration?.reviewReply)return server==="orchestrator"&&tool==="orchestrator_review_reply";
  return server === "orchestrator" && isReviewTool(tool);
}

export function reviewAcpTool(job: RunnerJob, title: unknown) {
  if (typeof title !== "string") return false;
  const match = /^mcp__(orchestrator)__([a-z_]+)$/.exec(title);
  return !!match && reviewMcpTool(job, match[1], match[2]);
}
