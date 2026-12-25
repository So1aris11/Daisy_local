/**
 * ADR-163: why a web page of another site cannot reach a Daisy. A browser
 * hides the reason of a failed cross-origin request (a TypeError for "no
 * answer", "certificate not trusted" and "this origin is not allowed"
 * alike); a second, opaque (`no-cors`) request tells the last apart: it
 * succeeds when Daisy answered at all. Never sends a credential.
 *
 * - `ok`: Daisy answered this page (its origin is allowed here).
 * - `origin-not-allowed`: Daisy answered, but not to this page — its origin
 *   does not match the local face.
 * - `unreachable`: no answer — Daisy is not running or the address is wrong.
 */
import type { FetchLike } from "./index";

export type DaisyReach = "ok" | "origin-not-allowed" | "unreachable";

export async function probeDaisy(
  baseUrl: string,
  o: { fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<DaisyReach> {
  const f: FetchLike = o.fetch ?? ((u, i) => fetch(u, i));
  const url = baseUrl.replace(/\/+$/, "") + "/api/health";
  const ask = async (mode: RequestMode) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), o.timeoutMs ?? 5000);
    try {
      const r = await f(url, { mode, cache: "no-store", credentials: "omit", signal: ac.signal });
      void r.body?.cancel?.().catch?.(() => {});
      return r;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    // Any answer this page may read: Daisy is there and lets it in.
    await ask("cors");
    return "ok";
  } catch {}
  try {
    await ask("no-cors");
    return "origin-not-allowed";
  } catch {
    return "unreachable";
  }
}
