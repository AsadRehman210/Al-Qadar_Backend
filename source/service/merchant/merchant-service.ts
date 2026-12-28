import { logAccountEvent } from "../account/account-event-service";
import { getTenantCurrency } from "../account/account-service";
import { validCurrency } from "../../utility/helper/input-guard";
import { ensureDefaultBankAccounts } from "../finance/bank-account-service";
import { runInTransaction } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import bcrypt from "bcrypt";
import mongoose from "mongoose";
import { AccountModel } from "../../model/account/account-model";
import { accountDto } from "../../utility/dtos/account/account-dto";
import { mapDbToDto } from "../../utility/mapper/account/account-mapper";
import { postPlatformFeeIncome, postAdminFeeIncome } from "../finance/platform-income-service";
import { MerchantPaymentModel } from "../../model/merchant/merchant-payment-model";
import { merchantPaymentDto } from "../../utility/dtos/merchant/merchant-payment-dto";
import { mapDbToDto as mapPaymentToDto, mapDbListToDtoList as mapPaymentListToDtoList } from "../../utility/mapper/merchant/merchant-payment-mapper";
import * as Enums from "../../utility/helper/constants/enum";
import { userModel } from "../../model/user/user-model";
import { seedDefaultChartOfAccounts } from "../finance/chart-of-account-service";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { BCRYPT_SALT_ROUNDS } from "../../utility/helper/constants/security";
import { removeStoredLogo } from "../../utility/helper/logo-upload";

export interface MerchantListOptions {
  search?: string;
  status?: string;
  adminId?: string;
}

export type merchantListDto = accountDto & { adminName?: string | null; paidAmount?: number | null };

// Deliberately narrow — the merchants list table only ever renders these
// fields (plus createdBy/createdAt, kept for future audit display). Matches
// the .select() projection in getAll below; do not widen without adding the
// field to that projection too.
export interface merchantListItemDto {
  id: string;
  code?: string | null;
  name?: string | null;
  email?: string | null;
  businessCategory?: string | null;
  status?: Enums.AccountStatus | null;
  isLocked?: boolean;
  adminId?: string | null;
  adminName?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  portalExpiryDate?: Date | null;
}

interface CreateMerchantInput {
  name: string;
  email: string;
  password: string;
  phone?: string;
  companyName?: string;
  businessCategory?: string;
  country?: string;
  city?: string;
  address?: string;
  taxNumber?: string;
  website?: string;
  currency?: string;
  adminId?: string | null;
  // Optional tenant brand color (hex). Left unset (null), this Merchant's
  // portal falls back to its parent Admin's color, then the platform
  // default — see getTenantThemeColor. Set only at creation, same as Admin's.
  themeColor?: string;
  logoUrl?: string;
  // Portal Expiry — set at creation, then only ever moved forward via
  // recordPayment below. Not in UpdateMerchantInput on purpose: editing it
  // directly would bypass the payment ledger it's meant to reflect.
  portalExpiryDate?: string | Date;
}

interface Creator {
  id: mongoose.Types.ObjectId | string;
  role: Enums.AccountRole;
}

interface CreateMerchantResult {
  errorCode: Enums.ErrorCode;
  result: accountDto | null;
}

// Atomic counter (was count+1: two merchants created together got the same
// code, and a deleted merchant's number came back).
const generateMerchantCode = (): Promise<string> =>
  nextCode({ model: AccountModel, field: "code", prefix: "MER-", pad: 4, scope: "global" });

const createMerchant = async (
  data: CreateMerchantInput,
  creator: Creator
): Promise<CreateMerchantResult> => {
  // A sub-user (user collection) with this email would be shadowed at login
  // (Account wins), so the email must be free in both collections.
  const existing =
    (await AccountModel.findOne({ email: data.email.toLowerCase() }).select("_id").lean()) ||
    (await userModel
      .findOne({ email: data.email.toLowerCase(), action_type: { $ne: Enums.ActivityFlag.delete } })
      .select("_id")
      .lean());
  if (existing) {
    return { errorCode: Enums.ErrorCode.duplicate_entry, result: null };
  }

  // Security enforcement, not a UI nicety: an Admin can only ever create a
  // Merchant under itself, no matter what adminId the request body contains.
  let adminId: string | null = null;
  if (creator.role === Enums.AccountRole.admin) {
    adminId = creator.id.toString();
  } else {
    if (data.adminId) {
      const parentAdmin = await AccountModel.findOne({ _id: data.adminId, role: Enums.AccountRole.admin }).lean();
      if (!parentAdmin) {
        return { errorCode: Enums.ErrorCode.invalid_id, result: null };
      }
      adminId = data.adminId;
    } else {
      adminId = null; // Super-Admin-direct merchant
    }
  }

  const hashedPassword = await bcrypt.hash(data.password, BCRYPT_SALT_ROUNDS);
  const code = await generateMerchantCode();

  const merchant = await AccountModel.create({
    name: data.name,
    email: data.email.toLowerCase(),
    password: hashedPassword,
    phone: data.phone || null,
    role: Enums.AccountRole.merchant,
    status: Enums.AccountStatus.active,
    code,
    companyName: data.companyName || null,
    businessCategory: data.businessCategory || null,
    country: data.country || null,
    city: data.city || null,
    address: data.address || null,
    taxNumber: data.taxNumber || null,
    website: data.website || null,
    currency: data.currency ? validCurrency(data.currency) : "SAR",
    themeColor: data.themeColor || null,
    logoUrl: data.logoUrl || null,
    portalExpiryDate: data.portalExpiryDate ? new Date(data.portalExpiryDate) : null,
    createdBy: creator.id,
    adminId,
  });

  // Every new Merchant gets its own Chart of Accounts seeded immediately —
  // a Merchant's finances are tracked separately from its parent Admin's.
  const merchantId = String(merchant._id);
  await seedDefaultChartOfAccounts({ adminId, merchantId }, merchantId);
  // Cash on Hand / Bank - Main appear under Bank & Cash from day one.
  await ensureDefaultBankAccounts({ adminId, merchantId }, merchantId);

  return { errorCode: Enums.ErrorCode.success, result: mapDbToDto(merchant) };
};

type MerchantResult = { errorCode: Enums.ErrorCode; result: accountDto | null };

const findMerchant = async (id: string) =>
  AccountModel.findOne({ _id: id, role: Enums.AccountRole.merchant });

// A Merchant's "tenant scope" is its own adminId field pointing at its
// parent Admin (not the usual adminId/merchantId pair used elsewhere) — an
// Admin only ever sees merchants it created; a Super Admin sees all of them
// unless it narrows to one Admin via ?adminId=.
const buildMerchantScopeFilter = (
  requester: Creator,
  query: { adminId?: string }
): Record<string, unknown> => {
  const base: Record<string, unknown> = { role: Enums.AccountRole.merchant };
  if (requester.role === Enums.AccountRole.admin) {
    base.adminId = new mongoose.Types.ObjectId(String(requester.id));
  } else if (requester.role === Enums.AccountRole.super_admin && query.adminId === "none") {
    // The Super Admin's own (direct) merchants, i.e. not linked to any Admin.
    base.adminId = null;
  } else if (requester.role === Enums.AccountRole.super_admin && query.adminId) {
    if (!mongoose.Types.ObjectId.isValid(query.adminId)) {
      base._id = null; // unknown admin id → empty list, not a 500
    } else {
      base.adminId = new mongoose.Types.ObjectId(query.adminId);
    }
  }
  return base;
};

const withAdminName = (doc: Parameters<typeof mapDbToDto>[0]): merchantListDto => {
  const dto = mapDbToDto(doc);
  const adminDoc = doc.adminId as unknown as Record<string, unknown> | null;
  if (adminDoc && typeof adminDoc === "object") {
    return { ...dto, adminId: String(adminDoc._id), adminName: (adminDoc.name as string) || null };
  }
  return { ...dto, adminName: null };
};

const mapToListItem = (doc: any): merchantListItemDto => {
  const adminDoc = doc.adminId as unknown as Record<string, unknown> | null;
  const isAdminPopulated = adminDoc && typeof adminDoc === "object";
  return {
    id: doc._id ? String(doc._id) : "",
    code: doc.code || null,
    name: doc.name || null,
    email: doc.email || null,
    businessCategory: doc.businessCategory || null,
    status: doc.status || null,
    isLocked: Boolean(doc.lock_until && doc.lock_until.getTime() > Date.now()),
    adminId: isAdminPopulated ? String((adminDoc as Record<string, unknown>)._id) : doc.adminId ? String(doc.adminId) : null,
    adminName: isAdminPopulated ? ((adminDoc as Record<string, unknown>).name as string) || null : null,
    createdBy: doc.createdBy ? String(doc.createdBy) : null,
    createdByName: doc.createdByName || null,
    updatedByName: doc.updatedByName || null,
    createdAt: doc.createdAt || null,
    // The list shows an "Expired" badge; without the date every row reads expired.
    portalExpiryDate: doc.portalExpiryDate || null,
  };
};

const getAll = async (
  requester: Creator,
  query: { adminId?: string },
  page: number,
  limit: number,
  options: MerchantListOptions = {}
): Promise<{ totalCount: number; result: merchantListItemDto[] }> => {
  const startIndex = (page - 1) * limit;
  const filter = {
    ...buildMerchantScopeFilter(requester, query),
    ...buildSearchCondition(options.search, ["name", "email", "code", "companyName"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status" }),
  };

  const data = await AccountModel.find(filter)
    .select("code name email businessCategory status lock_until createdBy createdByName updatedByName createdAt adminId portalExpiryDate")
    .populate("adminId", "name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await AccountModel.countDocuments(filter);

  return { totalCount: count, result: data.map(mapToListItem) };
};

const get = async (id: string, requester: Creator, query: { adminId?: string }): Promise<merchantListDto | null> => {
  const filter = buildMerchantScopeFilter(requester, query);
  const data = await AccountModel.findOne({ _id: id, ...filter }).populate("adminId", "name").lean();
  if (!data) return null;

  const paidAgg = await MerchantPaymentModel.aggregate([
    { $match: { merchantId: data._id } },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);

  return { ...withAdminName(data), paidAmount: paidAgg[0]?.total ?? 0 };
};

interface MerchantSummary {
  totalMerchants: number;
  activeMerchants: number;
}

// Tenant-wide totals independent of pagination/search — used for the list
// page's stat cards.
const getSummary = async (requester: Creator, query: { adminId?: string }): Promise<MerchantSummary> => {
  const filter = buildMerchantScopeFilter(requester, query);

  const [totalMerchants, activeMerchants] = await Promise.all([
    AccountModel.countDocuments(filter),
    AccountModel.countDocuments({ ...filter, status: Enums.AccountStatus.active }),
  ]);

  return { totalMerchants, activeMerchants };
};

/**
 * Every business record a Merchant owns carries its parent Admin's id next
 * to its own (adminId + merchantId). Re-parenting the Merchant must move
 * those too — otherwise the new Admin sees none of the Merchant's data and
 * the old Admin keeps seeing all of it. The platform's own billing ledger
 * (MerchantPayment) and the Account itself are left as they are.
 */
const SKIP_ON_REPARENT = new Set([MerchantPaymentModel.modelName, AccountModel.modelName]);
const moveMerchantData = async (merchantId: mongoose.Types.ObjectId, newAdminId: mongoose.Types.ObjectId | null): Promise<void> => {
  for (const name of mongoose.modelNames()) {
    if (SKIP_ON_REPARENT.has(name)) continue;
    const m = mongoose.model(name);
    if (!m.schema.path("adminId") || !m.schema.path("merchantId")) continue;
    await m.updateMany({ merchantId }, { $set: { adminId: newAdminId } });
  }
};

const linkToAdmin = async (merchantId: string, adminId: string): Promise<MerchantResult> => {
  const merchant = await findMerchant(merchantId);
  if (!merchant) {
    return { errorCode: Enums.ErrorCode.not_exist, result: null };
  }

  const admin = await AccountModel.findOne({ _id: adminId, role: Enums.AccountRole.admin }).lean();
  if (!admin) {
    return { errorCode: Enums.ErrorCode.invalid_id, result: null };
  }

  const newAdminId = new mongoose.Types.ObjectId(adminId);
  if (String(merchant.adminId || "") !== String(newAdminId)) {
    await moveMerchantData(merchant._id as mongoose.Types.ObjectId, newAdminId);
  }
  merchant.adminId = newAdminId;
  await merchant.save();
  return { errorCode: Enums.ErrorCode.success, result: mapDbToDto(merchant) };
};

const unlinkFromAdmin = async (merchantId: string): Promise<MerchantResult> => {
  const merchant = await findMerchant(merchantId);
  if (!merchant) {
    return { errorCode: Enums.ErrorCode.not_exist, result: null };
  }

  if (merchant.adminId) {
    await moveMerchantData(merchant._id as mongoose.Types.ObjectId, null);
  }
  merchant.adminId = null;
  await merchant.save();
  return { errorCode: Enums.ErrorCode.success, result: mapDbToDto(merchant) };
};

const setStatus = async (merchantId: string, status: Enums.AccountStatus, reason: string): Promise<MerchantResult> => {
  const merchant = await findMerchant(merchantId);
  if (!merchant) {
    return { errorCode: Enums.ErrorCode.not_exist, result: null };
  }

  // Super Admin override — works regardless of payment expiry in either
  // direction (can deactivate an otherwise-current merchant, or activate one
  // whose payment has technically lapsed).
  merchant.status = status;
  merchant.manuallyDeactivated = status !== Enums.AccountStatus.active;
  await merchant.save();
  await logAccountEvent(merchant._id, status === Enums.AccountStatus.active ? "activated" : "deactivated", { reason });
  return { errorCode: Enums.ErrorCode.success, result: mapDbToDto(merchant) };
};

const activateMerchant = (merchantId: string, reason: string): Promise<MerchantResult> =>
  setStatus(merchantId, Enums.AccountStatus.active, reason);

const deactivateMerchant = (merchantId: string, reason: string): Promise<MerchantResult> =>
  setStatus(merchantId, Enums.AccountStatus.inactive, reason);

// A Merchant with no parent Admin (adminId null, a direct Super Admin
// merchant) can only ever be unlocked by the Super Admin. A Merchant that
// does have a parent Admin can be unlocked by that Admin OR the Super Admin —
// the same ownership check as update/recordPayment, just phrased as "not
// this Admin's merchant" instead of the inverse.
const unlockMerchant = async (merchantId: string, unlocker: Creator, reason: string): Promise<MerchantResult> => {
  const merchant = await findMerchant(merchantId);
  if (!merchant) {
    return { errorCode: Enums.ErrorCode.not_exist, result: null };
  }

  if (unlocker.role === Enums.AccountRole.admin) {
    const merchantAdminId = merchant.adminId ? String(merchant.adminId) : null;
    if (merchantAdminId !== String(unlocker.id)) {
      return { errorCode: Enums.ErrorCode.no_access, result: null };
    }
  }

  if (!merchant.lock_until || merchant.lock_until.getTime() <= Date.now()) {
    return { errorCode: Enums.ErrorCode.failed, result: null };
  }

  merchant.lock_until = null;
  merchant.failed_attempts = 0;
  await merchant.save();
  await logAccountEvent(merchant._id, "unlocked", { reason });
  return { errorCode: Enums.ErrorCode.success, result: mapDbToDto(merchant) };
};

// Same parent hierarchy as login unlock: Super Admin always; a Merchant's
// own Admin only. The Merchant cannot unlock itself. Independent of
// lock_until — this only clears the one-time opening-stock import flag.
const unlockOpeningStockMerchant = async (merchantId: string, unlocker: Creator, reason: string): Promise<MerchantResult> => {
  const merchant = await findMerchant(merchantId);
  if (!merchant) {
    return { errorCode: Enums.ErrorCode.not_exist, result: null };
  }

  if (unlocker.role === Enums.AccountRole.admin) {
    const merchantAdminId = merchant.adminId ? String(merchant.adminId) : null;
    if (merchantAdminId !== String(unlocker.id)) {
      return { errorCode: Enums.ErrorCode.no_access, result: null };
    }
  }

  if (!merchant.openingStockImported) {
    return { errorCode: Enums.ErrorCode.failed, result: null };
  }

  merchant.openingStockImported = false;
  merchant.openingStockImportedAt = null;
  await merchant.save();
  await logAccountEvent(merchant._id, "stock_unlocked", { reason });
  return { errorCode: Enums.ErrorCode.success, result: mapDbToDto(merchant) };
};

interface UpdateMerchantInput {
  name?: string;
  phone?: string;
  companyName?: string;
  businessCategory?: string;
  country?: string;
  city?: string;
  address?: string;
  taxNumber?: string;
  website?: string;
  password?: string;
  themeColor?: string;
  logoUrl?: string;
}

// Email and currency are deliberately not editable here — email is the
// login identity, and currency is locked tenant-wide at creation (see the
// account model's currency field comment and every currency-locked form
// this UI already enforces).
const updateMerchant = async (
  merchantId: string,
  data: UpdateMerchantInput,
  requester: Creator
): Promise<MerchantResult> => {
  const merchant = await findMerchant(merchantId);
  if (!merchant) {
    return { errorCode: Enums.ErrorCode.not_exist, result: null };
  }

  // An Admin may only edit a Merchant that is actually theirs.
  if (requester.role === Enums.AccountRole.admin) {
    const merchantAdminId = merchant.adminId ? String(merchant.adminId) : null;
    if (merchantAdminId !== String(requester.id)) {
      return { errorCode: Enums.ErrorCode.no_access, result: null };
    }
  }

  if (data.name !== undefined) merchant.name = data.name;
  if (data.phone !== undefined) merchant.phone = data.phone || null;
  if (data.companyName !== undefined) merchant.companyName = data.companyName || null;
  if (data.businessCategory !== undefined) merchant.businessCategory = data.businessCategory || null;
  if (data.country !== undefined) merchant.country = data.country || null;
  if (data.city !== undefined) merchant.city = data.city || null;
  if (data.address !== undefined) merchant.address = data.address || null;
  if (data.taxNumber !== undefined) merchant.taxNumber = data.taxNumber || null;
  if (data.website !== undefined) merchant.website = data.website || null;
  if (data.themeColor !== undefined) merchant.themeColor = data.themeColor || null;
  if (data.logoUrl) {
    if (merchant.logoUrl && merchant.logoUrl !== data.logoUrl) removeStoredLogo(merchant.logoUrl);
    merchant.logoUrl = data.logoUrl;
  }
  if (data.password) {
    merchant.password = await bcrypt.hash(data.password, BCRYPT_SALT_ROUNDS);
    merchant.sessionsValidAfter = new Date(); // old sessions end with the old password
  }

  await merchant.save();
  return { errorCode: Enums.ErrorCode.success, result: mapDbToDto(merchant) };
};

interface RecordPaymentInput {
  amount: number;
  method?: string;
  reference?: string;
  notes?: string;
  date: Date | string;
  expiryDate: Date | string;
  /** Platform Bank/Cash account that receives the money (Super Admin or Admin recording). */
  depositAccountId?: string;
}

interface RecorderContext {
  id: mongoose.Types.ObjectId | string;
  role: Enums.AccountRole;
}

type PaymentResult = { errorCode: Enums.ErrorCode; result: merchantPaymentDto | null };

// The durable payment ledger — one row per payment/renewal. Extends the
// merchant's portalExpiryDate and reactivates them if their access had
// lapsed purely due to expiry (an explicit Super Admin deactivation is a
// separate concern, untouched by this).
const recordPayment = async (
  merchantId: string,
  data: RecordPaymentInput,
  recorder: RecorderContext
): Promise<PaymentResult> => {
  const merchant = await findMerchant(merchantId);
  if (!merchant) {
    return { errorCode: Enums.ErrorCode.not_exist, result: null };
  }

  // An Admin may only record a payment for a Merchant that is actually
  // theirs — enforced here, not just hidden in the UI.
  if (recorder.role === Enums.AccountRole.admin) {
    const merchantAdminId = merchant.adminId ? String(merchant.adminId) : null;
    if (merchantAdminId !== String(recorder.id)) {
      return { errorCode: Enums.ErrorCode.no_access, result: null };
    }
  }

  const periodStart = new Date(data.date);
  const periodEnd = new Date(data.expiryDate);

  // The amount is in the receiver's currency (platform for the Super Admin, the
  // Admin's own for an Admin) — the recorder converts and enters that figure.
  const currency = await getTenantCurrency(
    recorder.role === Enums.AccountRole.super_admin
      ? { adminId: null, merchantId: null }
      : { adminId: String(recorder.id), merchantId: null }
  );
  const payment = await MerchantPaymentModel.create({
    merchantId: merchant._id,
    amount: data.amount,
    currency,
    method: data.method || null,
    periodStart,
    periodEnd,
    reference: data.reference || null,
    notes: data.notes || null,
    recordedBy: recorder.id,
    adminId: merchant.adminId || null,
  });

  // The money goes into the books of whoever received it: the platform when the
  // Super Admin records it, the Merchant's own Admin when that Admin does.
  const fee = {
    kind: "Merchant" as const,
    name: merchant.name || merchant.email || "Merchant",
    amount: data.amount,
    date: periodStart,
    method: data.method,
    reference: data.reference,
    depositAccountId: data.depositAccountId,
    recordedBy: String(recorder.id),
  };
  if (recorder.role === Enums.AccountRole.super_admin) await postPlatformFeeIncome(fee);
  else await postAdminFeeIncome(String(recorder.id), fee); // the merchant's own Admin (checked above)

  merchant.portalExpiryDate = periodEnd;
  merchant.lastPaymentDate = periodStart;
  // Re-activate only an account that lapsed through expiry — never one a
  // Super Admin deactivated on purpose (that needs an explicit activate).
  if (merchant.status !== Enums.AccountStatus.active && !merchant.manuallyDeactivated) {
    merchant.status = Enums.AccountStatus.active;
    await logAccountEvent(merchant._id, "activated", { system: true });
  }
  await merchant.save();

  return { errorCode: Enums.ErrorCode.success, result: mapPaymentToDto(payment) };
};

// Who may read a Merchant's payment ledger: the Super Admin (any merchant),
// the Merchant's own parent Admin, or the Merchant itself — nobody else.
const canViewPayments = async (merchantId: string, requester: Creator): Promise<boolean> => {
  if (requester.role === Enums.AccountRole.super_admin) return true;
  if (!mongoose.Types.ObjectId.isValid(merchantId)) return false;
  if (requester.role === Enums.AccountRole.merchant) return String(requester.id) === String(merchantId);
  if (requester.role === Enums.AccountRole.admin) {
    const merchant = await AccountModel.findOne({ _id: merchantId, role: Enums.AccountRole.merchant }).select("adminId").lean();
    return Boolean(merchant?.adminId) && String(merchant!.adminId) === String(requester.id);
  }
  return false;
};

const getPaymentHistory = async (merchantId: string): Promise<merchantPaymentDto[]> => {
  const payments = await MerchantPaymentModel.find({ merchantId }).sort({ createdAt: -1 }).lean();
  return mapPaymentListToDtoList(payments);
};

// Account + chart of accounts + default bank accounts (and payment + expiry)
// commit together; ErrorCode is numeric here, so abort on anything but success.
const okOnly = { abortIf: (r: { errorCode: Enums.ErrorCode }) => r?.errorCode !== Enums.ErrorCode.success };
const createMerchantTx = (...args: Parameters<typeof createMerchant>) => runInTransaction(() => createMerchant(...args), okOnly);
const recordPaymentTx = (...args: Parameters<typeof recordPayment>) => runInTransaction(() => recordPayment(...args), okOnly);
// The Account and every record moved with it commit together.
const linkToAdminTx = (...args: Parameters<typeof linkToAdmin>) => runInTransaction(() => linkToAdmin(...args), okOnly);
const unlinkFromAdminTx = (...args: Parameters<typeof unlinkFromAdmin>) => runInTransaction(() => unlinkFromAdmin(...args), okOnly);

export {
  createMerchantTx as createMerchant,
  updateMerchant,
  linkToAdminTx as linkToAdmin,
  unlinkFromAdminTx as unlinkFromAdmin,
  activateMerchant,
  deactivateMerchant,
  unlockMerchant,
  unlockOpeningStockMerchant,
  recordPaymentTx as recordPayment,
  getPaymentHistory,
  canViewPayments,
  getAll,
  get,
  getSummary,
};
