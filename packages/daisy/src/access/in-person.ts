/**
 * ADR-164 §2 (audit D-RK-A02, X-RK-04): "the owner in person" for a change
 * that only sometimes needs it — a route whose definition cannot say `pin`
 * because most of its calls need none (saving an identity's model is not
 * turning its permission prompts off).
 *
 * The same level as answering the AI's tool approvals (5.11, ADR-163
 * review H-1), plus the PIN where that level is not reached:
 *
 *   a confirmed page of this Daisy            yes (D-40: the web page is not
 *                                             asked for the PIN again)
 *   the command line                          the PIN (its credential may be
 *                                             the owner's AI); the grant is
 *                                             used up by this one request
 *   a page not confirmed yet                  the PIN entered in it once
 *                                             (`pin_confirm_required`: the
 *                                             page asks and sends again)
 *
 * The handler calls it before it persists; a refusal is thrown (and the
 * caller audits it — who, which entry, never the PIN or a grant, S-1).
 */
import { LocalizedError } from "../app/errors.ts";
import type { MessageKey } from "../../../contracts/src/i18n.ts";
import { registerSecret } from "../observe/redact.ts";
import { holderOf, type Principal } from "./guard.ts";
import { PIN_GRANT_HEADER, type PinService } from "./pin-seam.ts";
import type { WebSessions } from "./web-sessions.ts";

export interface InPersonDeps {
  pin: PinService | undefined;
  web: Pick<WebSessions, "confirm">;
  /** Recorded when a PIN grant sent along confirms the page. */
  audit: (action: string, target: string) => void;
}

/** How the request was taken for the owner in person (for the audit). */
export type InPersonProof = "page" | "pin";

/**
 * Throws 403 unless this request is the owner in person; returns how it
 * was. `ownPageOnly`: what to say to a page of another site.
 */
export function requireInPerson(req: any, d: InPersonDeps, ownPageOnly: MessageKey): InPersonProof {
  const p = req?.daisyPrincipal as Principal | undefined;
  if (!p) throw new LocalizedError(401, "unauthenticated", "server-app.auth.noCredential");
  if (p.kind === "owner" && p.channel === "web" && !p.unconfirmed) return "page";
  const g = req.headers?.[PIN_GRANT_HEADER];
  const grant = typeof g === "string" ? g : undefined;
  registerSecret(grant); // S-1
  const refused = () =>
    p.channel === "web"
      ? new LocalizedError(403, "pin_confirm_required", "server-access.guard.pinConfirmRequired")
      : new LocalizedError(403, "pin_required", "server-access.guard.pinRequired");
  if (!d.pin || !d.pin.check(grant, holderOf(p))) throw refused();
  // The command line's holder is one name for every command-line process
  // (the AI's too): its grant is good for one request (guard.ts, review M-3).
  if (p.channel === "cli" && (typeof d.pin.consume !== "function" || !d.pin.consume(grant!, holderOf(p)))) throw refused();
  if (p.channel === "web" && p.webSession && d.web.confirm(p.webSession)) {
    d.audit("web.session.confirm", JSON.stringify({ face: p.face, channel: p.channel, via: "grant" }));
    delete p.unconfirmed;
  }
  return "pin";
}
