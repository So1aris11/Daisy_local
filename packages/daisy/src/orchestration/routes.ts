import type { FastifyInstance } from "fastify";
import { api } from "../../../contracts/src/api/index.ts";
import { serve } from "../app/serve.ts";
import { LocalizedError } from "../app/errors.ts";
import { OrchestrationService } from "./service.ts";
import type { AppContext } from "../app/context.ts";

export function registerOrchestrationRoutes(
  app: FastifyInstance,
  ctx: AppContext,
) {
  // The rest of AppContext includes getters for services registered later.
  const service = new OrchestrationService({
    store: ctx.store,
    createSession: ctx.createSession,
    broadcast: ctx.broadcast,
    reviewSide: ctx.opts.reviewSide,
  });
  const O = api.orchestration;
  serve(app, O.orchestrationList, () => service.list());
  serve(app, O.orchestrationCreate, async (req) => {
    const body = O.orchestrationCreate.body.parse(req.body);
    if (
      (body.reviewEnabled === false ||
        body.reviewPolicy !== undefined ||
        body.reviewLevel !== undefined ||
        body.reviewMinimum !== undefined) &&
      req.daisyPrincipal?.kind !== "owner"
    )
      throw new LocalizedError(
        403,
        "orchestration_role",
        "server-orchestration.role",
      );
    return service.createRun(
      ctx.user(req),
      body.mainSessionId,
      body.reviewerProfileId,
      body.workerProfileId,
      body.scheduling,
      body.reviewLevel,
      body.reviewEnabled,
      body.reviewPolicy,
      body.reviewMinimum,
    );
  });
  serve(app, O.orchestrationGet, async (req) =>
    service.view((req.params as any).id),
  );
  serve(app, O.orchestrationManage, async (req) => {
    const run = service.view((req.params as any).id);
    ctx.session(req, run.main_session);
    const body = O.orchestrationManage.body.parse(req.body);
    if (
      body.action === "review_policy" ||
      body.action === "review_toggle" ||
      body.action === "review_share"
    ) {
      if (
        req.daisyPrincipal?.kind !== "owner" ||
        ctx.user(req).id !== ctx.store.session(run.main_session)?.ownerId
      )
        throw new LocalizedError(
          403,
          "orchestration_role",
          "server-orchestration.role",
        );
      if (body.action === "review_share" && body.sharedFile)
        return service.setReviewShare(run.id, body.sharedFile);
      if (body.action === "review_toggle")
        return service.setReviewEnabled(
          run.id,
          body.reviewEnabled,
          body.applyToUnstarted,
        );
      return service.setReviewPolicy(
        run.id,
        body.reviewLevel,
        body.reviewMinimum,
        body.crossReview,
        body.reviewParallelism,
        body.reviewPolicy,
      );
    }
    if (
      (body.action !== "enable" && !body.taskId) ||
      (body.action === "supersede" && !body.supersededBy)
    )
      throw new LocalizedError(
        400,
        "orchestration_state",
        "server-orchestration.state",
      );
    service.call(
      run.main_session,
      body.action === "enable"
        ? "orchestrator_scheduler_enable"
        : body.action === "retry"
          ? "orchestrator_dispatch"
          : "orchestrator_task_cancel",
      {
        runId: run.id,
        taskId: body.taskId,
        reason: body.reason,
        ...(body.action === "supersede"
          ? { supersededBy: body.supersededBy }
          : {}),
      },
    );
    return service.view(run.id);
  });
  serve(app, O.orchestrationRpc, async (req, reply) => {
    const principal = req.daisyPrincipal;
    if (!principal?.sessionId)
      throw new LocalizedError(
        403,
        "orchestration_role",
        "server-orchestration.role",
      );
    const body = O.orchestrationRpc.body.parse(req.body);
    if (body.tool === "orchestrator_review_clarify") {
      // This is the local MCP request only, independent of the browser.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const response = reply.raw;
      if (response.destroyed) cancel();
      else response.once("close", cancel);
      try {
        return await service.call(
          principal.sessionId,
          body.tool,
          body.args,
          principal.jobId,
          controller.signal,
        );
      } finally {
        response.off("close", cancel);
      }
    }
    return service.call(
      principal.sessionId,
      body.tool,
      body.args,
      principal.jobId,
    );
  });
  return service;
}
