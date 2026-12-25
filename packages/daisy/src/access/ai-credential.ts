/**
 * P1-03 (5.11 「AI 工作凭据」): an AI's working credential — one per turn,
 * good for that turn and that session only, never longer than an hour.
 *
 * Local-only edition: the credential is an opaque random token (256 bits,
 * base64url) kept only in this process's memory, keyed by its SHA-256.
 * Nothing is signed, no identity key is generated or read: a restart ends
 * every credential (and every turn). The guard then checks the turn is
 * still running in this session; the credential is only taken on the local
 * face (127.0.0.1). A turn longer than 50 minutes gets a fresh one in the
 * same file before the old one runs out; the previous token is dropped as
 * soon as the new one is written.
 *
 * Delivery: run/ai/<session id> (0600) in the data directory, rewritten at
 * each turn start; the harness gets the path in DAISY_AI_CREDENTIAL_FILE
 * (an online process outlives its first turn, so an environment variable
 * holding the token itself would go stale).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { writeSecret } from "./keys.ts";
import { registerSecret } from "../observe/redact.ts";

export const AI_TTL_S = 3600;
export const AI_RENEW_S = 600;
export const AI_SCOPES = ["daisy:tools", "daisy:session:read"] as const;

export interface AiClaims {
  sessionId: string;
  jobId: string;
  jti: string;
  exp: number;
}

/** Local-only stand-in for the old identity URN (event outlet's source/recipient). */
export const LOCAL_URN = "urn:daisy:local";

interface Entry extends AiClaims {
  hash: string;
}

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

export class AiCredentials {
  private constructor(private dataDir: string) {}
  /** Events' source/recipient on this machine (no identity key any more). */
  get urn() {
    return LOCAL_URN;
  }
  static async open(dataDir: string): Promise<AiCredentials> {
    // Credentials a previous run left behind go (their turns ended with
    // that process; nothing would ever delete them).
    rmSync(join(dataDir, "run", "ai"), { recursive: true, force: true });
    return new AiCredentials(dataDir);
  }
  /** hash → live credential. Memory only: never written anywhere. */
  private tokens = new Map<string, Entry>();
  /** A credential for turn `jobId` of session `sessionId`. */
  async issue(
    sessionId: string,
    jobId: string,
    ttlS = AI_TTL_S,
  ): Promise<{ token: string; exp: number; jti: string }> {
    const token = randomBytes(32).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const ttl = Math.max(1, Math.min(Math.floor(ttlS), AI_TTL_S));
    const exp = now + ttl;
    const jti = randomUUID();
    this.tokens.set(hashOf(token), {
      hash: hashOf(token),
      sessionId,
      jobId,
      jti,
      exp,
    });
    registerSecret(token); // S-1: never reaches a log line
    return { token, exp, jti };
  }
  /** The claims of a valid credential; null when anything is off. */
  async verify(token: string): Promise<AiClaims | null> {
    if (!token || token.length > 8192) return null;
    const entry = this.tokens.get(hashOf(token));
    if (!entry) return null;
    if (entry.exp <= Math.floor(Date.now() / 1000)) {
      this.tokens.delete(entry.hash);
      return null;
    }
    return {
      sessionId: entry.sessionId,
      jobId: entry.jobId,
      jti: entry.jti,
      exp: entry.exp,
    };
  }
  // ── delivery to the harness ───────────────────────────────────────────
  private dir() {
    const d = join(this.dataDir, "run", "ai");
    mkdirSync(d, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(join(this.dataDir, "run"), 0o700);
      chmodSync(d, 0o700);
    }
    return d;
  }
  private live = new Map<string, { jobId: string; path: string; exp: number; hash: string }>();
  /** Write a fresh working credential for this turn to run/ai/<session>. */
  async startTurn(sessionId: string, jobId: string): Promise<string> {
    const dir = this.dir();
    const name = sessionId.replace(/[^\w.-]/g, "_");
    const path = join(dir, name);
    const previous = this.live.get(sessionId);
    if (previous && previous.path !== path) rmSync(previous.path, { force: true });
    if (previous) this.tokens.delete(previous.hash);
    const entry = { jobId, path, exp: 0, hash: "" };
    this.live.set(sessionId, entry);
    try {
      const signed = await this.issue(sessionId, jobId);
      if (this.live.get(sessionId) === entry) {
        writeSecret(path, signed.token + "\n");
        entry.exp = signed.exp;
        entry.hash = hashOf(signed.token);
      } else {
        this.tokens.delete(hashOf(signed.token));
      }
      return path;
    } catch (e) {
      if (this.live.get(sessionId) === entry) this.live.delete(sessionId);
      throw e;
    }
  }
  async sweep(running: (sessionId: string, jobId: string) => boolean) {
    const now = Math.floor(Date.now() / 1000);
    for (const [hash, t] of this.tokens)
      if (t.exp <= now) this.tokens.delete(hash);
    for (const [sid, t] of this.live) {
      if (!running(sid, t.jobId)) {
        this.live.delete(sid);
        rmSync(t.path, { force: true });
        if (t.hash) this.tokens.delete(t.hash);
        // Any other credential issued for that ended turn goes too.
        for (const [hash, e] of this.tokens)
          if (e.sessionId === sid && e.jobId === t.jobId) this.tokens.delete(hash);
      } else if (t.exp && t.exp - now < AI_RENEW_S) {
        const old = t.hash;
        const next = await this.issue(sid, t.jobId);
        if (this.live.get(sid) === t && running(sid, t.jobId)) {
          writeSecret(t.path, next.token + "\n");
          t.exp = next.exp;
          t.hash = hashOf(next.token);
          if (old) this.tokens.delete(old);
        } else {
          this.tokens.delete(hashOf(next.token));
        }
      }
    }
  }
  /** Tests: the file's current token. */
  read(sessionId: string): string | null {
    try {
      const entry = this.live.get(sessionId);
      return entry ? readFileSync(entry.path, "utf8").trim() : null;
    } catch {
      return null;
    }
  }
}
