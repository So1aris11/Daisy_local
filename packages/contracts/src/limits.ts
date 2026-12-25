/**
 * docs/contracts/limits.md: every time limit and bound, written once.
 * The server, the command line and the web page read them from here;
 * nothing else spells these numbers out. Local-only edition: only the
 * limits used on this machine remain.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** limits.md §1 (cards and authorization). */
export const CARD_LIMITS = {
  /**
   * A harness's tool permission or question card nobody answers expires
   * this long after it was raised: its turn ends as an interruption (not
   * replayed), the card shows 已过期 and an answer is refused (R-4, Q-1).
   * The owner may change it (DAISY_CARD_TTL_HOURS).
   */
  toolCardTtlMs: 24 * HOUR,
} as const;

/** limits.md §6 (PIN), ADR-099 recommendation 5, D-32. */
export const PIN_LIMITS = {
  /** D-32: at least 6 characters; digits only is allowed. */
  minLength: 6,
  /** A bound so a request cannot make the server hash megabytes. */
  maxLength: 128,
  /** A PIN grant lives this long after it is issued (limits.md §6). */
  grantTtlMs: 5 * MINUTE,
  /** Consecutive wrong PINs that lock entry (each round). */
  attemptsPerRound: 5,
  /**
   * How long each lock lasts, by round: 15 min, then 1 h, then doubling
   * (2 h, 4 h, …) up to `lockMaxMs`. One right PIN clears the rounds.
   */
  lockFirstMs: 15 * MINUTE,
  lockSecondMs: HOUR,
  lockMaxMs: 24 * HOUR,
  /**
   * The scrypt cost of a new verifier (ADR-099: N = 2^17, r = 8, p = 1,
   * 16-byte salt; about 128 MiB and 0.2–0.5 s). Stored with each verifier,
   * so raising these upgrades old ones on their next right entry.
   */
  scrypt: { log2N: 17, r: 8, p: 1, saltBytes: 16, keyBytes: 32 },
  /**
   * ADR-164 §1: a reset nobody at this computer could be asked about (no
   * system check here) takes effect only after this long — every page
   * says so the whole time, and the owner can cancel. Long enough to span
   * a weekend away.
   */
  resetDelayMs: 72 * HOUR,
  /** ADR-164 §1: how long the system's own window waits for the person at this computer. */
  resetCheckTimeoutMs: 2 * MINUTE,
  /** ADR-164 §1: after a reset the person refused (or did not answer), the next ask waits this long. */
  resetCooldownMs: MINUTE,
  /**
   * ADR-164 §1: a system check that says yes faster than a person can type
   * a password did not ask anyone (a cached or password-less right): it
   * does not count — the wait applies instead.
   */
  resetMinHumanMs: 800,
} as const;

/** How long the lock of the `round`-th full round of wrong PINs lasts (round ≥ 1). */
export function pinLockMs(round: number): number {
  const L = PIN_LIMITS;
  if (round <= 1) return L.lockFirstMs;
  if (round === 2) return L.lockSecondMs;
  return Math.min(L.lockMaxMs, L.lockSecondMs * 2 ** Math.min(round - 2, 32));
}

/**
 * limits.md §7 (事件与读取), docs/contracts/events.md (P2-03): the event
 * outlet. Nobody subscribing changes nothing: events are written all the
 * same and go after `retentionMs` — except an open card's 「出现」 event,
 * kept until the card is resolved.
 */
export const EVENT_LIMITS = {
  /** limits.md §7 「事件保留」: 30 days (建议). */
  retentionMs: 30 * 24 * HOUR,
  /** limits.md §7 「事件每页最多」: 200; also the default page. */
  pageMax: 200,
  /** limits.md §7 「长轮询最长等待」: 30 s (建议). */
  waitMaxS: 30,
  /** limits.md §7 「事件标题长度」: 200 characters (建议). */
  titleMax: 200,
  /** Long polls waiting at once; the next one is answered at once, empty (建议). */
  waitersMax: 64,
  /** How often the outbox is swept for expired events. */
  sweepEveryMs: HOUR,
} as const;

export const LIMITS = {
  cards: CARD_LIMITS,
  pin: PIN_LIMITS,
  events: EVENT_LIMITS,
} as const;
