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
export const getTenantBooks = async (scope: Scope): Promise<{ timezone: string; lockedUntil: Date | null }> => {
  const ownerId = scope.merchantId || scope.adminId;
  // Platform books (no admin/merchant) belong to the Super Admin account.
  const owner = ownerId
    ? await AccountModel.findById(ownerId).select("timezone booksLockedUntil").lean()
    : await AccountModel.findOne({ role: "super_admin" }).select("timezone booksLockedUntil").lean();
  const tz = owner?.timezone && isValidTimezone(owner.timezone) ? owner.timezone : DEFAULT_TIMEZONE;
  return { timezone: tz, lockedUntil: owner?.booksLockedUntil ? new Date(owner.booksLockedUntil) : null };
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
