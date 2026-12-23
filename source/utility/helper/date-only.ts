// Mongo's Date type always carries a time component internally, but a
// payment date, a delivery/expiry date, or any other calendar-date field in
// this app is only ever meant as a plain date — normalized to midnight UTC
// here so nothing ever stores whatever wall-clock time the request happened
// to be made at. Shared by every module (Sale, Purchase, Supplier, stock
// batches, ...) that accepts a date string from the client.
// A date that does not exist (30 Feb, month 13, nonsense text) is a client
// mistake, reported as a 400 — never silently rolled into the next month.
const badDate = (): never => {
  throw new Error("VALIDATION:Invalid date.");
};
const assertRealPlainDate = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) badDate();
};

export const toDateOnly = (value: string | Date): Date => {
  if (typeof value === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (m) assertRealPlainDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) badDate();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

// The API-response side of the same idea: Mongoose Dates always serialize
// to full ISO timestamps ("...T00:00:00.000Z") over JSON even when the
// stored value is midnight UTC — which reads as "date and time" to anyone
// looking at the raw response. Mappers call this on every calendar-date
// field (never on createdAt/updatedAt, which are real timestamps) so the
// API itself only ever returns a plain "YYYY-MM-DD" string.
export const formatDateOnly = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
};

// Calendar-day normalizer for day-keyed records (Attendance, ...): a plain
// "YYYY-MM-DD" string is taken literally; anything carrying a time (a Date,
// or an ISO timestamp) is first read as a calendar day in the SERVER's local
// timezone — the same reading moment(x).startOf("day") used to give — and
// then stored at midnight UTC. Unlike storing local midnight, a UTC-midnight
// value lands inside the same UTC month window payroll and analytics query
// with (`YYYY-MM-01T00:00:00Z` ..), so the 1st of a month is no longer
// counted in the previous month on a UTC+N server.
const PLAIN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const toCalendarDate = (value: string | Date): Date => {
  if (typeof value === "string") {
    const m = PLAIN_DATE.exec(value.trim());
    if (m) {
      assertRealPlainDate(Number(m[1]), Number(m[2]), Number(m[3]));
      return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    }
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) badDate();
  // Already a UTC-midnight calendar value (what this helper stores) — keep it.
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) {
    return d;
  }
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
};

/** Today's calendar date (server-local day) as a UTC-midnight Date. */
export const todayCalendarDate = (): Date => toCalendarDate(new Date());

/** Inclusive bounds of one calendar day stored via toCalendarDate(). */
export const calendarDayBounds = (value?: string | Date): { $gte: Date; $lte: Date } => {
  const start = value ? toCalendarDate(value) : todayCalendarDate();
  return { $gte: start, $lte: new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1) };
};
