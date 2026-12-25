import { acpHarness } from "./acp-harnesses.ts";

export type OrchestrationRole = "main" | "worker" | "reviewer";

/** Shared by the role picker, control plane and launch policy. */
export function orchestrationReadOnly(agent: string) {
  if (agent === "codex")
    return { permissionMode: "auto", sandboxMode: "read-only" as const };
  const mode = acpHarness(agent)?.modes.readOnly;
  return mode ? { permissionMode: mode } : null;
}

export function supportsOrchestration(agent: string, role: OrchestrationRole) {
  if (agent !== "codex" && !acpHarness(agent)) return false;
  return role !== "reviewer" || orchestrationReadOnly(agent) !== null;
}
