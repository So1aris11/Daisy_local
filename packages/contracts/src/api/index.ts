/**
 * P1-06 (ADR-107): the local API's one table. A new route is one entry in
 * one of these files; the server registers it from here (packages/daisy
 * `serve`), and the docs (scripts/gen-api-docs.ts), the command-line
 * metadata (cli.ts) and the client's types (`client.call`) follow.
 */
import type { AnyRoute, ApiGroup } from "./route.ts";
import { sessions } from "./sessions.ts";
import { messages } from "./messages.ts";
import { operations } from "./operations.ts";
import { sessionTools } from "./session-tools.ts";
import { prompts, sessionPrompts } from "./prompts.ts";
import { approvals } from "./approvals.ts";
import { profiles } from "./profiles.ts";
import { workspaces } from "./workspaces.ts";
import { settings } from "./settings.ts";
import { pin } from "./pin.ts";
import { attachments } from "./attachments.ts";
import { system } from "./system.ts";
import { access } from "./access.ts";
import { audit } from "./audit.ts";
import { notifications } from "./notifications.ts";
import { events } from "./events.ts";
import { orchestration } from "./orchestration.ts";

export * from "./route.ts";
export * from "./text-params.ts";
export * from "./schema-info.ts";
export * from "./cli.ts";
export * from "./docs.ts";
export { LanguageViewSchema, type LanguageView } from "./settings.ts";
export * from "./audit.ts";
export type { NotificationsPage } from "./notifications.ts";
export { EventsQuerySchema } from "./events.ts";
export {
  PIN_GRANT_HEADER,
  normalizePin,
  pinRuleError,
  PinStatusSchema,
  PinSetBodySchema,
  PinGrantBodySchema,
  PinGrantSchema,
  PIN_VIA,
  type PinStatus,
  type PinVia,
} from "./pin.ts";

/** Every route, by the file it is defined in: `api.sessions.create`. */
export const api = {
  sessions,
  messages,
  operations,
  sessionTools,
  sessionPrompts,
  prompts,
  approvals,
  profiles,
  workspaces,
  settings,
  pin,
  attachments,
  system,
  access,
  audit,
  notifications,
  events,
  orchestration,
};

/**
 * The groups in docs / help order (5.10). Their one-line titles are the
 * packs' `api.group.<id>` (P6-23a, route.ts `groupTitle`).
 */
export const API_GROUPS: readonly { id: ApiGroup }[] = [
  { id: "session" },
  { id: "approval" },
  { id: "profile" },
  { id: "workspace" },
  { id: "settings" },
  { id: "attachment" },
  { id: "system" },
  { id: "events" },
];

/** All definitions, flat, in table order. */
export const API_ROUTES: readonly AnyRoute[] = Object.values(api).flatMap((g) =>
  Object.values(g as Record<string, AnyRoute>),
);

/** The definition of `METHOD path` (path as registered, with `:params`). */
export function findRoute(method: string, path: string): AnyRoute | undefined {
  return API_ROUTES.find((r) => r.method === method && r.path === path);
}
