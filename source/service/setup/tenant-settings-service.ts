import { AccountModel, INotificationSettings } from "../../model/account/account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { invalid, notFound } from "../../utility/helper/input-guard";
import { DEFAULT_TIMEZONE, isValidTimezone, calendarDayIn } from "../../utility/helper/tenant-books";

// Settings → Financial (fiscal year) and Settings → Notifications (daily
// alerts). Stored on the tenant Account so the session DTO can carry the
// fiscal year to the portal without another request.

const tenantOwnerId = (scope: TenantScope): string | null => scope.merchantId || scope.adminId || null;

export const NOTIFICATION_DEFAULTS: Required<INotificationSettings> = {
  emailAlerts: false,
  alertEmail: null,
  emailLanguage: "en",
  lowStockAlert: true,
  paymentDueAlert: true,
  leaveApproval: true,
  payrollReminder: true,
  assetWarranty: true,
  budgetOverrun: true,
};
const EMAIL_LANGUAGES = ["en", "ur", "ar"] as const;
const TOGGLES = ["emailAlerts", "lowStockAlert", "paymentDueAlert", "leaveApproval", "payrollReminder", "assetWarranty", "budgetOverrun"] as const;

export const resolveNotificationSettings = (raw: INotificationSettings | null | undefined): Required<INotificationSettings> => {
  const out = { ...NOTIFICATION_DEFAULTS };
  if (!raw) return out;
  for (const k of TOGGLES) if (typeof raw[k] === "boolean") out[k] = raw[k] as boolean;
  out.alertEmail = raw.alertEmail || null;
  if (raw.emailLanguage && EMAIL_LANGUAGES.includes(raw.emailLanguage)) out.emailLanguage = raw.emailLanguage;
  return out;
};

/** Start (inclusive) and end (inclusive) dates, YYYY-MM-DD, of the fiscal year containing `on`. */
export const fiscalYearFor = (startMonth: number, on: Date = new Date()): { from: string; to: string; label: string } => {
  const m = Math.min(12, Math.max(1, Number(startMonth) || 1));
  const y = on.getUTCMonth() + 1 >= m ? on.getUTCFullYear() : on.getUTCFullYear() - 1;
  const from = `${y}-${String(m).padStart(2, "0")}-01`;
  // Day before the next fiscal year starts (Date.UTC day 0 = last day of the previous month).
  const endDate = new Date(Date.UTC(y + 1, m - 1, 0));
  const to = endDate.toISOString().slice(0, 10);
  return { from, to, label: m === 1 ? String(y) : `${y}-${String(y + 1).slice(2)}` };
};

export interface tenantSettingsDto {
  fiscalYearStartMonth: number;
  currentFiscalYear: { from: string; to: string; label: string };
  currency: string | null;
  timezone: string;
  booksLockedUntil: string | null;
  notifications: Required<INotificationSettings>;
  ownerEmail: string | null;
}

const toDto = (a: any): tenantSettingsDto => {
  const month = a.fiscalYearStartMonth || 1;
  return {
    fiscalYearStartMonth: month,
    currentFiscalYear: fiscalYearFor(month),
    currency: a.currency || null,
    timezone: a.timezone && isValidTimezone(a.timezone) ? a.timezone : DEFAULT_TIMEZONE,
    booksLockedUntil: a.booksLockedUntil ? new Date(a.booksLockedUntil).toISOString().slice(0, 10) : null,
    notifications: resolveNotificationSettings(a.notificationSettings),
    ownerEmail: a.email || null,
  };
};

const getSettings = async (scope: TenantScope): Promise<tenantSettingsDto> => {
  // Platform books (no admin/merchant) belong to the Super Admin account.
  const ownerId = tenantOwnerId(scope);
  const account = ownerId
    ? await AccountModel.findById(ownerId).lean()
    : await AccountModel.findOne({ role: "super_admin" } as any).lean();
  if (!account) notFound("Account not found.");
  return toDto(account);
};

const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

const updateSettings = async (
  scope: TenantScope,
  data: {
    fiscalYearStartMonth?: number | string;
    timezone?: string;
    booksLockedUntil?: string | null;
    notifications?: INotificationSettings;
  }
): Promise<tenantSettingsDto> => {
  const ownerId = tenantOwnerId(scope);
  const account = ownerId
    ? await AccountModel.findById(ownerId).lean()
    : await AccountModel.findOne({ role: "super_admin" } as any).lean();
  if (!account) notFound("Account not found.");
  // Daily alerts are about stock, leave, payroll etc. — tenant-only.
  if (!ownerId && data.notifications) invalid("Notification settings are not available for the platform account.");
  const set: Record<string, unknown> = {};

  if (data.fiscalYearStartMonth !== undefined) {
    const month = typeof data.fiscalYearStartMonth === "boolean" ? NaN : Number(data.fiscalYearStartMonth);
    if (!Number.isInteger(month) || month < 1 || month > 12) invalid("Fiscal year start month must be between 1 and 12.");
    set.fiscalYearStartMonth = month;
  }

  if (data.timezone !== undefined) {
    const tz = String(data.timezone || "").trim();
    if (!tz || !isValidTimezone(tz)) invalid("Choose a valid time zone.");
    set.timezone = tz;
  }

  // Closing the books: entries dated on or before this day are refused.
  // Empty clears it (re-opens every period).
  if (data.booksLockedUntil !== undefined) {
    const raw = data.booksLockedUntil ? String(data.booksLockedUntil).trim() : "";
    if (!raw) {
      set.booksLockedUntil = null;
    } else {
      // Must read back the same: "2026-02-31" otherwise closes up to 3 March.
      const parsed = new Date(`${raw}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
        invalid("Books closing date must be a valid date.");
      }
      if (raw < "2000-01-01") invalid("Books closing date cannot be before 2000-01-01.");
      const tz = (set.timezone as string) || (account!.timezone && isValidTimezone(account!.timezone) ? account!.timezone : DEFAULT_TIMEZONE);
      if (raw >= calendarDayIn(new Date(), tz)) invalid("Books can only be closed up to a past date.");
      set.booksLockedUntil = new Date(`${raw}T00:00:00.000Z`);
    }
  }

  if (data.notifications !== undefined) {
    const given = data.notifications as Record<string, unknown> | null;
    if (!given || typeof given !== "object" || Array.isArray(given)) invalid("Invalid notification settings.");
    if (TOGGLES.some((k) => given![k] !== undefined && typeof given![k] !== "boolean")) invalid("Each alert setting must be on or off.");
    if (given!.emailLanguage !== undefined && !EMAIL_LANGUAGES.includes(given!.emailLanguage as any)) invalid("Choose a valid email language.");
    const next = resolveNotificationSettings({ ...resolveNotificationSettings(account!.notificationSettings), ...data.notifications });
    const email = String(next.alertEmail || "").trim().toLowerCase();
    if (email && (email.length > 100 || !EMAIL_RE.test(email))) invalid("Enter a valid alert email.");
    if (next.emailAlerts && !email) invalid("Alert email is required when email alerts are on.");
    next.alertEmail = email || null;
    set.notificationSettings = next;
  }

  if (Object.keys(set).length) await AccountModel.updateOne({ _id: account!._id }, { $set: set });
  return getSettings(scope);
};

export { getSettings, updateSettings };
