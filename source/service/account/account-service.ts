import { AccountModel } from "../../model/account/account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";

const DEFAULT_CURRENCY = "SAR";
export const DEFAULT_THEME_COLOR = "#3643AB";

// The one true currency for a tenant — whichever Merchant owns the record,
// or failing that its parent/direct Admin — so every currency-bearing form
// (Job, Designation, Expense, ...) can be locked to it instead of trusting
// whatever the client sends.
const getTenantCurrency = async (scope: TenantScope): Promise<string> => {
  const ownerId = scope.merchantId || scope.adminId;
  // No admin and no merchant = the Super Admin's own platform books, which run
  // in the Super Admin account's currency.
  const owner = ownerId
    ? await AccountModel.findById(ownerId).select("currency").lean()
    : await AccountModel.findOne({ role: "super_admin" } as any).select("currency").lean();
  return owner?.currency || DEFAULT_CURRENCY;
};

// Same resolution order as getTenantCurrency: a Merchant's own color (if
// set at creation) wins, otherwise it inherits its parent Admin's color.
// Falls back to the platform default when nobody up the chain has set one.
const getTenantThemeColor = async (scope: TenantScope): Promise<string> => {
  const ownerId = scope.merchantId || scope.adminId;
  if (!ownerId) return DEFAULT_THEME_COLOR;

  const owner = await AccountModel.findById(ownerId).select("themeColor adminId").lean();
  if (owner?.themeColor) return owner.themeColor;
  if (owner?.adminId) {
    const parentAdmin = await AccountModel.findById(owner.adminId).select("themeColor").lean();
    if (parentAdmin?.themeColor) return parentAdmin.themeColor;
  }
  return DEFAULT_THEME_COLOR;
};

// HR settings live on the tenant owner account (Merchant, else Admin).
const tenantOwnerId = (scope: TenantScope): string | null => scope.merchantId || scope.adminId || null;

export type LoanInterestMethod = "flat_total" | "flat_annual" | "reducing_balance";
export const LOAN_INTEREST_METHODS: LoanInterestMethod[] = ["flat_total", "flat_annual", "reducing_balance"];

export interface HrSettings {
  hrMakerChecker: boolean;
  loanInterestMethod: LoanInterestMethod;
}

const asLoanInterestMethod = (v: unknown): LoanInterestMethod =>
  LOAN_INTEREST_METHODS.includes(v as LoanInterestMethod) ? (v as LoanInterestMethod) : "flat_total";

const getHrSettings = async (scope: TenantScope): Promise<HrSettings> => {
  const ownerId = tenantOwnerId(scope);
  if (!ownerId) return { hrMakerChecker: false, loanInterestMethod: "flat_total" };
  const owner = await AccountModel.findById(ownerId).select("hrMakerChecker loanInterestMethod").lean();
  return {
    hrMakerChecker: Boolean(owner?.hrMakerChecker),
    loanInterestMethod: asLoanInterestMethod(owner?.loanInterestMethod),
  };
};

/** Returns "invalid_loan_interest_method" for an unknown method, else the saved settings. */
const setHrSettings = async (
  scope: TenantScope,
  data: { hrMakerChecker?: boolean; loanInterestMethod?: string }
): Promise<HrSettings | "invalid_loan_interest_method"> => {
  const ownerId = tenantOwnerId(scope);
  const set: Record<string, unknown> = {};
  if (data.hrMakerChecker !== undefined) set.hrMakerChecker = Boolean(data.hrMakerChecker);
  if (data.loanInterestMethod !== undefined) {
    if (!LOAN_INTEREST_METHODS.includes(data.loanInterestMethod as LoanInterestMethod)) return "invalid_loan_interest_method";
    set.loanInterestMethod = data.loanInterestMethod;
  }
  if (ownerId && Object.keys(set).length) {
    await AccountModel.updateOne({ _id: ownerId }, { $set: set });
  }
  return getHrSettings(scope);
};

/**
 * Maker-checker: true when the tenant has it on and `actorId` is the person
 * who created the record — that person may not approve / pay it.
 */
const blockedByMakerChecker = async (
  tenant: { adminId?: unknown; merchantId?: unknown },
  createdBy: unknown,
  actorId: string
): Promise<boolean> => {
  if (!createdBy || String(createdBy) !== String(actorId)) return false;
  const settings = await getHrSettings({
    adminId: tenant.adminId ? String(tenant.adminId) : null,
    merchantId: tenant.merchantId ? String(tenant.merchantId) : null,
  });
  return settings.hrMakerChecker;
};

export { getTenantCurrency, getTenantThemeColor, getHrSettings, setHrSettings, blockedByMakerChecker };
