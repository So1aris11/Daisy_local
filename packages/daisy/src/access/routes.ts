/**
 * P1-03 (ADR-110): the routes of packages/contracts/src/api/access.ts and
 * GET /api/me. Who may call each is decided by the guard from the
 * definitions; these handlers only do the work. Local-only: the local web
 * session (a one-time code from `daisy open`, or none on this machine with
 * the passcode off) and the passcode mode.
 */
import { ownerT } from "../platform/language.ts";
import type { FastifyInstance } from "fastify";
import { api } from "../../../contracts/src/api/index.ts";
import type { AccessStatus } from "../../../contracts/src/api/access.ts";
import { serve } from "../app/serve.ts";
import { LocalizedError } from "../app/errors.ts";
import type { Store } from "../store/index.ts";
import type { Access } from "./index.ts";
import { faceOf, rateIdOf } from "./faces.ts";
import { ownerUser } from "./owner.ts";
import { writeAccessConfig } from "./config.ts";
import type { Principal } from "./guard.ts";
import { commitLetIn } from "./let-in-commit.ts";

export function registerAccessRoutes(
  app: FastifyInstance,
  store: Store,
  a: Access,
): void {
  const A = api.access;
  const who = (req: any): Principal => {
    const p = req.daisyPrincipal as Principal | undefined;
    if (!p) throw new LocalizedError(401, "unauthenticated", "server-access.unauthenticated");
    return p;
  };
  const status = (): AccessStatus => {
    const c = a.config();
    return {
      local: {
        url: a.faces.local.url,
        port: a.faces.local.port,
        portSource: a.faces.local.source,
      },
      passcode: {
        mode: c.passcode,
        effective: a.passcodeOn(),
        sharedHost: a.sharedHost(),
      },
    };
  };

  serve(app, api.system.me, async (req) => {
    const p = who(req);
    if (p.channel !== "web" && p.channel !== "cli")
      throw new LocalizedError(403, "channel_not_allowed", "server-access.guard.channelOther");
    return { ...ownerUser(), channel: p.channel, face: "local" as const };
  });

  serve(
    app,
    A.webSession,
    async (req) => {
      const face = faceOf(req);
      const b = A.webSession.body.parse(req.body ?? {});
      let viaCode = false;
      // ADR-163 review H-1: known to be the owner in person (WebSessions).
      let confirmed = false;
      if (b.code) {
        const taken = a.web.takeCode(b.code, face);
        if (!taken) {
          a.guard.audit("anonymous", face, "web", "settings.webSession", "code_invalid");
          (req as any).daisyAudited = true; // P1-11: this row is the request's
          throw new LocalizedError(401, "code_invalid", "server-access.web.codeInvalid");
        }
        viaCode = true;
        confirmed = taken.confirmed;
      } else if (
        a.passcodeOn() ||
        // A page of this face asking (not a script without an Origin)…
        req.headers.origin === undefined ||
        // …from a process of the owner's own system account (review H-1:
        // an Origin header can be forged; another account — a service
        // account the shared-host check does not count — cannot pass
        // this; access/peer.ts, fails closed).
        !a.peerIsOwner(req)
      ) {
        a.guard.audit("anonymous", face, "web", "settings.webSession", "passcode_required");
        (req as any).daisyAudited = true;
        throw new LocalizedError(
          401,
          "passcode_required",
          "server-access.web.passcodeLocal",
        );
      }
      // A new tab, or `daisy open` again, in a browser where the PIN was
      // entered: the page shows a confirmed session it holds, and the new
      // one is confirmed too (the PIN is not asked again) — only a holder
      // of a confirmed session can pass this on, and it could act with
      // that one anyway.
      let kept = false;
      if (b.keep) {
        const old = a.web.find(b.keep);
        if (old && old.face === face && a.web.isConfirmed(old)) {
          confirmed = true;
          kept = true;
        }
      }
      const s = a.web.open(face, viaCode, { confirmed });
      store.audit("web", "web.session.open", JSON.stringify({ face, channel: "web", viaCode, confirmed, ...(kept ? { kept } : {}) }));
      return { ...s, face, confirmed };
    },
    {
      config: {
        // Review L-7: a code and a code-less ask are counted apart, so
        // failed code-less asks (a script, another account) never use up
        // the owner's budget for the link `daisy open` printed. Requests
        // the guard refused (another site, another Host) never get here.
        rateLimit: {
          max: 20,
          timeWindow: "1 minute",
          // After the body is read, so the key can tell a code from none.
          hook: "preHandler",
          keyGenerator: (req: any) =>
            `${rateIdOf(req)}:${req.body && typeof req.body === "object" && (req.body as any).code ? "code" : "nocode"}`,
        },
      },
    },
  );

  serve(app, A.webLogout, async (req) => {
    const p = who(req);
    if (p.webSession) a.web.close(p.webSession);
    return { ok: true as const };
  });

  const linkFor = (base: string | null, code: string) => {
    if (!base) throw new LocalizedError(409, "face_down", "server-access.web.faceDown");
    return `${base}/#code=${encodeURIComponent(code)}`;
  };
  const actor = (req: any) => req.daisyPrincipal?.label ?? "anonymous";
  const where = (req: any, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      face: req.daisyPrincipal?.face ?? faceOf(req),
      channel: req.daisyPrincipal?.channel ?? "none",
      ...extra,
    });
  serve(app, A.openCode, async (req) => {
    // ADR-163 review H-1: a code the owner's confirmed page asks for gives a
    // confirmed session; one the command line asks for (the owner's AI may
    // hold its credential) does not — that page enters the PIN once.
    const p = who(req);
    const c = a.web.issueCode("local", { confirmed: p.channel === "web" && !p.unconfirmed });
    store.audit(actor(req), "web.code", where(req, { for: "local" }));
    // In-process requests (tests) have no listening port: a link to it anyway.
    return { ...c, url: linkFor(a.faces.local.url ?? "http://127.0.0.1", c.code) };
  });

  serve(app, A.show, async () => status());

  serve(app, A.passcode, async (req) => {
    const b = A.passcode.body.parse(req.body);
    commitLetIn(req, () => {
      writeAccessConfig(a.dataDir, (c) => ({ ...c, passcode: b.mode }));
      if (a.passcodeOn()) a.web.drop("local", true);
    });
    store.audit(actor(req), "access.passcode", where(req, { mode: b.mode }));
    return status();
  });
}
