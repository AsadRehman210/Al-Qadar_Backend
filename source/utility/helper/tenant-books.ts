import { AccountModel } from "../../model/account/account-model";

// The business calendar every journal is booked on. Most customers are in
// Saudi Arabia, so a company that never chose a time zone gets Riyadh time.
export const DEFAULT_TIMEZONE = "Asia/Riyadh";

export const isValidTimezone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

type Scope = { adminId?: unknown; merchantId?: unknown };

/** Time zone and closed-books date of the company that owns this scope. */
export const getTenantBooks = async (
  scope: Scope
): Promise<{ timezone: string; lockedUntil: Date | null; fiscalYearStartMonth: number }> => {
  const ownerId = scope.merchantId || scope.adminId;
  // Platform books (no admin/merchant) belong to the Super Admin account.
  const owner = ownerId
    ? await AccountModel.findById(ownerId).select("timezone booksLockedUntil fiscalYearStartMonth").lean()
    : await AccountModel.findOne({ role: "super_admin" } as any).select("timezone booksLockedUntil fiscalYearStartMonth").lean();
  const tz = owner?.timezone && isValidTimezone(owner.timezone) ? owner.timezone : DEFAULT_TIMEZONE;
  return {
    timezone: tz,
    lockedUntil: owner?.booksLockedUntil ? new Date(owner.booksLockedUntil) : null,
    fiscalYearStartMonth: Math.min(12, Math.max(1, Number(owner?.fiscalYearStartMonth) || 1)),
  };
};

/**
 * Back-dating floor for manually entered income/expense: with books closed,
 * the closing date already blocks (journal engine); with no lock, nothing may
 * be dated before the start of the current fiscal year.
 */
export const assertNotBeforeBooksStart = async (date: string, scope: Scope, label = "Date"): Promise<void> => {
  const books = await getTenantBooks(scope);
  if (books.lockedUntil) return;
  const today = calendarDayIn(new Date(), books.timezone);
  const [y, m] = today.split("-").map(Number);
  const fyYear = m >= books.fiscalYearStartMonth ? y : y - 1;
  const floor = `${fyYear}-${String(books.fiscalYearStartMonth).padStart(2, "0")}-01`;
  if (String(date).slice(0, 10) < floor) {
    throw new Error(
      `VALIDATION: ${label} cannot be before ${floor} (start of the current fiscal year).`
    );
  }
};

/** YYYY-MM-DD of `d` on the given time zone's calendar. */
export const calendarDayIn = (d: Date, timezone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/**
 * A journal date as a plain calendar day (midnight UTC). Dates that are
 * already a calendar day (a date the user picked) are kept; a moment in time
 * (`new Date()` when something is posted "now") becomes the company's own
 * local day — otherwise anything posted between midnight and 03:00 in
 * Riyadh landed on the previous day, or the previous month on the 1st.
 */
export const toBookingDate = (value: Date, timezone: string): Date => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return d;
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) {
    return d;
  }
  return new Date(`${calendarDayIn(d, timezone)}T00:00:00.000Z`);
};

/** Today on the company's calendar, YYYY-MM-DD. */
export const tenantToday = async (scope: Scope): Promise<string> => {
  const { timezone } = await getTenantBooks(scope);
  return calendarDayIn(new Date(), timezone);
};
