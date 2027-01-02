/**
 * Shared input guards for Operations / Finance documents.
 *
 * Services throw these instead of returning bespoke error codes: every
 * controller already reports a caught error as `error(MSG_UNEXPECTED_ERROR,
 * exception, err.message)`, and common.ts → classifyException() turns the
 * "VALIDATION:" / "NOTFOUND:" prefixes into a clean 400 / 404 with the text
 * after the prefix as the user-facing message. So one throw here is enough —
 * no per-controller error-code wiring.
 */
import mongoose, { Model } from "mongoose";
import { toCalendarDate, todayCalendarDate } from "./date-only";

export const VALIDATION_PREFIX = "VALIDATION:";
export const NOTFOUND_PREFIX = "NOTFOUND:";

/** Throw a 400 with a user-facing message. */
export const invalid = (message: string): never => {
  throw new Error(`${VALIDATION_PREFIX}${message}`);
};

/** Throw a 404 with a user-facing message. */
export const notFound = (message: string): never => {
  throw new Error(`${NOTFOUND_PREFIX}${message}`);
};

export interface TenantLike {
  adminId?: unknown;
  merchantId?: unknown;
}

const tenantFilter = (scope: TenantLike) => ({
  adminId: scope.adminId ?? null,
  merchantId: scope.merchantId ?? null,
});

/**
 * Every id a document references (supplier, customer, warehouse, variant,
 * account …) must belong to the SAME tenant as the document. Without this a
 * merchant could post onto the admin's accounts or stock (QA C1).
 */
export const assertInTenant = async (
  model: Model<any>,
  id: unknown,
  scope: TenantLike,
  label: string
): Promise<void> => {
  if (id === undefined || id === null || id === "") return;
  const raw = typeof id === "object" && id !== null && "_id" in (id as object) ? (id as { _id: unknown })._id : id;
  if (!mongoose.Types.ObjectId.isValid(String(raw))) notFound(`${label} not found.`);
  const exists = await model.exists({ _id: raw, ...tenantFilter(scope) });
  if (!exists) notFound(`${label} not found.`);
};

/** Same check for many ids of one kind (e.g. every line's variant). */
export const assertAllInTenant = async (
  model: Model<any>,
  ids: unknown[],
  scope: TenantLike,
  label: string
): Promise<void> => {
  const unique = [...new Set(ids.filter((x) => x !== undefined && x !== null && x !== "").map(String))];
  if (!unique.length) return;
  if (unique.some((x) => !mongoose.Types.ObjectId.isValid(x))) notFound(`${label} not found.`);
  const count = await model.countDocuments({ _id: { $in: unique }, ...tenantFilter(scope) });
  if (count !== unique.length) notFound(`${label} not found.`);
};

/** Largest single amount / quantity any one document may carry. */
export const MAX_AMOUNT = 999_999_999;

export const positive = (value: unknown, label: string): void => {
  if (value === undefined || value === null || value === "" || !Number.isFinite(Number(value)) || !(Number(value) > 0)) {
    invalid(`${label} must be greater than zero.`);
  }
  if (Number(value) > MAX_AMOUNT) invalid(`${label} cannot be more than ${MAX_AMOUNT.toLocaleString("en-US")}.`);
};

/** Money has at most 2 decimals — extra digits are refused, never silently rounded. */
const assertTwoDecimals = (value: unknown, label: string): void => {
  if (value === undefined || value === null || value === "") return;
  const n = Number(value);
  if (Number.isFinite(n) && Math.abs(Math.round(n * 100) - n * 100) > 1e-6) invalid(`${label} can have at most 2 decimal places.`);
};

/**
 * Stock is kept to 3 decimals (grams of a kg), so a finer quantity would be
 * rounded away: 0.0001 used to be accepted and then moved nothing.
 */
const tooFine = (value: unknown): boolean => Math.abs(Math.round(Number(value) * 1000) - Number(value) * 1000) > 1e-6;

/** `positive` for a stock quantity (3 decimals max). */
export const positiveQty = (value: unknown, label: string): void => {
  positive(value, label);
  if (tooFine(value)) invalid(`${label} can have at most 3 decimal places.`);
};

/** `positive` for a money amount (2 decimals max). */
export const positiveMoney = (value: unknown, label: string): void => {
  positive(value, label);
  assertTwoDecimals(value, label);
};

/** `nonNegative` for a money amount (2 decimals max). */
export const nonNegativeMoney = (value: unknown, label: string): void => {
  nonNegative(value, label);
  assertTwoDecimals(value, label);
};

/**
 * Free-text field: must be a string, not blank when required, and at most
 * `max` characters after trimming. Returns the trimmed text ("" when absent).
 */
export const cleanText = (value: unknown, label: string, opts: { max: number; required?: boolean }): string => {
  if (value === undefined || value === null || value === "") {
    if (opts.required) invalid(`${label} is required.`);
    return "";
  }
  if (typeof value !== "string") invalid(`Invalid value for ${label}.`);
  const text = (value as string).trim();
  if (opts.required && !text) invalid(`${label} is required.`);
  if (text.length > opts.max) invalid(`${label} must be at most ${opts.max} characters.`);
  return text;
};

export const nonNegative = (value: unknown, label: string): void => {
  if (value === undefined || value === null || value === "") return;
  if (isNaN(Number(value)) || Number(value) < 0) invalid(`${label} cannot be negative.`);
  if (!Number.isFinite(Number(value)) || Number(value) > MAX_AMOUNT) invalid(`${label} cannot exceed ${MAX_AMOUNT.toLocaleString("en-US")}.`);
};

export const percent = (value: unknown, label: string): void => {
  if (value === undefined || value === null || value === "") return;
  if (isNaN(Number(value)) || Number(value) < 0 || Number(value) > 100) invalid(`${label} must be between 0 and 100.`);
};

/** Invoice / quotation / note lines: qty > 0 and price > 0. */
export const validateLines = (
  lines: { qty?: unknown; quantity?: unknown; price?: unknown; taxPercent?: unknown }[] | undefined,
  opts: { allowZeroPrice?: boolean; moneyPrice?: boolean } = {}
): void => {
  if (!Array.isArray(lines) || !lines.length) invalid("Add at least one line.");
  (lines || []).forEach((l, i) => {
    const n = i + 1;
    const qty = l.qty ?? l.quantity;
    if (qty === undefined || qty === null || isNaN(Number(qty)) || !(Number(qty) > 0)) invalid(`Line ${n}: quantity must be greater than zero.`);
    if (tooFine(qty)) invalid(`Line ${n}: quantity can have at most 3 decimal places.`);
    if (l.price !== undefined) {
      const p = Number(l.price);
      if (isNaN(p) || p < 0 || (!opts.allowZeroPrice && p === 0)) invalid(`Line ${n}: price must be greater than zero.`);
      if (opts.moneyPrice) assertTwoDecimals(l.price, `Line ${n}: price`);
      if (p > MAX_AMOUNT) invalid(`Line ${n}: price cannot exceed ${MAX_AMOUNT.toLocaleString("en-US")}.`);
      if (Number(qty) * p > MAX_AMOUNT) invalid(`Line ${n}: line total cannot exceed ${MAX_AMOUNT.toLocaleString("en-US")}.`);
    }
    if (Number(qty) > MAX_AMOUNT) invalid(`Line ${n}: quantity cannot exceed ${MAX_AMOUNT.toLocaleString("en-US")}.`);
    percent(l.taxPercent, `Line ${n}: tax %`);
  });
};

export const notInFuture = (value: unknown, label: string): void => {
  if (!value) return;
  const d = toCalendarDate(value as string);
  if (isNaN(d.getTime())) invalid(`${label} is not a valid date.`);
  if (d > todayCalendarDate()) invalid(`${label} cannot be in the future.`);
  // Every caller is a business/transaction date — 1900 / 0001 are typos.
  if (d.getUTCFullYear() < 2000) invalid(`${label} cannot be before 2000-01-01.`);
};

export const notInPast = (value: unknown, label: string): void => {
  if (!value) return;
  const d = toCalendarDate(value as string);
  if (isNaN(d.getTime())) invalid(`${label} is not a valid date.`);
  if (d < todayCalendarDate()) invalid(`${label} cannot be in the past.`);
};

export const validEmail = (value: unknown, label = "Email"): void => {
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim())) invalid(`${label} is not valid.`);
};

/**
 * The account must be this tenant's own AND of one of the given types — e.g.
 * an income entry must credit a Revenue account, an expense must debit an
 * Expense account (QA H5).
 */
export const assertAccountType = async (
  accountId: unknown,
  scope: TenantLike,
  types: string[],
  label: string
): Promise<void> => {
  // Lazy require keeps this helper free of model import cycles.
  const { ChartOfAccountModel } = require("../../model/finance/chart-of-account-model");
  if (!accountId || !mongoose.Types.ObjectId.isValid(String(accountId))) notFound(`${label} not found.`);
  const acc = await ChartOfAccountModel.findOne({ _id: accountId, ...tenantFilter(scope) }).select("type").lean();
  if (!acc) notFound(`${label} not found.`);
  if (!types.includes(String(acc.type))) invalid(`${label} must be a ${types.join(" / ")} account.`);
};

/** Current balance of a chart account from its ledger lines (debit − credit). */
export const accountBalance = async (accountId: unknown, scope: TenantLike): Promise<number> => {
  const { LedgerLineModel } = require("../../model/finance/ledger-line-model");
  const rows = await LedgerLineModel.aggregate([
    {
      $match: {
        accountId: new mongoose.Types.ObjectId(String(accountId)),
        adminId: scope.adminId ? new mongoose.Types.ObjectId(String(scope.adminId)) : null,
        merchantId: scope.merchantId ? new mongoose.Types.ObjectId(String(scope.merchantId)) : null,
      },
    },
    { $group: { _id: null, dr: { $sum: "$debit" }, cr: { $sum: "$credit" } } },
  ]);
  return rows.length ? Number(rows[0].dr || 0) - Number(rows[0].cr || 0) : 0;
};

const isRealDay = (s: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  // "2026-02-31" parses as 3 March, so it has to read back the same.
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** One optional report date (e.g. "as of"): blank is allowed, junk is not. */
export const validateReportDate = (value: unknown, label: string): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  if (!isRealDay(s)) invalid(`${label} must be a valid date (YYYY-MM-DD).`);
  return s;
};

/**
 * Report date filters: each must be a real YYYY-MM-DD date and the range
 * can't run backwards (a bad value used to give an empty or odd report with
 * no explanation).
 */
export const validateDateRange = (fromDate?: unknown, toDate?: unknown): { fromDate?: string; toDate?: string } => {
  const check = (v: unknown, label: string): string | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const s = String(v).trim();
    if (!isRealDay(s)) invalid(`${label} must be a valid date (YYYY-MM-DD).`);
    return s;
  };
  const from = check(fromDate, "From date");
  const to = check(toDate, "To date");
  if (from && to && from > to) invalid("From date can't be after To date.");
  return { fromDate: from, toDate: to };
};

/** An optional calendar date that may not lie in the future; null when blank. */
export const optionalPastDate = (value: unknown, label: string): Date | null => {
  if (value === undefined || value === null || value === "") return null;
  const day = toCalendarDate(value as string | Date);
  if (Number.isNaN(day.getTime())) invalid(`${label} is not a valid date.`);
  // one day of slack so a company ahead of UTC can still enter its own today
  if (day.getTime() > todayCalendarDate().getTime() + 86400000) invalid(`${label} can't be in the future.`);
  return day;
};

const KNOWN_CURRENCIES: Set<string> = new Set((Intl as any).supportedValuesOf("currency"));

/** Uppercased ISO-4217 code, or a 400 if it is not a real currency. */
export const validCurrency = (value: unknown, label = "Currency"): string => {
  const code = String(value ?? "").trim().toUpperCase();
  if (!KNOWN_CURRENCIES.has(code)) invalid(`${label} must be a valid 3-letter currency code (e.g. SAR, PKR, USD).`);
  return code;
};

/** A business date must be a sane calendar year (guards 0001-01-01 / 1900 typos). */
export const notBeforeYear2000 = (value: unknown, label: string): void => {
  if (String(value).slice(0, 10) < "2000-01-01") invalid(`${label} cannot be before 2000-01-01.`);
};

/**
 * The name and address of a customer or supplier, held to what their forms
 * allow. On an edit only the fields that were sent are checked.
 */
export const checkPartyText = (data: object, partial: boolean): void => {
  const d = data as { name?: unknown; address?: unknown };
  if (!partial || d.name !== undefined) d.name = cleanText(d.name, "Name", { max: 100, required: true });
  if (d.address !== undefined) d.address = cleanText(d.address, "Address", { max: 250 });
};

/**
 * Text held to the length its form allows, for callers that skip the form.
 * Fields that were not sent are left alone.
 */
export const checkLengths = (data: object, limits: Record<string, [label: string, max: number]>): void => {
  for (const [field, [label, max]] of Object.entries(limits)) {
    const value = (data as Record<string, unknown>)[field];
    if (typeof value === "string" && value.trim().length > max) invalid(`${label} must be at most ${max} characters.`);
  }
};
