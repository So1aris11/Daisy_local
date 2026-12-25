/**
 * P1-03 (ADR-110): how the owner gets in on this machine — the web page's
 * session (a one-time code from `daisy open`, or none on this machine with
 * the passcode off) and the passcode (D-09, 5.12).
 * packages/daisy/src/access/routes.ts.
 */
import { z } from "zod";
import { cmd, exempt, group, json, route, secretInput } from "./route.ts";

/** Who reaches the local web page, and how (GET /api/access). */
export interface AccessStatus {
  local: {
    url: string | null;
    port: number | null;
    /** derived (from the uid), remembered, given (explicit), moved (taken, a free one used). */
    portSource: "derived" | "remembered" | "given" | "moved" | null;
  };
  passcode: {
    mode: "auto" | "on" | "off";
    /** What applies now: on when set on, or (auto) on a shared machine. */
    effective: boolean;
    /** auto's reading of this machine: other people's accounts on it. */
    sharedHost: boolean;
  };
}

const faceUrl = z.object({
  code: z.string(),
  url: z.string(),
  expiresAt: z.number(),
});

export const access = group("settings", {
  webSession: route({
    method: "POST",
    path: "/api/web/session",
    scope: null,
    auth: "one-time-code",
    body: z
      .object({
        code: secretInput(z.string().min(16).max(200)).optional(),
        /**
         * ADR-163 review H-1: the session this page already holds (`daisy
         * open` opened again, a new tab). When it is a confirmed web
         * session, the new one is confirmed too (the PIN is not asked again).
         */
        keep: secretInput(z.string().min(16).max(200)).optional().describe("api.field.access.keep"),
      })
      .strict(),
    output: json<{ token: string; expiresAt: number; face: "local"; confirmed: boolean }>(
      "{ token, expiresAt, face, confirmed }",
    ),
    errors: ["passcode_required", "code_invalid"],
    cli: exempt(),
  }),
  webLogout: route({
    method: "DELETE",
    path: "/api/web/session",
    scope: "daisy:session:read",
    channels: ["web"],
    output: json<{ ok: true }>("{ ok: true }"),
    cli: exempt(),
  }),
  openCode: route({
    method: "POST",
    path: "/api/web/open-code",
    scope: "daisy:manage",
    // The command line (`daisy open`) and the owner's own web page only.
    channels: ["web", "cli"],
    output: json(faceUrl, "{ code, url, expiresAt }"),
    errors: ["face_down"],
    cli: exempt(),
  }),
  show: route({
    method: "GET",
    path: "/api/access",
    scope: "daisy:manage",
    output: json<AccessStatus>("AccessStatus"),
    cli: cmd("access show"),
  }),
  passcode: route({
    method: "PUT",
    path: "/api/access/passcode",
    scope: "daisy:grant",
    pin: true,
    body: z.object({ mode: z.enum(["auto", "on", "off"]) }).strict(),
    output: json<AccessStatus>("AccessStatus"),
    errors: ["pin_required"],
    cli: cmd("access passcode", { args: ["mode"] }),
  }),
});
