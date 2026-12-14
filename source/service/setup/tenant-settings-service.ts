import { AccountModel, INotificationSettings } from "../../model/account/account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { invalid, notFound } from "../../utility/helper/input-guard";

// Settings → Financial (fiscal year) and Settings → Notifications (daily
// alerts). Stored on the tenant Account so the session DTO can carry the
// fiscal year to the portal without another request.

const tenantOwnerId = (scope: TenantScope): string | null => scope.merchantId || scope.adminId || null;

export const NOTIFICATION_DEFAULTS: Required<INotificationSettings> = {
  emailAlerts: false,
  alertEmail: null,
  lowStockAlert: true,
  paymentDueAlert: true,
  leaveApproval: true,
  payrollReminder: true,
  assetWarranty: true,
  budgetOverrun: true,
};
const TOGGLES = ["emailAlerts", "lowStockAlert", "paymentDueAlert", "leaveApproval", "payrollReminder", "assetWarranty", "budgetOverrun"] as const;

export const resolveNotificationSettings = (raw: INotificationSettings | null | undefined): Required<INotificationSettings> => {
  const out = { ...NOTIFICATION_DEFAULTS };
  if (!raw) return out;
  for (const k of TOGGLES) if (typeof raw[k] === "boolean") out[k] = raw[k] as boolean;
  out.alertEmail = raw.alertEmail || null;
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
  notifications: Required<INotificationSettings>;
  ownerEmail: string | null;
}

const toDto = (a: any): tenantSettingsDto => {
  const month = a.fiscalYearStartMonth || 1;
  return {
    fiscalYearStartMonth: month,
    currentFiscalYear: fiscalYearFor(month),
    currency: a.currency || null,
    notifications: resolveNotificationSettings(a.notificationSettings),
    ownerEmail: a.email || null,
  };
};

const getSettings = async (scope: TenantScope): Promise<tenantSettingsDto> => {
  const account = await AccountModel.findById(tenantOwnerId(scope)).lean();
  if (!account) notFound("Account not found.");
  return toDto(account);
};

const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

const updateSettings = async (
  scope: TenantScope,
  data: { fiscalYearStartMonth?: number | string; notifications?: INotificationSettings }
): Promise<tenantSettingsDto> => {
  const account = await AccountModel.findById(tenantOwnerId(scope)).lean();
  if (!account) notFound("Account not found.");
  const set: Record<string, unknown> = {};

  if (data.fiscalYearStartMonth !== undefined) {
    const month = Number(data.fiscalYearStartMonth);
    if (!Number.isInteger(month) || month < 1 || month > 12) invalid("Fiscal year start month must be between 1 and 12.");
    set.fiscalYearStartMonth = month;
  }

  if (data.notifications) {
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
