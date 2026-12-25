import { registerSecret } from "../observe/redact.ts";
import type { FastifyInstance } from "fastify";
import { api } from "../../../contracts/src/api/index.ts";
import {
  PIN_VIA,
  type PinVia,
} from "../../../contracts/src/index.ts";
import { holderOf as principalHolder, type Principal } from "../access/guard.ts";
import { PinError, type PinResetRequest } from "../access/pin.ts";
import { systemOwnerPresence, type OwnerPresence } from "../access/owner-presence.ts";
import { OWNER_ID } from "../access/owner.ts";
import { PIN_LIMITS } from "../../../contracts/src/limits.ts";
import type { PinResetCheck } from "../../../contracts/src/api/pin.ts";
import type { MessageKey } from "../../../contracts/src/i18n.ts";
import { ownerT } from "../platform/language.ts";
import { log } from "../observe/log.ts";
import { LocalizedError, sayMsg, type MsgParams } from "./errors.ts";
import { serve } from "./serve.ts";
import type { AppContext } from "./context.ts";
/**
 * P1-05: the PIN's routes (packages/contracts/src/api/pin.ts). Who: the
 * owner, through the channel and face the guard (P1-03, access/guard.ts)
 * allowed from the definitions — `pinReset` is the command line on this
 * machine only (`channels: ["cli"]`; the command line's credential is
 * valid on the local face only). The audit names the action and the entry
 * (`pin@<via>`), never the PIN or a grant (S-1).
 */
export function registerPinRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { store, pin, user: admin } = ctx;
  const P = api.pin;
  const target = (via: PinVia) => `pin@${via}`;
  /** Refusals worth the owner's attention are audited too. */
  const auditRefusal = (uid: string, action: string, via: PinVia, e: unknown) => {
    if (!(e instanceof PinError)) return;
    if (e.code === "pin_wrong") store.audit(uid, `${action}.wrong`, target(via));
    if (e.justLocked) store.audit(uid, "pin.locked", target(via));
    if (e.code === "pin_verifier_unreadable")
      store.audit(uid, "pin.unreadable", target(via));
  };
  // ── ADR-164 §1 (audit D-RK-A01): a reset needs the owner in person ──────
  const presence: OwnerPresence = ctx.opts.ownerPresence ?? systemOwnerPresence();
  const checkOf = (): PinResetCheck => (presence.kind() === "none" ? "wait" : "system");
  /** The system's window being shown now, by request id (cancel closes it). */
  const asking = new Map<string, AbortController>();
  const pendingView = (r: PinResetRequest | null) =>
    r ? { requestedAt: r.requestedAt, via: r.via, check: (r.how === "os" ? "system" : "wait") as PinResetCheck, effectiveAt: r.effectiveAt } : null;
  /** Told once per event, on every page and device (the notification list; `kind: approval`, information only). */
  const tell = (key: MessageKey, params: MsgParams, event: string) => {
    try {
      ctx.notifications.emit({
        userId: OWNER_ID,
        key: `approval:notice:pin-reset:${event}:${Date.now()}:notice`,
        kind: "approval",
        title: sayMsg(ownerT(), key, params).slice(0, 300),
        subject: "notice:pin-reset",
        notificationId: `approval:notice:pin-reset:${event}`,
      });
    } catch {
      // The notice is extra: the banner (pinStatus.reset) and the audit are what count.
    }
  };
  /**
   * Stop every turn that is running or waiting, and every kept process
   * (audit D-RK-A01: a turn that brought the reset about must not go on
   * to use it). Before the reset; a session that fails to stop is logged
   * and does not hold the reset back.
   */
  const stopEveryTurn = (): number => {
    let n = 0;
    const ids = new Set<string>([
      ...store.all("SELECT DISTINCT session_id FROM jobs WHERE status IN ('pending','queued','running','appended')").map((r: any) => String(r.session_id)),
      ...store.all("SELECT session_id FROM live_sessions").map((r: any) => String(r.session_id)),
    ]);
    for (const sid of ids) {
      try {
        const s = store.session(sid);
        if (!s) continue;
        ctx.stopWork(s);
        ctx.live.stop(sid);
        n++;
      } catch (e) {
        log.warn("pin reset: could not stop a session's work", { session: sid, error: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    }
    return n;
  };
  /** The request takes effect: turns stop, the reset and the new PIN in one transaction, the record. */
  const finish = (r: PinResetRequest, by: string, how: "system" | "device" | "wait") => {
    const stopped = stopEveryTurn();
    try {
      pin.completeReset(r.id);
    } catch (e) {
      // The request is over (not left to be tried again and again): the owner asks anew.
      if (pin.endReset(r.id, "failed", by, "revoke")) store.audit(by, "pin.reset.failed", JSON.stringify({ why: "revoke" }));
      throw e;
    }
    store.audit(by, "pin.reset", target(r.via));
    store.audit(by, "pin.reset.confirmed", JSON.stringify({ by: how, via: r.via, turnsStopped: stopped }));
    tell("server-app.pin.reset.doneNotice", {}, "done");
  };
  /** A waiting reset whose time has come takes effect (the timer, and every status read). */
  const applyDue = () => {
    const r = pin.pendingReset();
    if (!r || r.how !== "wait" || r.effectiveAt === null || r.effectiveAt > Date.now()) return;
    try {
      finish(r, "system", "wait");
    } catch (e) {
      log.warn("pin reset: the waiting reset could not take effect", { error: String((e as Error)?.message ?? e).slice(0, 300) });
    }
  };
  // A request the system was asking about when Daisy stopped: nobody answered it.
  {
    const left = pin.pendingReset();
    if (left?.how === "os" && pin.endReset(left.id, "failed", "system", "restart")) store.audit("system", "pin.reset.failed", JSON.stringify({ why: "restart" }));
  }
  const due = setInterval(applyDue, 30_000);
  (due as any).unref?.();
  app.addHook("onClose", async () => {
    clearInterval(due);
    for (const ac of asking.values()) ac.abort();
  });

  serve(app, P.pinStatus, async (req) => {
    admin(req);
    applyDue();
    return { ...pin.status(), reset: pendingView(pin.pendingReset()), resetCheck: checkOf() };
  });
  serve(app, P.pinSet, async (req) => {
    const u = admin(req),
      via = requestChannel(req);
    const b = P.pinSet.body.parse(req.body);
    const st = pin.status();
    const change = st.set;
    // P4-02 review H-1 (D-36): after a local reset, the first PIN is set on
    // this machine's command line only — not from a page or a token that
    // may belong to whoever caused the reset.
    const p = req.daisyPrincipal as Principal | undefined;
    if (!st.set && st.resetAt !== null && !(p?.channel === "cli" && p.face === "local")) {
      store.audit(u.id, "pin.set.refused", target(via));
      throw new LocalizedError(403, "pin_set_local_only", "server-app.pin.setLocalOnly");
    }
    try {
      pin.set(b.pin, b.oldPin, via);
    } catch (e) {
      auditRefusal(u.id, "pin.change", via, e);
      throw e;
    }
    store.audit(u.id, change ? "pin.change" : "pin.set", target(via));
    return { ok: true };
  });
  serve(app, P.pinGrant, async (req, reply) => {
    const u = admin(req),
      via = requestChannel(req);
    const b = P.pinGrant.body.parse(req.body);
    try {
      const principal = req.daisyPrincipal as Principal | undefined;
      const g = pin.grant(b.pin, holderOf(req));
      store.audit(u.id, "pin.grant", target(via));
      // ADR-163 review H-1: the PIN entered in a web page of this machine
      // confirms that page is the owner in person (access/web-sessions.ts).
      const p = req.daisyPrincipal as Principal | undefined;
      if (p?.channel === "web" && p.webSession && ctx.access.web.confirm(p.webSession))
        store.audit(u.id, "web.session.confirm", JSON.stringify({ face: p.face, channel: p.channel, via: "pin" }));
      reply.header("Cache-Control", "no-store");
      return g;
    } catch (e) {
      auditRefusal(u.id, "pin.grant", via, e);
      throw e;
    }
  });
  serve(app, P.pinReset, async (req) => {
    const u = admin(req);
    const b = P.pinReset.body.parse(req.body);
    await (presence as { ready?: Promise<unknown> }).ready;
    const how = presence.kind() === "none" ? "wait" : "os";
    let r: PinResetRequest;
    try {
      r = pin.requestReset(b.pin, { via: "cli", how });
    } catch (e) {
      if (e instanceof PinError && e.code !== "pin_invalid") store.audit(u.id, "pin.reset.refused", JSON.stringify({ why: e.code }));
      throw e;
    }
    store.audit(u.id, "pin.reset.request", JSON.stringify({ via: "cli", check: how === "os" ? "system" : "wait" }));
    const waiting = (x: PinResetRequest) => {
      tell("server-app.pin.reset.waitingNotice", { at: new Date(x.effectiveAt ?? 0).toISOString() }, "waiting");
      return { ok: true as const, state: "waiting" as const, check: "wait" as const, effectiveAt: x.effectiveAt };
    };
    if (how === "wait") return waiting(r);
    // The system asks the person at this computer — this process waits for its answer.
    const ac = new AbortController();
    asking.set(r.id, ac);
    let answer: Awaited<ReturnType<OwnerPresence["verify"]>>;
    try {
      answer = await presence.verify({
        prompt: sayMsg(ownerT(), b.code ? "server-app.pin.reset.systemPromptCode" : "server-app.pin.reset.systemPrompt", { code: b.code ?? "" }),
        timeoutMs: PIN_LIMITS.resetCheckTimeoutMs,
        signal: ac.signal,
      });
    } catch {
      answer = "denied";
    } finally {
      asking.delete(r.id);
    }
    // Cancelled (or otherwise ended) while the window was up: nothing to do.
    if (pin.pendingReset()?.id !== r.id) {
      store.audit(u.id, "pin.reset.denied", JSON.stringify({ why: "ended" }));
      throw new LocalizedError(409, "pin_reset_none", "server-access.pin.resetNone");
    }
    if (answer === "verified") {
      finish(r, u.id, "system");
      return { ok: true as const, state: "done" as const, check: "system" as const, effectiveAt: null };
    }
    if (answer === "unavailable") {
      store.audit(u.id, "pin.reset.wait", JSON.stringify({ why: "system_cannot_ask" }));
      return waiting(pin.resetToWait(r.id));
    }
    pin.endReset(r.id, "denied", u.id, "system");
    store.audit(u.id, "pin.reset.denied", JSON.stringify({ why: "system" }));
    tell("server-app.pin.reset.deniedNotice", {}, "denied");
    throw new LocalizedError(403, "pin_reset_denied", "server-app.pin.reset.denied");
  });
  serve(app, P.pinResetCancel, async (req) => {
    const u = admin(req),
      via = requestChannel(req);
    const r = pin.endReset(null, "cancelled", u.id, via);
    if (r) {
      asking.get(r.id)?.abort();
      store.audit(u.id, "pin.reset.cancel", target(via));
      tell("server-app.pin.reset.cancelledNotice", {}, "cancelled");
    }
    return { ok: true as const, cancelled: !!r };
  });
}

/**
 * The credential a request came with — what a PIN grant is bound to
 * (local-api.md §6.3): `holderOf(principal)` — `web:<the web session's
 * SHA-256>`, or `cli` (whose grant is used up at once).
 */
export function holderOf(req: any): string {
  const p = req?.daisyPrincipal as Principal | undefined;
  if (!p) throw new LocalizedError(401, "unauthenticated", "server-app.auth.noCredential");
  return principalHolder(p);
}

/** Which entry a request came through (the guard's principal), for the audit and the D-36 notice. */
export function requestChannel(req: any): PinVia {
  const c = req?.daisyPrincipal?.channel;
  return (PIN_VIA as readonly string[]).includes(c) ? (c as PinVia) : "unknown";
}
