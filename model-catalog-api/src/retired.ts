/**
 * Retired configurations.
 *
 * A configuration (a model or a flow) is retired by setting `valid_until` to a date; it is
 * retired from the day after. Lists leave retired configurations out unless asked;
 * get-by-id never does, so an old run or a saved thread still finds what it used.
 */

/** YYYY-MM-DD for today, in UTC: the day `flows.ts` counts from when it retires a flow. */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/**
 * The Hasura condition for "not retired", for a list of configurations.
 *
 * A configuration (a model or a flow) is retired by setting `valid_until` to a date; it is
 * retired from the day after. This is the rule `ui-react/src/lib/retired-configurations.ts`
 * uses, with one difference: a value that does not start with YYYY-MM-DD is never retired
 * here. A blank or unreadable value never hides an entry.
 */
export const NOT_RETIRED_WHERE =
  '_or: [{ valid_until: { _is_null: true } }, { valid_until: { _gte: $today } }, ' +
  '{ valid_until: { _nsimilar: "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]%" } }]'
