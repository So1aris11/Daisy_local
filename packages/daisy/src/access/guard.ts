import { independentReview } from "../tools/review-guard.ts";
/**
 * P1-03 (5.11, 5.12, ADR-101, ADR-107 §2, ADR-110), local-only edition:
 * the one place that decides whether a request gets through. Every check
 * reads the route's definition (`routeDef(req)`); handlers never check who
 * is calling.
 *
 * For every request, in order:
 *
 * 1. Host: the local face's own names only (127.0.0.1 / localhost, its port;
 *    DNS rebinding).
 * 2. API routes: a foreign `Origin`, or `Sec-Fetch-Site` other than
 *    same-origin / none, is refused (W-1: another web page's request).
 * 3. No definition: a route outside the table under /api is refused (only
 *    a path that matches nothing gets its 404).
 * 4. Public (`scope: null`): health, and the web page's session exchange
 *    (which checks its own one-time code). The live socket authenticates
 *    its first frame with the same `identify` / `authorize`.
 * 5. Identify the credential (`Authorization: Bearer`):
 *    - the command line's local credential (`dcli_…`, local only),
 *    - a local web session (`dweb_…`; a code-less one no longer counts
 *      once the passcode applies),
 *    - an AI's working credential (opaque random token kept in memory,
 *      verified here; local only, its turn still running in that session).
 *    Nothing valid → 401.
 * 6. Authorize against the definition: the channel (`channels`: the command
 *    line cannot answer the AI's approvals), the AI's own session
 *    (`aiSelf`), the scope, the PIN (`pin`, PinService.check; no service
 *    → refused).
 *
 * ADR-163 security review (H-1): a web session of this machine not known
 * to be the owner in person (`unconfirmed`: traded for a code the command
 * line asked for, or made without a code — the owner's AI can do either)
 * counts as the command line until the PIN is entered in it once: no
 * route closed to the command line (answering the AI's approvals and
 * questions), the PIN on what wants it from the command line — refused 403
 * `pin_confirm_required`; a PIN grant of that session sent with the
 * request, or a PIN entered there (app/pin.ts), confirms it.
 *
 * Every refusal is answered `{ error, code }` (+ WWW-Authenticate) and
 * audited: who, face and channel, which route, why — never the
 * credential, the PIN or the request's query (S-1). P1-11: under the
 * request's trace id (observe/request-audit.ts); an allowed request is
 * audited when it is answered (same module).
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  pinFor,
  type AnyRoute,
  type ApiScope as Scope,
} from "../../../contracts/src/index.ts";
import { routeDef } from "../app/serve.ts";
import { requestT } from "../app/language.ts";
import type { Store } from "../store/index.ts";
import type { CliCredential } from "./cli-credential.ts";
import { CLI_PREFIX } from "./cli-credential.ts";
import type { WebSessions } from "./web-sessions.ts";
import { WEB_PREFIX } from "./web-sessions.ts";
import type { AiCredentials } from "./ai-credential.ts";
import { AI_SCOPES } from "./ai-credential.ts";
import { faceOf, type Faces } from "./faces.ts";
import type { Face } from "./ports.ts";
import { PIN_GRANT_HEADER, type PinService } from "./pin-seam.ts";
import type { AccessConfig } from "./config.ts";
import { bindPrincipal } from "../observe/request-audit.ts";
import { registerSecret } from "../observe/redact.ts";
import { sealLetIn } from "./let-in-commit.ts";
import type { MessageKey } from "../../../contracts/src/i18n.ts";

/** Routes outside the table that may pass (static files, review L-3). */
const OPEN_ROUTES = new Set(["/terminal-assets/:name", "/*", "/"]);

export const OWNER_SCOPES: readonly Scope[] = [
  "daisy:session:read",
  "daisy:session:write",
  "daisy:manage",
  "daisy:grant",
  // P2-03 (scopes.md, README 待决点 2 → B): the event outlet only.
  "daisy:events:read",
];

/**
 * Who a request is on this machine (the authentication result).
 *
 * - `owner`: the local web page or the command line.
 * - `ai`: an AI's working credential (its turn, its session, local only).
 */
export interface Principal {
  kind: "owner" | "ai";
  channel: "web" | "cli" | "ai";
  face: Face;
  /** For the audit: `web`, `cli`, `ai:<session>` — never a credential. */
  label: string;
  scopes: readonly Scope[];
  /** A web session's hash (logout; binding a PIN grant). */
  webSession?: string;
  /** The AI's session and turn. */
  sessionId?: string;
  jobId?: string;
  /** P1-11: the AI's turn's trace id (what it does continues that trace). */
  trace?: string;
  /**
   * ADR-163 review H-1: a web session not yet known to be the owner in
   * person — the command line's equal until the PIN is entered in it once
   * (WebSessions.isConfirmed).
   */
  unconfirmed?: true;
}

/**
 * Who a PIN grant is bound to (local-api.md §6.3): the web session that
 * traded it, or the command line. A grant taken by one is no good to the
 * other.
 */
export const holderOf = (p: Principal): string =>
  p.webSession ? `web:${p.webSession}` : p.channel;

export interface Denial {
  status: 401 | 403 | 404;
  code: string;
  /** P6-23b: said in the caller's language when the refusal is written. */
  key: MessageKey;
  /** For a 403 (WWW-Authenticate: insufficient_scope). */
  scope?: string;
  /** Review L-1: why, for the audit only (the caller still gets `code`). */
  auditWhy?: string;
}

const deny = (
  status: Denial["status"],
  code: string,
  key: MessageKey,
  scope?: string,
): Denial => ({ status, code, key, ...(scope ? { scope } : {}) });

const NO_CREDENTIAL = deny(
  401,
  "unauthenticated",
  "server-access.guard.noCredential",
);

export interface GuardDeps {
  dataDir: string;
  store: Store;
  cli: CliCredential;
  web: WebSessions;
  ai: AiCredentials;
  faces: Faces;
  pin: () => PinService | undefined;
  /** Is the passcode in force on the local face now? */
  passcodeOn: () => boolean;
  config: () => AccessConfig;
}

export function accessGuard(d: GuardDeps) {
  // ── identify ─────────────────────────────────────────────────────────
  /** Web and command-line credentials (synchronous: no signature). */
  function identifyOwner(token: string, face: Face): Principal | null {
    if (token.startsWith(CLI_PREFIX)) {
      if (face !== "local" || !d.cli.matches(token)) return null;
      return { kind: "owner", channel: "cli", face, label: "cli", scopes: OWNER_SCOPES };
    }
    if (token.startsWith(WEB_PREFIX)) {
      const s = d.web.find(token);
      if (!s || s.face !== face) return null;
      // Made without a code while the passcode was off: void once it applies.
      if (!s.viaCode && d.passcodeOn()) {
        d.web.close(s.hash);
        return null;
      }
      return {
        kind: "owner",
        channel: "web",
        face,
        label: "web",
        scopes: OWNER_SCOPES,
        webSession: s.hash,
        ...(d.web.isConfirmed(s) ? {} : { unconfirmed: true as const }),
      };
    }
    return null;
  }
  /** Any credential; the AI's is checked against its running turn. */
  async function identify(
    token: string,
    face: Face,
    why?: { why?: string },
  ): Promise<Principal | null> {
    if (!token || token.length > 8192) return null;
    const owner = identifyOwner(token, face);
    if (owner) return owner;
    // Never a JWT any more: anything that looks like one is nobody's.
    if (token.split(".").length === 3 && token.length > 128) {
      if (why) why.why = "invalid_token";
      return null;
    }
    if (face !== "local") return null;
    const c = await d.ai.verify(token);
    if (!c) return null;
    const job = d.store.one(
      "SELECT session_id,status,trace FROM jobs WHERE id=?",
      c.jobId,
    );
    if (!job || job.session_id !== c.sessionId || job.status !== "running")
      return null;
    return {
      kind: "ai",
      channel: "ai",
      face,
      label: `ai:${c.sessionId}`,
      scopes: AI_SCOPES,
      sessionId: c.sessionId,
      jobId: c.jobId,
      ...(job.trace ? { trace: job.trace } : {}),
    };
  }

  // ── authorize ────────────────────────────────────────────────────────
  function authorize(
    p: Principal,
    def: AnyRoute,
    params: Record<string, unknown> | undefined,
    headers: Record<string, unknown>,
  ): Denial | null {
    if (!(def.channels as readonly string[]).includes(p.channel))
      return deny(
        403,
        "channel_not_allowed",
        p.channel === "cli"
          ? "server-access.guard.channelCli"
          : p.channel === "ai"
            ? "server-access.guard.channelAi"
            : "server-access.guard.channelOther",
      );
    // ADR-163 review H-1: not yet known to be the owner in person — the
    // command line's equal. What the command line may not do (answer the
    // AI), or does only with the PIN (D-40 ①), waits for the PIN entered
    // in this page once; a grant of this page's sent along confirms it now.
    const cliCannot = !(def.channels as readonly string[]).includes("cli") && def.id !== "settings.webLogout";
    if (p.unconfirmed && p.webSession && (cliCannot || pinFor(def, "cli"))) {
      const pin = d.pin();
      const g = headers[PIN_GRANT_HEADER];
      const grant = typeof g === "string" ? g : undefined;
      registerSecret(grant);
      if (!pin || !pin.check(grant, holderOf(p)))
        return deny(403, "pin_confirm_required", "server-access.guard.pinConfirmRequired");
      if (d.web.confirm(p.webSession))
        d.store.audit("web", "web.session.confirm", JSON.stringify({ face: p.face, channel: p.channel, via: "grant" }));
      delete p.unconfirmed;
    }
    if (p.kind === "ai") {
      const own = def.aiSelf ? params?.[def.aiSelf] : undefined;
      if (!def.aiSelf || own !== p.sessionId)
        return deny(403, "not_own_session", "server-access.guard.notOwnSession");
      // This credential is for the host's per-assignment RPC only. In
      // particular it cannot read a session dump or other sessions.
      if (def.id !== "session.orchestrationRpc" && p.sessionId &&
          independentReview(d.store.session(p.sessionId)))
        return deny(403, "orchestration_role", "server-orchestration.role");
    }
    if (def.scope && !p.scopes.includes(def.scope))
      return deny(403, "insufficient_scope", "server-access.guard.insufficientScope", def.scope);
    // D-40 ①: a route may want the PIN on some channels only (`pinOn`).
    if (pinFor(def, p.channel)) {
      const pin = d.pin();
      if (!pin)
        return deny(403, "pin_unavailable", "server-access.guard.pinUnavailable");
      const g = headers[PIN_GRANT_HEADER];
      const grant = typeof g === "string" ? g : undefined;
      registerSecret(grant); // S-1: a grant never reaches a log line
      const needPin = deny(
        403,
        "pin_required",
        "server-access.guard.pinRequired",
      );
      if (!pin.check(grant, holderOf(p))) return needPin;
      // Review M-3: the command line's holder is one fixed name for every
      // command-line process (the AI's too), so its grant is good for one
      // request only — used up here, right after it passed. A PinService
      // without `consume` cannot do that: the command line is refused.
      if (p.channel === "cli") {
        if (typeof pin.consume !== "function") return needPin;
        if (!pin.consume(grant!, holderOf(p))) return needPin;
      }
    }
    return null;
  }

  // ── audit (refusals) ─────────────────────────────────────────────────
  let windowStart = 0,
    written = 0,
    suppressed = 0;
  const PER_MINUTE = 300;
  /**
   * One refusal (ADR-110 §6). P1-11: with the context columns too — who
   * (the principal, when one was recognised), the route, the object, the
   * code, under the request's trace id (observe/request-audit.ts).
   */
  function audit(
    who: string,
    face: Face,
    channel: string,
    target: string,
    why: string,
    more: { principal?: Principal | null; route?: string; object?: string; status?: number } = {},
  ) {
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      if (suppressed)
        d.store.audit("system", "access.denied.suppressed", JSON.stringify({ count: suppressed }));
      windowStart = now;
      written = 0;
      suppressed = 0;
    }
    if (written >= PER_MINUTE) {
      suppressed++;
      return;
    }
    written++;
    try {
      const p = more.principal;
      d.store.audit(
        who,
        "access.denied",
        JSON.stringify({ face, channel, target: target.slice(0, 300), why }),
        {
          actor: p ? (p.kind === "ai" ? "ai" : p.channel === "cli" ? "cli" : "owner") : "anonymous",
          face,
          channel: (p?.channel ?? channel) as any,
          ...(p?.sessionId ? { sessionId: p.sessionId } : {}),
          ...(p?.jobId ? { jobId: p.jobId } : {}),
          ...(p?.kind === "ai" && p.trace ? { traceId: p.trace } : {}),
          route: more.route ?? target.split(" ")[0],
          object: more.object ?? "",
          outcome: "denied",
          reason: why,
          ...(more.status ? { status: more.status } : {}),
        },
      );
    } catch {
      // The audit must never turn a refusal into a 500.
    }
  }
  /** What a request is about, for the audit: the route, or its path (no query). */
  const targetOf = (req: any, def?: AnyRoute) =>
    def ? `${def.id} ${req.method} ${req.url.split("?")[0]}` : `${req.method} ${String(req.url).split("?")[0]}`;

  function refuse(
    reply: FastifyReply,
    req: any,
    x: Denial,
    who: Principal | null,
    def?: AnyRoute,
  ) {
    const face = faceOf(req);
    req.daisyAudited = true;
    audit(who?.label ?? "anonymous", face, who?.channel ?? "none", targetOf(req, def), x.auditWhy ?? x.code, {
      principal: who,
      route: def?.id ?? targetOf(req),
      object: req.params && typeof req.params === "object" ? Object.values(req.params).map(String).join("/").slice(0, 300) : "",
      status: x.status,
    });
    if (x.status === 401)
      reply.header("WWW-Authenticate", 'Bearer error="invalid_token"');
    else if (x.status === 403 && x.scope)
      reply.header(
        "WWW-Authenticate",
        `Bearer error="insufficient_scope", scope="${x.scope}"`,
      );
    // A refused WebSocket upgrade: nothing else will end that socket (the
    // websocket plugin's own hooks never ran).
    if (String(req.headers.upgrade || "").toLowerCase() === "websocket")
      reply.raw.once("finish", () => req.raw.socket?.destroy());
    const t = requestT(req, d.dataDir);
    reply.header("Content-Language", t.lang);
    return reply.code(x.status).send({ error: t.dynamic(x.key), code: x.code });
  }

  const bearer = (req: any) => {
    const h = req.headers.authorization;
    return typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  };

  /**
   * An API request: by its definition, by the route it matched, or by the
   * path as sent (any spelling of /api — encoded, doubled slashes, case).
   */
  const isApi = (req: any, def?: AnyRoute) => {
    if (def) return true;
    const matched = String(req.routeOptions?.url ?? "");
    let path = String(req.url).split("?")[0]!;
    try {
      path = decodeURIComponent(path);
    } catch {}
    return /^\/api(\/|$)/i.test(matched) || /^\/+api(\/|$)/i.test(path);
  };

  /**
   * Steps 1–2: is this request from the local page? Host must be this
   * face's own; an API call carrying a foreign Origin or a cross-site
   * `Sec-Fetch-Site` is refused. No `Origin` and no `Sec-Fetch-Site` (a
   * local script, the command line, the AI's tools): nothing to refuse here.
   */
  function crossSite(req: any, face: Face, def?: AnyRoute): Denial | null {
    if (!d.faces.hostAllowed(face, req.headers.host))
      return deny(403, "host_not_allowed", "server-access.guard.hostNotAllowed");
    if (!isApi(req, def)) return null;
    const origin = req.headers.origin;
    if (origin !== undefined && !d.faces.originAllowed(face, String(origin), req.headers.host))
      return deny(403, "cross_site", "server-access.guard.crossSiteLocal");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none")
      return deny(403, "cross_site", "server-access.guard.crossSite");
    return null;
  }

  /** The hook: every request, before anything else runs. */
  function install(app: FastifyInstance) {
    app.addHook("onRequest", async (req: any, reply) => {
      const face = faceOf(req);
      const def = routeDef(req);
      const x = crossSite(req, face, def);
      if (x) return refuse(reply, req, x, null, def);
      if (!def) {
        // Review L-3: outside the table only what matches nothing (its
        // 404), the terminal page's assets and the web page's static files
        // pass.
        const pattern = String(req.routeOptions?.url ?? "");
        if (req.is404 || (!isApi(req) && OPEN_ROUTES.has(pattern) && ["GET", "HEAD"].includes(req.method)))
          return;
        return refuse(reply, req, deny(403, "route_not_defined", "server-access.guard.routeNotDefined"), null);
      }
      if (def.scope === null) return; // health; the session exchange checks its own code
      if (def.auth === "socket-first-frame") return; // the live socket: first frame
      const token = bearer(req);
      const why: { why?: string } = {};
      const p = token ? await identify(token, face, why) : null;
      if (!p)
        return refuse(reply, req, why.why ? { ...NO_CREDENTIAL, auditWhy: why.why } : NO_CREDENTIAL, null, def);
      bindPrincipal(req, p);
      const no = authorize(p, def, req.params, req.headers);
      if (no) return refuse(reply, req, no, p, def);
      req.daisyPrincipal = p;
      // Review M-1: the PIN's epoch as the grant passed — the handler
      // persists only if it is unchanged (access/let-in-commit.ts).
      const pin = d.pin();
      if (pinFor(def, p.channel) && pin) sealLetIn(req, pin);
    });
  }

  /** The live socket's first frame (same rules as a Bearer request). */
  async function socketPrincipal(
    req: any,
    def: AnyRoute,
    token: string,
  ): Promise<Principal | null> {
    const face = faceOf(req);
    const why: { why?: string } = {};
    const p = await identify(token, face, why);
    const no = p ? authorize(p, def, {}, {}) : NO_CREDENTIAL;
    if (no) {
      audit(p?.label ?? "anonymous", face, p?.channel ?? "none", targetOf(req, def), (!p && why.why) || no.code, {
        principal: p,
        route: def.id,
        status: no.status,
      });
      return null;
    }
    return p;
  }

  return {
    install,
    identify,
    identifyOwner,
    authorize,
    socketPrincipal,
    audit,
    crossSite,
  };
}
export type AccessGuard = ReturnType<typeof accessGuard>;
