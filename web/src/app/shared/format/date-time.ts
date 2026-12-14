/**
 * The API sends RFC 3339 UTC with microseconds ("2026-11-19T10:00:00.123456Z"). JS Date keeps
 * milliseconds only, and the ECMAScript Date Time String Format allows exactly 3 fraction digits —
 * a longer fraction falls back to implementation-specific parsing (V8 accepts it; not guaranteed
 * elsewhere). Cutting to 3 digits keeps parsing inside the spec. Display only — never send a
 * re-formatted date back to the API.
 */
export function parseApiDate(value: string): Date | null {
  const date = new Date(value.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(date.getTime()) ? null : date;
}

const formatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function formatApiDate(value: string): string {
  const date = parseApiDate(value);
  return date === null ? value : formatter.format(date);
}
