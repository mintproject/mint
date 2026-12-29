/**
 * Times from the servers, shown in the user's own time zone.
 *
 * Many server times carry no zone: Hasura `timestamp` columns (`2026-12-04T13:12:21.334`) and
 * Tapis Workflows (`2026-12-04 04:11:15`). They are UTC. `new Date()` reads a zone-less
 * date-time as local time, so it would show them hours off; read them as UTC instead.
 */

const ZONELESS = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/** Milliseconds since the epoch, or NaN when the value is missing or unreadable. */
export function serverTimeMs(value: string | Date | null | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (!value) return NaN;
  const text = value.trim();
  return Date.parse(ZONELESS.test(text) ? `${text.replace(' ', 'T')}Z` : text);
}

/** A date and time in the user's time zone, its zone named, or `fallback` when unreadable. */
export function formatDateTime(
  value: string | Date | null | undefined,
  fallback: string = '—',
): string {
  const ms = serverTimeMs(value);
  if (Number.isNaN(ms)) return value ? String(value) : fallback;
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}
