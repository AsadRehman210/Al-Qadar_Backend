/**
 * IAS 16–aligned depreciation helpers (property, plant and equipment).
 *
 * Policy implemented here (mid-level ERP, agreed product rule):
 * - Straight-line / declining balance over useful life from acquisition date
 * - Daily pro-rata within each calendar month
 * - Auto run posts for a closed month (typically right after month-end)
 * - After revaluation/appreciation: prospective — new carrying amount less
 *   residual, over remaining useful life (IAS 16 revaluation / change in estimate)
 * - Never reduce carrying amount below residual (salvage) value
 *
 * Dates are UTC calendar dates (date-only), matching the rest of the finance stack.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const round2 = (n: number): number => Math.round((n || 0) * 100) / 100;

/** Normalize to UTC midnight date-only. */
export const toUtcDateOnly = (value: string | Date): Date => {
  const d = new Date(value);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

export const addUtcDays = (date: Date, days: number): Date => {
  const d = toUtcDateOnly(date);
  return new Date(d.getTime() + days * MS_PER_DAY);
};

export const addUtcYears = (date: Date, years: number): Date => {
  const d = toUtcDateOnly(date);
  return new Date(Date.UTC(d.getUTCFullYear() + years, d.getUTCMonth(), d.getUTCDate()));
};

/** Inclusive day count (15 Nov → 30 Nov = 16). */
export const inclusiveDays = (from: Date, to: Date): number => {
  const a = toUtcDateOnly(from).getTime();
  const b = toUtcDateOnly(to).getTime();
  if (b < a) return 0;
  return Math.floor((b - a) / MS_PER_DAY) + 1;
};

export const yearMonthKey = (date: Date): string => {
  const d = toUtcDateOnly(date);
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${d.getUTCFullYear()}-${m}`;
};

export const formatDateOnlySafe = (value: Date | string | null | undefined): string => {
  if (!value) return "";
  const d = toUtcDateOnly(value);
  return d.toISOString().slice(0, 10);
};

/** Previous calendar month relative to "now" (UTC). */
export const previousYearMonth = (now: Date = new Date()): string => {
  const d = toUtcDateOnly(now);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return yearMonthKey(prev);
};

export const monthBoundsFromKey = (yearMonth: string): { start: Date; end: Date } => {
  const [ys, ms] = yearMonth.split("-");
  const year = Number(ys);
  const monthIndex = Number(ms) - 1;
  if (!year || monthIndex < 0 || monthIndex > 11) {
    throw new Error(`Invalid yearMonth "${yearMonth}" (expected YYYY-MM)`);
  }
  const start = new Date(Date.UTC(year, monthIndex, 1));
  const end = new Date(Date.UTC(year, monthIndex + 1, 0));
  return { start, end };
};

export type DepMethod = "straight_line" | "declining";

export interface DepAssetSnapshot {
  purchaseDate?: Date | string | null;
  createdAt?: Date | string | null;
  usefulLifeYears?: number | null;
  salvageValue?: number | null;
  currentValue?: number | null;
  purchaseCost?: number | null;
  capitalizedAmount?: number | null;
  depreciationMethod?: string | null;
  lastDepreciationThrough?: Date | string | null;
  lastDepreciationMonth?: string | null;
  status?: string | null;
}

export interface PeriodDepResult {
  skip: boolean;
  reason?: string;
  periodStart?: Date;
  periodEnd?: Date;
  days?: number;
  amount?: number;
  dailyRate?: number;
  lifeStart?: Date;
  lifeEndInclusive?: Date;
  bookBefore?: number;
  bookAfter?: number;
}

/**
 * Acquisition / available-for-use date (IAS 16): purchase date, else createdAt.
 */
export const resolveLifeStart = (asset: DepAssetSnapshot): Date | null => {
  if (asset.purchaseDate) return toUtcDateOnly(asset.purchaseDate);
  if (asset.createdAt) return toUtcDateOnly(asset.createdAt);
  return null;
};

/**
 * Last day the asset is depreciable (inclusive).
 * Life of N years from lifeStart ends the day before the N-year anniversary.
 */
export const resolveLifeEndInclusive = (lifeStart: Date, usefulLifeYears: number): Date => {
  const years = Math.max(1, Math.floor(usefulLifeYears || 5));
  return addUtcDays(addUtcYears(lifeStart, years), -1);
};

/**
 * The life depreciation runs over. Opening / late-recorded NBV: if the calendar
 * life was already over when the asset was recorded, usefulLifeYears is read as
 * the remaining life from that day (change in accounting estimate). Anchored on
 * createdAt, which never moves — re-anchoring on the last depreciation date used
 * to restart a fresh N-year life every time, so depreciation never ended.
 */
export const resolveDepreciationLife = (asset: DepAssetSnapshot): { start: Date; endInclusive: Date } | null => {
  const acquired = resolveLifeStart(asset);
  if (!acquired) return null;
  const years = Math.max(1, Math.floor(asset.usefulLifeYears || 5));
  const endInclusive = resolveLifeEndInclusive(acquired, years);
  if (asset.createdAt && endInclusive < toUtcDateOnly(asset.createdAt)) {
    const start = toUtcDateOnly(asset.createdAt);
    return { start, endInclusive: resolveLifeEndInclusive(start, years) };
  }
  return { start: acquired, endInclusive };
};

/**
 * Compute depreciation for one closed calendar month (or a custom yearMonth).
 * Prospective carrying-amount basis after any revaluation (currentValue).
 */
export const computeMonthDepreciation = (
  asset: DepAssetSnapshot,
  yearMonth: string
): PeriodDepResult => {
  if (asset.status === "Disposed" || asset.status === "Voided") {
    return { skip: true, reason: "disposed" };
  }
  if (asset.lastDepreciationMonth === yearMonth) {
    return { skip: true, reason: "already_posted_month" };
  }

  const acquired = resolveLifeStart(asset);
  if (!acquired) {
    return { skip: true, reason: "missing_life_start" };
  }

  const years = Math.max(1, Math.floor(asset.usefulLifeYears || 5));
  const { start: monthStart, end: monthEnd } = monthBoundsFromKey(yearMonth);

  if (acquired > monthEnd) {
    return { skip: true, reason: "not_yet_acquired" };
  }

  const salvage = round2(asset.salvageValue || 0);
  const bookBefore = round2(
    asset.currentValue != null
      ? asset.currentValue
      : asset.capitalizedAmount || asset.purchaseCost || 0
  );
  const depreciable = round2(bookBefore - salvage);
  if (depreciable <= 0) {
    return { skip: true, reason: "fully_depreciated", bookBefore };
  }

  // Acquisition → end of useful life (see resolveDepreciationLife).
  const { start: lifeStart, endInclusive: lifeEndInclusive } = resolveDepreciationLife(asset)!;

  // Life is over but value above residual is still left (rounding, a month
  // that could not be posted): write the rest off in this month so the
  // asset ends at its residual value instead of staying above it forever.
  if (lifeEndInclusive < monthStart) {
    if (asset.lastDepreciationThrough && toUtcDateOnly(asset.lastDepreciationThrough) >= monthEnd) {
      return { skip: true, reason: "already_through_period" };
    }
    return {
      skip: false,
      periodStart: monthStart,
      periodEnd: monthEnd,
      days: inclusiveDays(monthStart, monthEnd),
      amount: depreciable,
      dailyRate: 0,
      lifeStart,
      lifeEndInclusive,
      bookBefore,
      bookAfter: salvage,
    };
  }

  let periodStart = monthStart;
  let periodEnd = monthEnd;

  if (lifeStart > periodStart) periodStart = lifeStart;
  if (acquired > periodStart) periodStart = acquired;
  if (lifeEndInclusive < periodEnd) periodEnd = lifeEndInclusive;

  if (asset.lastDepreciationThrough) {
    const through = toUtcDateOnly(asset.lastDepreciationThrough);
    const nextDay = addUtcDays(through, 1);
    if (nextDay > periodEnd) {
      return { skip: true, reason: "already_through_period" };
    }
    if (nextDay > periodStart) periodStart = nextDay;
  }

  if (periodStart > periodEnd) {
    return { skip: true, reason: "empty_period" };
  }

  const days = inclusiveDays(periodStart, periodEnd);
  if (days <= 0) {
    return { skip: true, reason: "empty_period" };
  }

  const method: DepMethod =
    asset.depreciationMethod === "declining" ? "declining" : "straight_line";

  let amount = 0;
  let dailyRate = 0;

  if (method === "declining") {
    // Double-declining annual rate, pro-rated by days / 365 (IAS 16 allowed
    // systematic basis), switching to straight-line once that is larger —
    // the usual rule, so the asset reaches its residual value at the end of
    // its life (pure declining never gets there).
    const annualRate = 2 / years;
    const remainingLifeDays = inclusiveDays(periodStart, lifeEndInclusive);
    const ddb = bookBefore * annualRate * (days / 365);
    const sl = remainingLifeDays > 0 ? depreciable * (days / remainingLifeDays) : depreciable;
    amount = round2(Math.max(ddb, sl));
    dailyRate = round2(amount / days);
  } else {
    // Straight-line prospective: remaining depreciable ÷ remaining life days (from period start).
    const remainingLifeDays = inclusiveDays(periodStart, lifeEndInclusive);
    if (remainingLifeDays <= 0) {
      return { skip: true, reason: "life_ended", bookBefore, periodStart, periodEnd, days };
    }
    dailyRate = round2(depreciable / remainingLifeDays);
    amount = round2(depreciable * (days / remainingLifeDays));
  }

  // Never go below residual; ignore dust.
  amount = Math.min(amount, depreciable);
  amount = round2(amount);
  if (amount < 0.01) {
    return { skip: true, reason: "immaterial", bookBefore, periodStart, periodEnd, days, dailyRate };
  }

  const bookAfter = round2(bookBefore - amount);
  return {
    skip: false,
    periodStart,
    periodEnd,
    days,
    amount,
    dailyRate,
    lifeStart,
    lifeEndInclusive,
    bookBefore,
    bookAfter: Math.max(salvage, bookAfter),
  };
};

/** Suggested amount for UI (current open month to date, or full prior month estimate). */
export const suggestPeriodDepreciation = (
  asset: DepAssetSnapshot,
  asOf: Date = new Date()
): number => {
  const ym = yearMonthKey(asOf);
  // Estimate as if posting through asOf within current month (not yet closed).
  const snap: DepAssetSnapshot = {
    ...asset,
    // Temporarily clear month lock so suggestion still calculates mid-month.
    lastDepreciationMonth:
      asset.lastDepreciationMonth === ym ? null : asset.lastDepreciationMonth,
  };
  const full = computeMonthDepreciation(snap, ym);
  if (full.skip || !full.amount || !full.periodStart || !full.periodEnd) return 0;

  const asOfDate = toUtcDateOnly(asOf);
  if (asOfDate >= full.periodEnd) return full.amount;

  const through = asOfDate < full.periodStart ? full.periodStart : asOfDate;
  const daysToDate = inclusiveDays(full.periodStart, through);
  if (!full.days || daysToDate <= 0) return 0;
  return round2(full.amount * (daysToDate / full.days));
};
