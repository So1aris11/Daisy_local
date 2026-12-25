/**
 * ADR-164 §1: stand-ins for the system's check that the person at this
 * computer is the owner (packages/daisy/src/access/owner-presence.ts) —
 * tests never ask the real system. `createApp({ ownerPresence })`.
 */
import type { OwnerPresence, PresenceResult } from "../../packages/daisy/src/access/owner-presence.ts";

/** The owner is at the computer and says yes at once (tests about what a reset takes back). */
export const ownerPresent: OwnerPresence = { kind: () => "test", verify: async () => "verified" };

/** A check a test steers: what it answers next, what it was asked, and a way to hold the answer back. */
export function presenceDouble(first: PresenceResult = "denied") {
  const asked: { prompt: string; timeoutMs: number }[] = [];
  let next: PresenceResult = first;
  let hold: Promise<void> | null = null;
  let release: (() => void) | null = null;
  const p: OwnerPresence & {
    asked: typeof asked;
    answer(r: PresenceResult): void;
    /** The next ask waits until `release()` (or its signal aborts). */
    holdNext(): () => void;
    none: boolean;
  } = {
    asked,
    none: false,
    kind: () => (p.none ? "none" : "test"),
    answer: (r) => void (next = r),
    holdNext() {
      hold = new Promise<void>((r) => (release = r));
      return () => release?.();
    },
    async verify(o) {
      asked.push({ prompt: o.prompt, timeoutMs: o.timeoutMs });
      if (hold) {
        const h = hold;
        hold = null;
        const aborted = await Promise.race([
          h.then(() => false),
          new Promise<boolean>((r) => o.signal?.addEventListener("abort", () => r(true), { once: true })),
        ]);
        if (aborted) return "denied";
      }
      return next;
    },
  };
  return p;
}
