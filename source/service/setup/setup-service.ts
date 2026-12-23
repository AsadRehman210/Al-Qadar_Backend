import { AccountModel } from "../../model/account/account-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { accountBalance, invalid, nonNegativeMoney, notInFuture, notBeforeYear2000, notFound } from "../../utility/helper/input-guard";
import { runInTransaction } from "../../utility/helper/transaction";
import * as vatConfigService from "../finance/vat-config-service";
import { ensureDefaultBankAccounts, setOpeningBalance } from "../finance/bank-account-service";

// First-login setup for an Admin / Merchant: opening balances of the two
// default money accounts (Cash on Hand, Bank - Main), the real bank's
// details, the company profile and VAT. Until it is completed the owner only
// sees the Setup page and the backend refuses business APIs (see
// middleware/auth.ts). Profile/VAT stay editable afterwards from Settings.

const tenantOwnerId = (scope: TenantScope): string | null => scope.merchantId || scope.adminId || null;
const round2 = (n: number): number => Math.round(n * 100) / 100;

// ── Company profile (shared with Settings → Company) ─────────────────────────

export interface CompanyProfileInput {
  companyName?: string | null;
  legalName?: string | null;
  phone?: string | null;
  website?: string | null;
  taxNumber?: string | null;
  crNumber?: string | null;
  country?: string | null;
  city?: string | null;
  address?: string | null;
}

export interface companyProfileDto extends Required<CompanyProfileInput> {
  email: string | null;
  currency: string | null;
  code: string | null;
}

const PROFILE_LIMITS: Record<keyof CompanyProfileInput, number> = {
  companyName: 100,
  legalName: 100,
  phone: 20,
  website: 200,
  taxNumber: 50,
  crNumber: 20,
  country: 100,
  city: 100,
  address: 255,
};

const loadOwner = async (scope: TenantScope) => {
  const account = await AccountModel.findById(tenantOwnerId(scope));
  if (!account) notFound("Account not found.");
  return account!;
};

const toProfileDto = (a: any): companyProfileDto => ({
  companyName: a.companyName || a.name || null,
  legalName: a.legalName || null,
  phone: a.phone || null,
  website: a.website || null,
  taxNumber: a.taxNumber || null,
  crNumber: a.crNumber || null,
  country: a.country || null,
  city: a.city || null,
  address: a.address || null,
  email: a.email || null,
  currency: a.currency || null,
  code: a.code || null,
});

const cleanProfile = (data: CompanyProfileInput): Record<string, string | null> => {
  const out: Record<string, string | null> = {};
  for (const key of Object.keys(PROFILE_LIMITS) as (keyof CompanyProfileInput)[]) {
    if (data[key] === undefined) continue;
    const value = data[key] === null ? "" : String(data[key]).trim();
    if (value.length > PROFILE_LIMITS[key]) invalid(`${key} is too long (max ${PROFILE_LIMITS[key]} characters).`);
    out[key] = value || null;
  }
  if ("companyName" in out && (!out.companyName || out.companyName.length < 2)) invalid("Company name is required.");
  if (out.phone && (!/^[0-9+\-() ]{7,20}$/.test(out.phone) || out.phone.replace(/\D/g, "").length < 7)) invalid("Enter a valid phone number.");
  if (out.website && !/^(https?:\/\/)?[^\s.]+\.[^\s]{2,}$/i.test(out.website)) invalid("Enter a valid website address.");
  return out;
};

const getProfile = async (scope: TenantScope): Promise<companyProfileDto> => toProfileDto(await loadOwner(scope));

const updateProfile = async (scope: TenantScope, data: CompanyProfileInput): Promise<companyProfileDto> => {
  const raw = data as Record<string, unknown>;
  const owner = await loadOwner(scope);
  if (raw.email !== undefined && String(raw.email).trim().toLowerCase() !== String(owner.email || "").toLowerCase()) {
    invalid("Email is the login identity and cannot be changed.");
  }
  if (raw.currency !== undefined && String(raw.currency).trim().toUpperCase() !== String(owner.currency || "").toUpperCase()) {
    invalid("Currency is locked for this account and cannot be changed.");
  }
  const set = cleanProfile(data);
  const updated = await AccountModel.findByIdAndUpdate(tenantOwnerId(scope), { $set: set }, { returnDocument: "after" }).lean();
  if (!updated) notFound("Account not found.");
  return toProfileDto(updated);
};

// ── Setup ────────────────────────────────────────────────────────────────────

const moneyAccountView = async (scope: TenantScope, type: "Cash" | "Bank") => {
  const acc = await BankAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, isSystem: true, type }).lean();
  if (!acc) return null;
  const balance = round2(await accountBalance(acc.chartAccountId, scope));
  const opening = round2(acc.openingBalance || 0);
  // Already spent from it beyond the opening = the least the opening may be.
  const minimumOpening = Math.max(0, round2(opening - balance));
  return {
    id: String(acc._id),
    name: acc.name || null,
    bankName: acc.bankName || null,
    accountNumber: acc.accountNumber || null,
    openingBalance: opening,
    openingBalanceDate: acc.openingBalanceDate || null,
    currentBalance: balance,
    minimumOpening,
  };
};

const getSetup = async (scope: TenantScope) => {
  await ensureDefaultBankAccounts(scope);
  const account = await loadOwner(scope);
  return {
    setupCompleted: Boolean(account.setupCompletedAt),
    setupCompletedAt: account.setupCompletedAt || null,
    profile: toProfileDto(account),
    vat: await vatConfigService.get({ adminId: scope.adminId, merchantId: scope.merchantId }),
    cash: await moneyAccountView(scope, "Cash"),
    bank: await moneyAccountView(scope, "Bank"),
  };
};

export interface CompleteSetupInput {
  openingDate?: string;
  cashOpeningBalance?: number | string | null;
  bankOpeningBalance?: number | string | null;
  bankAccountName?: string | null;
  bankName?: string | null;
  bankAccountNumber?: string | null;
  profile?: CompanyProfileInput;
  vat?: { vatRegistered?: boolean; rate?: number | string | null; registrationNumber?: string | null };
}

const amountOf = (value: unknown, label: string): number => {
  // Number() turns true into 1 and [] into 0, so only real numbers / numeric text.
  if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "" || isNaN(Number(value))) {
    invalid(`${label} is required.`);
  }
  nonNegativeMoney(value, label);
  return round2(Number(value));
};

const completeSetup = async (scope: TenantScope, input: CompleteSetupInput, actorId: string) =>
  runInTransaction(async () => {
    const account = await loadOwner(scope);
    if (account.setupCompletedAt) invalid("Account setup is already complete.");

    if (!input.openingDate || isNaN(new Date(input.openingDate).getTime())) invalid("Opening balance date is required.");
    notInFuture(input.openingDate, "Opening balance date");
    notBeforeYear2000(input.openingDate, "Opening balance date");
    const cashAmount = amountOf(input.cashOpeningBalance, "Cash on Hand opening balance");
    const bankAmount = amountOf(input.bankOpeningBalance, "Bank opening balance");
    const bankLabel = String(input.bankAccountName || "").trim();
    if (bankLabel.length > 100) invalid("Bank account name is too long.");
    if (String(input.bankName || "").trim().length > 100) invalid("Bank name is too long.");
    if (String(input.bankAccountNumber || "").trim().length > 50) invalid("Account number / IBAN is too long.");

    await ensureDefaultBankAccounts(scope, actorId);
    const cash = await BankAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, isSystem: true, type: "Cash" });
    const bank = await BankAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, isSystem: true, type: "Bank" });
    if (!cash || !bank) invalid("Default Cash / Bank accounts are missing for this account.");

    // 1. Company profile
    if (input.profile) {
      const set = cleanProfile({ ...input.profile, companyName: input.profile.companyName ?? account.companyName ?? account.name });
      await AccountModel.updateOne({ _id: account._id }, { $set: set });
    }

    // 2. Bank details (the account's own label, bank and number)
    bank!.set({
      ...(bankLabel ? { name: bankLabel } : {}),
      bankName: String(input.bankName || "").trim() || bank!.bankName || null,
      accountNumber: String(input.bankAccountNumber || "").trim() || bank!.accountNumber || null,
    });
    await bank!.save();

    // 3. Opening balances — same journal as Bank & Cash → Set opening balance
    //    (Dr money account / Cr 3000 Retained Earnings, delta only).
    //    An opening below what was already paid out of the account would
    //    leave it overdrawn — refuse (the ledger's outflow guard doesn't see
    //    this, because raising an opening is a debit).
    for (const [acc, amount] of [[cash!, cashAmount], [bank!, bankAmount]] as const) {
      const view = await moneyAccountView(scope, acc.type as "Cash" | "Bank");
      if (view && amount < view.minimumOpening) {
        invalid(`${acc.name} opening balance must be at least ${view.minimumOpening.toFixed(2)} — that much has already been paid out of it.`);
      }
      const out = await setOpeningBalance(String(acc._id), { amount, date: input.openingDate! }, scope, actorId);
      if (out.errorCode !== "success") invalid(`Could not set the opening balance of ${acc.name}.`);
    }

    // 4. VAT
    await vatConfigService.upsert(input.vat || { vatRegistered: false }, scope, actorId);

    // 5. Done — the portal opens.
    await AccountModel.updateOne({ _id: account._id }, { $set: { setupCompletedAt: new Date() } });
    return getSetup(scope);
  });

export { getSetup, completeSetup, getProfile, updateProfile };
