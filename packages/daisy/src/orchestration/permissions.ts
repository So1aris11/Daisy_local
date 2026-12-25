import type { RunnerJob } from "../../../contracts/src/runner-job.ts";
import { supportsOrchestration } from "../../../contracts/src/orchestration-capabilities.ts";

const MAIN_TOOLS = new Set([
  "run_create",
  "file_check",
  "worker_ensure",
  "workers",
  "message_send",
  "task_create",
  "dispatch",
  "status",
  "review",
  "complete",
  "inbox",
  "inbox_ack",
  "report_read",
  "task_cancel",
  "scheduler_enable",
]);

const WORKER_TOOLS = new Set([
  "report",
  "workers",
  "status",
  "message_send",
  "file_check",
  "inbox",
  "inbox_ack",
  "report_read",
]);

export function orchestrationAutoOption(
  job: RunnerJob,
  toolCall: any,
  options: any[],
): string | null {
  const role = job.session.orchestration?.role;
  const title = String(toolCall?.title || "");
  const orchestrated = /^mcp__orchestrator__orchestrator_([a-z_]+)$/.exec(
    title,
  );
  if (!orchestrated) return null;
  const option = options.find((item) =>
    ["approve_once", "allow_once", "accept"].includes(
      String(item?.optionId || ""),
    ),
  );
  const tool = orchestrated![1]!;
  if (
    ["review_plan", "review_read", "review_submit", "review_clarify"].includes(
      tool,
    )
  ) {
    const review = job.session.orchestration;
    if (
      review?.role !== "reviewer" ||
      job.session.sidecar ||
      job.session.settings?.reviewVerification === "strict"
    )
      return null;
    // Both operations need a host-bound assignment. The RPC validates the
    // authenticated job and actual task before performing any work.
    if (
      (tool === "review_submit" || tool === "review_clarify") &&
      (!review.taskId || !review.assignmentId)
    )
      return null;
    if (
      tool === "review_clarify" &&
      (!review.independentReview ||
        review.scheduling !== "automatic" ||
        !(review.adaptiveReview || review.standardReview))
    )
      return null;
    return option ? String(option.optionId) : null;
  }
  const automatic = ["auto", "bypass"].includes(
    job.session.settings?.permissionPolicy || "",
  );
  if (tool === "decide")
    return automatic &&
      role === "main" &&
      !job.session.sidecar &&
      option
      ? String(option.optionId)
      : null;
  const prospectiveMain =
    !role && supportsOrchestration(job.session.agent, "main");
  const allowed =
    role === "main" || prospectiveMain
      ? automatic && MAIN_TOOLS.has(tool)
      : role === "worker"
        ? WORKER_TOOLS.has(tool)
        : role === "reviewer" &&
          (["report", "status", "inbox", "inbox_ack", "report_read"].includes(
            tool,
          ) ||
            (tool === "file_check" &&
              job.session.settings?.reviewVerification !== "strict"));
  if (!allowed) return null;
  return option ? String(option.optionId) : null;
}
