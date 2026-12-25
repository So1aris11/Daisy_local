#!/usr/bin/env node
import { register } from "tsx/esm/api";
register();
const { serveOrchestratorMcp } =
  await import("../src/harness/orchestrator-mcp.ts");
await serveOrchestratorMcp();
