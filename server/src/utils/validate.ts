// Shared request-input checks. Values that fail these should get a 400, not
// reach Postgres and come back as a 500.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

/** A real calendar date in YYYY-MM-DD form ("2026-02-31" is rejected). */
export const isDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

/** A real month in YYYY-MM form. */
export const isMonth = (value: unknown): value is string =>
  typeof value === 'string' && MONTH_RE.test(value) && isDate(`${value}-01`);

/** Optional date field: undefined/null/'' are allowed, anything else must be a real date. */
export const isOptionalDate = (value: unknown) =>
  value === undefined || value === null || value === '' || isDate(value);

/** Integer within [min, max], or null. */
export const intInRange = (value: unknown, min: number, max: number): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** Thaw lead time in days, 0–7. */
export const thawLeadDays = (value: unknown) => intInRange(value, 0, 7);

/** Shift a YYYY-MM-DD date by whole days, in UTC so DST never moves it. */
export const shiftDate = (date: string, days: number) => {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
};

/** Whole days from a to b (both YYYY-MM-DD). */
export const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
