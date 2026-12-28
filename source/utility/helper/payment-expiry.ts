import { logAccountEvent } from "../../service/account/account-event-service";
import { AccountModel, IAccountModel } from "../../model/account/account-model";
import { AccountRole, AccountStatus } from "./constants/enum";

// The stored date is a UTC calendar-day boundary (e.g. "2027-08-26" ->
// midnight UTC) — access is allowed through the end of that day, not just
// until midnight, so this compares against 23:59:59.999 UTC of that date.
const endOfDayUTC = (d: Date): number => {
  const end = new Date(d);
  end.setUTCHours(23, 59, 59, 999);
  return end.getTime();
};

/**
 * True for a Merchant or Admin whose portal access has expired — either the
 * expiry date's day has fully passed, or it was never set at all (no expiry
 * date means no access, not unlimited access). Super Admin has no such
 * concept.
 */
export const isPaymentExpired = (
  account: Pick<IAccountModel, "role" | "portalExpiryDate">
): boolean => {
  if (account.role !== AccountRole.merchant && account.role !== AccountRole.admin) return false;
  if (!account.portalExpiryDate) return true;
  return Date.now() > endOfDayUTC(account.portalExpiryDate);
};

/**
 * Call with a live Mongoose document. If the account's portal access has
 * expired and it's still flagged active, persists the flip to inactive — so
 * an expired Merchant/Admin isn't just rejected in-memory on every request,
 * their record actually reflects it (visible to Super Admin without them
 * having to separately notice the expiry date).
 */
export const syncExpiredStatus = async (account: IAccountModel): Promise<boolean> => {
  if (isPaymentExpired(account) && account.status === AccountStatus.active) {
    account.status = AccountStatus.inactive;
    await account.save();
    await logAccountEvent(account._id, "expired", {
      system: true,
      at: account.portalExpiryDate ? new Date(endOfDayUTC(account.portalExpiryDate)) : new Date(),
    });
    return true;
  }
  return false;
};

/**
 * Create-time check for an Admin/Merchant portal expiry ("YYYY-MM-DD" or ISO).
 * Returns an error message, or null when it's a real date of today or later
 * (UTC calendar day, same as isPaymentExpired).
 */
export const portalExpiryError = (value: unknown): string | null => {
  if (value === undefined || value === null || value === "") return "Portal expiry date is required.";
  const d = new Date(value as string);
  if (Number.isNaN(d.getTime())) return "Portal expiry date is not a valid date.";
  if (endOfDayUTC(d) < Date.now()) return "Portal expiry date cannot be in the past.";
  return null;
};

/** Record-payment body check: positive amount, valid payment date, and a
 * valid expiry that is not in the past and not before the payment date. */
export const PAYMENT_METHODS = ["Bank Transfer", "Card", "Cash", "Online"];

export const paymentInputError = (body: { amount?: unknown; date?: unknown; expiryDate?: unknown; method?: unknown }): string | null => {
  // Number(true) is 1 — only a real number or numeric text is an amount.
  const amount = typeof body.amount === "number" || typeof body.amount === "string" ? Number(body.amount) : NaN;
  if (!Number.isFinite(amount) || amount <= 0) return "Amount must be a number greater than 0.";
  if (amount > 999_999_999) return "Amount cannot be more than 999,999,999.";
  const paid = new Date(body.date as string);
  if (Number.isNaN(paid.getTime())) return "Payment date is not a valid date.";
  // One day of slack: the user's calendar can be ahead of the server's (UTC).
  if (paid.getTime() > Date.now() + 24 * 60 * 60 * 1000) return "Payment date cannot be in the future.";
  if (paid.getUTCFullYear() < 2000) return "Payment date cannot be before 2000-01-01.";
  if (!PAYMENT_METHODS.includes(body.method as string)) return `Payment method is required (${PAYMENT_METHODS.join(", ")}).`;
  const expiryErr = portalExpiryError(body.expiryDate);
  if (expiryErr) return expiryErr;
  if (new Date(body.expiryDate as string).getTime() < paid.getTime()) return "Expiry date cannot be before the payment date.";
  return null;
};

/** Monthly -> 1, Yearly -> 12, anything else -> 1 (safe default). */
export const monthsForPlan = (plan?: string | null): number => {
  if (plan === "Yearly") return 12;
  return 1;
};

/**
 * Extends from whichever is later — today, or the current expiry if it's
 * still in the future — so renewing before expiry doesn't waste remaining
 * paid time.
 */
export const extendExpiry = (currentExpiry: Date | null | undefined, months: number): Date => {
  const base = currentExpiry && currentExpiry.getTime() > Date.now() ? currentExpiry : new Date();
  const next = new Date(base);
  next.setMonth(next.getMonth() + months);
  return next;
};

/**
 * A Merchant under an Admin is only usable while that Admin is: when the
 * parent Admin is deactivated or its own portal access has expired, the
 * Merchant (and its sub-users) are blocked too. The Merchant's own status is
 * left untouched, so it works again as soon as the Admin is active again.
 */
export const parentAdminInactive = async (
  account: Pick<IAccountModel, "role" | "adminId">
): Promise<boolean> => {
  if (account.role !== AccountRole.merchant || !account.adminId) return false;
  const parent = await AccountModel.findById(account.adminId);
  if (!parent) return true;
  await syncExpiredStatus(parent);
  return parent.status !== AccountStatus.active;
};
