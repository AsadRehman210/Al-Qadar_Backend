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

export const positive = (value: unknown, label: string): void => {
  if (value === undefined || value === null || value === "" || isNaN(Number(value)) || !(Number(value) > 0)) {
    invalid(`${label} must be greater than zero.`);
  }
};

export const nonNegative = (value: unknown, label: string): void => {
  if (value === undefined || value === null || value === "") return;
  if (isNaN(Number(value)) || Number(value) < 0) invalid(`${label} cannot be negative.`);
};

export const percent = (value: unknown, label: string): void => {
  if (value === undefined || value === null || value === "") return;
  if (isNaN(Number(value)) || Number(value) < 0 || Number(value) > 100) invalid(`${label} must be between 0 and 100.`);
};

/** Invoice / quotation / note lines: qty > 0 and price > 0. */
export const validateLines = (
  lines: { qty?: unknown; quantity?: unknown; price?: unknown; taxPercent?: unknown }[] | undefined,
  opts: { allowZeroPrice?: boolean } = {}
): void => {
  if (!Array.isArray(lines) || !lines.length) invalid("Add at least one line.");
  (lines || []).forEach((l, i) => {
    const n = i + 1;
    const qty = l.qty ?? l.quantity;
    if (qty === undefined || qty === null || isNaN(Number(qty)) || !(Number(qty) > 0)) invalid(`Line ${n}: quantity must be greater than zero.`);
    if (l.price !== undefined) {
      const p = Number(l.price);
      if (isNaN(p) || p < 0 || (!opts.allowZeroPrice && p === 0)) invalid(`Line ${n}: price must be greater than zero.`);
    }
    percent(l.taxPercent, `Line ${n}: tax %`);
  });
};

export const notInFuture = (value: unknown, label: string): void => {
  if (!value) return;
  const d = toCalendarDate(value as string);
  if (isNaN(d.getTime())) invalid(`${label} is not a valid date.`);
  if (d > todayCalendarDate()) invalid(`${label} cannot be in the future.`);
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

/**
 * Report date filters: each must be a real YYYY-MM-DD date and the range
 * can't run backwards (a bad value used to give an empty or odd report with
 * no explanation).
 */
export const validateDateRange = (fromDate?: unknown, toDate?: unknown): { fromDate?: string; toDate?: string } => {
  const check = (v: unknown, label: string): string | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const s = String(v).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(s).getTime())) invalid(`${label} must be a valid date (YYYY-MM-DD).`);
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
