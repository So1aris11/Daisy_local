/**
 * P1-03 (D-09, 5.12, ADR-110): the local web page's credentials.
 *
 * - One-time code: 128 random bits, valid 10 minutes, used once. `daisy
 *   open` gets one with the command-line credential (POST
 *   /api/web/open-code) and prints a link that carries it after `#`
 *   (never in a request line, so never in a log). Kept in memory only, as
 *   SHA-256: a restart drops every unused code.
 * - Session: 256 random bits, sent as `Authorization: Bearer` — not a
 *   cookie, so no other page can make the browser send it (cross-site
 *   requests are refused anyway, guard.ts) and, unlike a cookie, it is
 *   not shared between ports of 127.0.0.1 (another Daisy on this host).
 *   Local only, 30 days. Only the SHA-256 is kept (keys/web-sessions.json,
 *   0600).
 * - A session made without a code (this machine, passcode off) is marked
 *   so; once the passcode applies (a shared machine, the owner turned it
 *   on) it no longer counts (guard.ts).
 * - ADR-163 security review H-1: a session is `confirmed` once it is known
 *   to be the owner in person — the PIN was entered in it (`confirm`), it
 *   was traded for a code a confirmed page asked for, or it replaced a
 *   confirmed one (`keep`). Until then the guard treats it as the command
 *   line: `daisy open`'s code is asked for with the command line's
 *   credential, and a code-less one is asked for with an Origin header —
 *   the owner's AI can do either. A session saved before this field
 *   existed is not confirmed.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureKeysDir, exists, writeSecret } from "./keys.ts";
import type { Face } from "./ports.ts";
import { registerSecret } from "../observe/redact.ts";

export const WEB_PREFIX = "dweb_";
export const CODE_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS: Record<Face, number> = {
  local: 30 * 86400_000,
};
const MAX_CODES = 100;
const MAX_SESSIONS = 200;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface WebSession {
  hash: string;
  face: Face;
  created: number;
  expires: number;
  /** Made with a one-time code (false: no passcode then, this machine). */
  viaCode: boolean;
  /** ADR-163 review H-1: known to be the owner in person (see the header). */
  confirmed?: true;
}

export class WebSessions {
  private codes = new Map<string, { face: Face; expires: number; confirmed: boolean }>();
  private sessions = new Map<string, WebSession>();
  private file: string;
  constructor(
    dataDir: string,
    private now: () => number = Date.now,
  ) {
    ensureKeysDir(dataDir);
    this.file = join(dataDir, "keys", "web-sessions.json");
    try {
      if (exists(this.file))
        for (const s of JSON.parse(readFileSync(this.file, "utf8")) as WebSession[])
          if (
            typeof s?.hash === "string" &&
            s.face === "local" &&
            s.expires > this.now()
          )
            this.sessions.set(s.hash, {
              hash: s.hash,
              face: s.face,
              created: s.created,
              expires: s.expires,
              viaCode: s.viaCode === true,
              ...(s.confirmed === true ? { confirmed: true as const } : {}),
            });
    } catch {
      // Unreadable: every page logs in again (never more open).
      this.sessions.clear();
    }
  }
  private save() {
    writeSecret(this.file, JSON.stringify([...this.sessions.values()]));
  }
  private sweep() {
    const t = this.now();
    for (const [k, c] of this.codes) if (c.expires <= t) this.codes.delete(k);
    let changed = false;
    for (const [k, s] of this.sessions)
      if (s.expires <= t) {
        this.sessions.delete(k);
        changed = true;
      }
    return changed;
  }
  /**
   * A one-time code for the local face. `confirmed`: whoever asked is known
   * to be the owner in person — the session it is traded for is confirmed too.
   */
  issueCode(face: Face, o: { confirmed?: boolean } = {}): { code: string; expiresAt: number } {
    this.sweep();
    while (this.codes.size >= MAX_CODES)
      this.codes.delete(this.codes.keys().next().value!);
    const code = randomBytes(16).toString("base64url");
    registerSecret(code); // S-1
    const expiresAt = this.now() + CODE_TTL_MS;
    this.codes.set(sha(code), { face, expires: expiresAt, confirmed: o.confirmed === true });
    return { code, expiresAt };
  }
  /** Use a code up (once); null: no such code. */
  takeCode(code: string, face: Face): { confirmed: boolean } | null {
    this.sweep();
    const k = sha(code),
      c = this.codes.get(k);
    if (!c || c.face !== face) return null;
    this.codes.delete(k);
    return { confirmed: c.confirmed };
  }
  /** A new session for the local face. */
  open(
    face: Face,
    viaCode: boolean,
    o: { confirmed?: boolean } = {},
  ): { token: string; expiresAt: number } {
    this.sweep();
    // Full: the oldest code-less session goes first (review L-7: a flood
    // of code-less asks must not push out the sessions made with a code).
    while (this.sessions.size >= MAX_SESSIONS) {
      const codeless = [...this.sessions.values()].find((x) => !x.viaCode);
      this.sessions.delete(codeless?.hash ?? this.sessions.keys().next().value!);
    }
    const token = WEB_PREFIX + randomBytes(32).toString("base64url");
    registerSecret(token);
    const s: WebSession = {
      hash: sha(token),
      face,
      created: this.now(),
      expires: this.now() + SESSION_TTL_MS[face],
      viaCode,
      ...(o.confirmed ? { confirmed: true as const } : {}),
    };
    this.sessions.set(s.hash, s);
    this.save();
    return { token, expiresAt: s.expires };
  }
  /** The live session `token` names, if any. */
  find(token: string): WebSession | undefined {
    const s = this.sessions.get(sha(token));
    if (!s) return undefined;
    if (s.expires <= this.now()) {
      this.sessions.delete(s.hash);
      this.save();
      return undefined;
    }
    return s;
  }
  /** ADR-163 review H-1: is this session known to be the owner in person? */
  isConfirmed(s: WebSession): boolean {
    return s.confirmed === true;
  }
  /** The PIN was entered in session `hash`: confirmed from now on. Returns whether it changed. */
  confirm(hash: string): boolean {
    const s = this.sessions.get(hash);
    if (!s || this.isConfirmed(s)) return false;
    s.confirmed = true;
    this.save();
    return true;
  }
  close(hash: string): void {
    if (this.sessions.delete(hash)) this.save();
  }
  /** Drop every session of `face`; with `codeless`, only those made without a code. */
  drop(face: Face, codeless = false): void {
    for (const [k, c] of this.codes) if (c.face === face && !codeless) this.codes.delete(k);
    let changed = false;
    for (const [k, s] of this.sessions)
      if (s.face === face && (!codeless || !s.viaCode)) {
        this.sessions.delete(k);
        changed = true;
      }
    if (changed) this.save();
  }
}
