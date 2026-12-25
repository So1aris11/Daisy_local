/**
 * Local-only MCP wiring for the harness adapters: the orchestrator MCP
 * server (bin/orchestrator-mcp.mjs) is the local multi-agent protocol's tool
 * surface. It authenticates to the local control plane with the turn's
 * working credential (DAISY_AI_CREDENTIAL_FILE, an opaque token kept in
 * memory) and the local address (DAISY_URL). It is the only MCP server a
 * harness process is given by Daisy.
 */
import { fileURLToPath } from "node:url";
import { independentReview } from "../tools/review-guard.ts";
import type { RunnerJob } from "../../../contracts/src/runner-job.ts";

/** The orchestrator MCP server of a session's turn (none: no credential, or a sidecar). */
export function orchestratorServer(job: RunnerJob) {
  if (job.session.sidecar || !job.aiCredential?.url || !job.aiCredential.file) return;
  return {
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../../bin/orchestrator-mcp.mjs", import.meta.url)),
    ],
  };
}

/** ACP (`session/new` / `session/load`) MCP servers for a turn. */
export function acpMcpServers(job: RunnerJob) {
  if (!job.aiCredential?.url || !job.aiCredential.file) return [];
  const orchestrator = orchestratorServer(job);
  const env = [
    { name: "DAISY_URL", value: job.aiCredential!.url! },
    { name: "DAISY_AI_CREDENTIAL_FILE", value: job.aiCredential!.file },
    { name: "DAISY_SESSION_ID", value: job.session.id },
    ...(independentReview(job.session)
      ? [
          { name: "DAISY_INDEPENDENT_REVIEW", value: "1" },
          ...(job.session.orchestration?.reviewReply ? [{ name: "DAISY_REVIEW_REPLY", value: "1" }] : []),
          ...(job.session.orchestration?.standardReview ? [{ name: "DAISY_STANDARD_REVIEW", value: "1" }] : []),
          ...(job.session.orchestration?.adaptiveReview ? [{ name: "DAISY_ADAPTIVE_REVIEW", value: "1" }] : []),
        ]
      : []),
  ];
  return orchestrator ? [{ name: "orchestrator", ...orchestrator, env }] : [];
}

/** Codex accepts TOML values as process-local -c overrides, including MCP env. */
export function codexMcpArgs(job: RunnerJob): string[] {
  if (job.session.sidecar) return [];
  return acpMcpServers(job).flatMap(({ name, command, args, env }) => [
    "-c",
    `mcp_servers.${name}.command=${JSON.stringify(command)}`,
    "-c",
    `mcp_servers.${name}.args=${JSON.stringify(args)}`,
    ...env.flatMap(({ name: key, value }) => [
      "-c",
      `mcp_servers.${name}.env.${key}=${JSON.stringify(value)}`,
    ]),
  ]);
}
