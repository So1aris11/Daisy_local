import { z } from "zod";
// Browsers run the app under a strict CSP (no 'unsafe-eval'); zod's JIT probe
// (`new Function`) would otherwise log a CSP violation on first parse.
if (typeof document !== "undefined") z.config({ jitless: true });
// P0-06: the product's names, one place.
export * from "./names.ts";
// P6-20 (ADR-159): language packs (the text itself is in ../locales).
export * from "./i18n.ts";
export * from "./prompt-i18n.ts";
// P6-28: Daisy's own default names, said in the reader's language.
export * from "./default-names.ts";
// P6-03 (ADR-153): DAISY_* environment variables, HARBOR_* still read.
export * from "./env.ts";
export { buildPrompt } from "./prompt.ts";
export * from "./title.ts";
export * from "./agent-label.ts";
// P4-10: the ACP harness table (one entry per harness).
export * from "./acp-harnesses.ts";
export * from "./restart.ts";
export * from "./context-usage.ts";
export * from "./model-options.ts";
export * from "./scheduler.ts";
export * from "./resident-prompt.ts";
export * from "./guide.ts";
export * from "./native-tools.ts";
export * from "./notifications.ts";
// P1-00: the contracts by domain; this file stays the one public entry.
export * from "./session.ts";
export * from "./items.ts";
export * from "./message.ts";
export * from "./queue.ts";
export * from "./live.ts";
export * from "./profile.ts";
export * from "./permission-policy.ts";
export * from "./orchestration-capabilities.ts";
export * from "./workspace.ts";
export * from "./node.ts";
export * from "./user.ts";
export * from "./runner-job.ts";
export * from "./branding.ts";
// docs/contracts/limits.md (P1-05 starts it with the PIN rows).
export * from "./limits.ts";
// P2-03: the event outlet's shapes (docs/contracts/events.md, shared).
export * from "./events.ts";
export const API_VERSION = 1;

export {
  commonCommands,
  commandList,
  commandOffered,
  COMMAND_FEATURES,
} from "./commands";
// P4-11 (§5.5): the flat capability map the UI and the command line read.
export * from "./agent-features.ts";
export type { AgentCommand, AgentOperation } from "./commands";

export * from "./approvals.ts";
export * from "./ask-sidecar.ts";

export type {
  OrchestrationRun,
  OrchestrationTask,
  OrchestrationReview,
  OrchestrationReviewLevel,
  OrchestrationReport,
  OrchestrationStatus,
} from "./api/orchestration.ts";
// P1-06 (ADR-107): the local API's one table — routes, command-line
// metadata, docs. The definitions themselves stay under `api.*`.
export {
  api,
  API_ROUTES,
  API_GROUPS,
  findRoute,
  fillPath,
  pathParams,
  isExempt,
  cliCommandOf,
  cliCommands,
  cliExemptions,
  LOCAL_COMMANDS,
  OWNER_CHANNELS,
  SCOPES,
  EventsQuerySchema,
  secretInput,
  fileInput,
  cliTree,
  cliHelp,
  apiMarkdown,
  apiOpenApi,
  // P1-05: the PIN's header, rule and shapes.
  PIN_GRANT_HEADER,
  normalizePin,
  pinRuleError,
  PinStatusSchema,
  PinSetBodySchema,
  PinGrantBodySchema,
  PinGrantSchema,
  PIN_VIA,
  // D-40 ①: the PIN on some channels only.
  pinFor,
  // P6-23a (ADR-159 §7): a route's text in a language.
  routeText,
  routeTextKey,
  describedText,
  exemptText,
  groupTitle,
  localizeSchema,
  fieldText,
  limitsText,
  API_TEXT_PARAMS,
} from "./api/index.ts";
export {
  HARNESS_CONFIG_OPERATIONS,
  SESSION_OPERATION_NAMES,
  TERMINAL_OPERATION,
} from "./api/operations.ts";
export type {
  AnyRoute,
  RouteDef,
  Scope as ApiScope,
  Channel as ApiChannel,
  OwnerChannel as ApiOwnerChannel,
  AuthMode as ApiAuthMode,
  ApiGroup,
  ApiInput,
  ApiOutput,
  ApiBody,
  ApiQuery,
  ApiParams,
  CliCommandMeta,
  CliParam,
  CliNode,
  AuditRecord,
  AuditPage,
  AuditActor,
  LogLineOut,
  NotificationsPage,
  PinStatus,
  PinVia,
} from "./api/index.ts";
export type { AccessStatus } from "./api/access.ts";
// P6-20 (ADR-159): the display language setting.
export { LanguageViewSchema, type LanguageView } from "./api/settings.ts";
