/**
 * P6-23a (ADR-159 §7): the numbers the route table's text quotes — a
 * limit in a route's description or a field's — filled into the packs'
 * `{name}`s when the text is shown (`routeText`, `describedText`), so a
 * limit changed in limits.ts changes the docs and the help with it.
 */
import { EVENT_LIMITS, PIN_LIMITS } from "../limits.ts";

export const API_TEXT_PARAMS: Readonly<Record<string, number>> = {
  eventsPageMax: EVENT_LIMITS.pageMax,
  eventsWaitMaxS: EVENT_LIMITS.waitMaxS,
  eventsRetentionDays: EVENT_LIMITS.retentionMs / 86_400_000,
  pinMinLength: PIN_LIMITS.minLength,
  pinMaxLength: PIN_LIMITS.maxLength,
  pinGrantMinutes: PIN_LIMITS.grantTtlMs / 60_000,
  pinAttemptsPerRound: PIN_LIMITS.attemptsPerRound,
};
