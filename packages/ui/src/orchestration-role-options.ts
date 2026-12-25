import type { DaisyClient } from "@daisy-ai/client";
import type { ReviewMode } from "./orchestration-view";
import {
  selectableProfiles,
  supportsOrchestration,
  type OrchestrationRun,
  type Profile,
} from "@daisy-ai/contracts";

export type OrchestrationRole = "main" | "worker" | "reviewer";
export type OrchestrationMode = "single" | "multi";

export function newWorkProfiles(profiles: Profile[]) {
  return selectableProfiles(profiles).filter(
    (p) => p.hiddenFromNewWork !== true,
  );
}

export function roleProfileChoices(
  profiles: Profile[],
  nodeId: string,
  role: OrchestrationRole,
) {
  return newWorkProfiles(profiles).filter((profile) => {
    if (profile.nodeId !== nodeId) return false;
    return supportsOrchestration(profile.agent, role);
  });
}

export function defaultRoleProfile(
  profiles: Profile[],
  nodeId: string,
  role: OrchestrationRole,
  mainProfileId?: string,
) {
  const choices = roleProfileChoices(profiles, nodeId, role);
  if (role === "main" && mainProfileId) {
    const current = choices.find((profile) => profile.id === mainProfileId);
    if (current) return current;
  }
  if (role === "worker") {
    const dsh = choices.find((profile) => profile.agent === "deepseek");
    if (dsh) return dsh;
  }
  if (role === "reviewer" && mainProfileId) {
    const main = choices.find((profile) => profile.id === mainProfileId);
    if (main) return main;
  }
  return choices.find((profile) => profile.agent === "kimi") || choices[0];
}

export interface OrchestrationRoleSelection {
  workerProfileId: string;
  reviewerProfileId: string;
}

/** Keep a valid choice; otherwise use the role's default for this node and main. */
export function resolveRoleSelection(
  profiles: Profile[],
  nodeId: string,
  mainProfileId: string,
  workerProfileId?: string,
  reviewerProfileId?: string,
): OrchestrationRoleSelection {
  const workerExists = roleProfileChoices(profiles, nodeId, "worker").some(
    (profile) => profile.id === workerProfileId,
  );
  const reviewerExists = roleProfileChoices(profiles, nodeId, "reviewer").some(
    (profile) => profile.id === reviewerProfileId,
  );
  return {
    workerProfileId: workerExists
      ? workerProfileId!
      : (defaultRoleProfile(profiles, nodeId, "worker", mainProfileId)?.id ??
        ""),
    reviewerProfileId: reviewerExists
      ? reviewerProfileId!
      : (defaultRoleProfile(profiles, nodeId, "reviewer", mainProfileId)?.id ??
        ""),
  };
}

/** Start the independent run only for a multi-agent session. */
export async function createOrchestrationRun(
  client: Pick<DaisyClient, "request">,
  mode: OrchestrationMode,
  mainSessionId: string,
  roles: OrchestrationRoleSelection,
  reviewEnabled = true,
  reviewPolicy?: ReviewMode,
): Promise<OrchestrationRun | undefined> {
  if (mode === "single") return undefined;
  if (!roles.workerProfileId || !roles.reviewerProfileId)
    throw Error("orchestration roles unavailable");
  return client.request<OrchestrationRun>("/orchestration/runs", "POST", {
    mainSessionId,
    ...(!reviewEnabled ? { reviewEnabled: false } : {}),
    ...(reviewEnabled && reviewPolicy
      ? reviewPolicy === "strict"
        ? { reviewPolicy: "adaptive", reviewLevel: "L3", reviewMinimum: "L3" }
        : { reviewPolicy }
      : {}),
    reviewerProfileId: roles.reviewerProfileId,
    workerProfileId: roles.workerProfileId,
  });
}
