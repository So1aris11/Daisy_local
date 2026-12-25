/**
 * P1-05: the PIN (5.11 「PIN 码」, D-11, D-32; local-api.md §6). The
 * server side is packages/daisy/src/access/pin.ts. Wiring the PIN in front of
 * the 「放别人进来」 routes is stage 4 (P4-02); the local-only check of
 * `pin.reset` is P1-03's.
 */
import { z } from "zod";
import { cmd, exempt, group, json, route, secretInput } from "./route.ts";
import { PIN_LIMITS } from "../limits.ts";

/** The request header that carries a PIN grant (local-api.md §2, §6). */
export const PIN_GRANT_HEADER = "daisy-pin-grant";

/**
 * A PIN as compared: Unicode NFKC, so the web page and a terminal agree
 * and full-width digits (１２３４５６) are the ASCII ones.
 */
export const normalizePin = (pin: string) => pin.normalize("NFKC");

/**
 * Why `pin` cannot be a PIN (D-32), or null when it can: 6 to 128
 * characters (counted as Unicode code points after NFKC), no control
 * characters. Digits only is allowed. P6-23a: the answer is a pack key
 * (its params: `PIN_RULE_PARAMS`), said in the reader's language.
 */
export function pinRuleError(pin: string): "api.pin.rule.length" | "api.pin.rule.control" | null {
  const p = normalizePin(pin);
  const n = [...p].length;
  if (n < PIN_LIMITS.minLength || n > PIN_LIMITS.maxLength) return "api.pin.rule.length";
  if (/\p{Cc}/u.test(p)) return "api.pin.rule.control";
  return null;
}
/** The params of `pinRuleError`'s keys. */
export const PIN_RULE_PARAMS = { min: PIN_LIMITS.minLength, max: PIN_LIMITS.maxLength } as const;

// The schemas only bound the size; the rule itself is the server's
// (pinRuleError), so its answer says what is wrong in words.
const pinField = (key: string) =>
  secretInput(z.string().min(1).max(PIN_LIMITS.maxLength * 4).describe(key));

/**
 * Through which entry the PIN was set or reset (D-36: the owner is told,
 * on the web page, when and how): an owner channel (token.md §3),
 * `local` — a call inside this process on this machine,
 * `unknown` — before P1-03 the local API cannot tell its channels apart.
 */
export const PIN_VIA = ["web", "cli", "local", "unknown"] as const;
export type PinVia = (typeof PIN_VIA)[number];

/**
 * ADR-164 §1: how a reset asked for now would be confirmed on this machine
 * — `system`: the operating system asks the person at this computer (its
 * own password window); `wait`: nothing here can ask, so it takes effect
 * after `PIN_LIMITS.resetDelayMs` unless cancelled.
 */
export const PIN_RESET_CHECKS = ["system", "wait"] as const;
export type PinResetCheck = (typeof PIN_RESET_CHECKS)[number];

/** ADR-164 §1: a PIN reset asked for and not yet in force. */
export const PinResetPendingSchema = z.object({
  requestedAt: z.number().describe("api.field.pin.reset.requestedAt"),
  via: z.enum(PIN_VIA).describe("api.field.pin.reset.via"),
  check: z.enum(PIN_RESET_CHECKS).describe("api.field.pin.reset.check"),
  effectiveAt: z.number().nullable().describe("api.field.pin.reset.effectiveAt"),
});
export type PinResetPending = z.output<typeof PinResetPendingSchema>;

export const PinStatusSchema = z.object({
  set: z.boolean().describe("api.field.pin.set"),
  lockedUntil: z
    .number()
    .nullable()
    .describe("api.field.pin.lockedUntil"),
  setAt: z.number().nullable().describe("api.field.pin.setAt"),
  setVia: z.enum(PIN_VIA).nullable().describe("api.field.pin.setVia"),
  resetAt: z.number().nullable().describe("api.field.pin.resetAt"),
  resetVia: z.enum(PIN_VIA).nullable().describe("api.field.pin.resetVia"),
  /** ADR-164 §1: a reset waiting to take effect (null: none). Absent: an older Daisy. */
  reset: PinResetPendingSchema.nullable().optional().describe("api.field.pin.reset"),
  /** ADR-164 §1: how a reset would be confirmed here. */
  resetCheck: z.enum(PIN_RESET_CHECKS).optional().describe("api.field.pin.resetCheck"),
});
export type PinStatus = z.output<typeof PinStatusSchema>;

export const PinSetBodySchema = z
  .object({
    pin: pinField("api.field.pin.newPin"),
    oldPin: pinField("api.field.pin.oldPin").optional(),
  })
  .strict();

export const PinGrantBodySchema = z.object({ pin: pinField("api.field.pin.pin") }).strict();

export const PinGrantSchema = z.object({
  grant: z.string().describe("api.field.pin.grant"),
  expiresAt: z.number().describe("api.field.pin.expiresAt"),
});

/**
 * ADR-164 §1 (audit D-RK-A01): `daisy pin reset`. The new PIN comes with
 * the request and is put in force in the same step as the reset — there is
 * no moment with no PIN in which someone else could set theirs. `code`: a
 * few digits the terminal shows and the system's window repeats, so the
 * person can tell the window is about the command they just ran.
 */
export const PinResetBodySchema = z
  .object({
    confirm: z.literal(true).describe("api.route.settings.pinReset.field.confirm"),
    pin: pinField("api.field.pin.newPin"),
    code: z
      .string()
      .regex(/^\d{4,6}$/)
      .optional()
      .describe("api.route.settings.pinReset.field.code"),
  })
  .strict();

export const PinResetAnswerSchema = z.object({
  ok: z.literal(true),
  /** `done`: the PIN is the new one now; `waiting`: it will be at `effectiveAt` unless cancelled. */
  state: z.enum(["done", "waiting"]).describe("api.field.pin.reset.state"),
  check: z.enum(PIN_RESET_CHECKS).describe("api.field.pin.reset.check"),
  effectiveAt: z.number().nullable().describe("api.field.pin.reset.effectiveAt"),
});

export const pin = group("settings", {
  pinStatus: route({
    method: "GET",
    path: "/api/pin",
    // ADR-164 §1: a page of another site reads it too (a status, no secret) — to show a waiting reset.
    scope: "daisy:manage",
    output: json(PinStatusSchema, "PinStatus"),
    cli: cmd("pin status"),
  }),
  pinSet: route({
    method: "POST",
    path: "/api/pin",
    scope: "daisy:manage",
    body: PinSetBodySchema,
    output: json<{ ok: true }>("{ ok: true }"),
    errors: [
      "pin_invalid",
      "pin_old_required",
      "pin_wrong",
      "pin_locked",
      "pin_verifier_unreadable",
      "pin_set_local_only",
    ],
    cli: cmd("pin set"),
  }),
  pinGrant: route({
    method: "POST",
    path: "/api/pin/grant",
    scope: "daisy:grant",
    body: PinGrantBodySchema,
    output: json(PinGrantSchema, "{ grant, expiresAt }"),
    errors: ["pin_not_set", "pin_wrong", "pin_locked", "pin_verifier_unreadable"],
    cli: exempt(),
  }),
  pinReset: route({
    method: "POST",
    path: "/api/pin/reset",
    scope: "daisy:grant",
    channels: ["cli"],
    body: PinResetBodySchema,
    output: json(PinResetAnswerSchema, "{ ok, state, check, effectiveAt }"),
    errors: ["channel_not_allowed", "pin_invalid", "pin_reset_pending", "pin_reset_cooldown", "pin_reset_denied", "pin_unavailable"],
    cli: cmd("pin reset"),
  }),
  /**
   * ADR-164 §1: stop a reset that is waiting (or being asked about). Any of
   * the owner's own entries may — it takes nothing away from anyone, and it
   * is what the owner does when the reset was not theirs. Not a page of
   * another site.
   */
  pinResetCancel: route({
    method: "POST",
    path: "/api/pin/reset/cancel",
    scope: "daisy:manage",
    output: json<{ ok: true; cancelled: boolean }>("{ ok, cancelled }"),
    cli: cmd("pin reset-cancel"),
  }),
});
