import { transactional } from "../../utility/helper/transaction";
import { positiveMoney,nonNegativeMoney,invalid,notInFuture, checkLengths } from "../../utility/helper/input-guard";
import { AssetModel } from "../../model/asset/asset-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { AssetCategoryModel } from "../../model/asset/asset-category-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/asset/asset-mapper";
import { toDateOnly } from "../../utility/helper/date-only";
import {
suggestPeriodDepreciation
} from "../../utility/helper/asset-depreciation";
import { createJournalEntry,postReversal } from "../finance/journal-service";
import {
ensureAccountsPayable
} from "../../utility/helper/finance-accounts";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { postAppreciation,postDepreciation } from "./asset-valuation";
import { get,getAll,getDistinctLocations,getDistinctLocationsPaged,getSummary } from "./asset-queries";
import { addDisposalReceipt,dispose } from "./asset-disposal";
import { addDocument,addMaintenance,assign,removeDocument,returnAsset,transferLocation,updateInsurance,updateMaintenance } from "./asset-operations";
import { AssetResult,CreateAssetInput,create,inTenant,isClosed,populateAll,round2 } from "./asset-shared";
export { createFromAssetPurchase, linkPurchaseAssetsToJournal, removeAssetsOfPurchase } from "./asset-purchased";
export { type AssetListOptions, type AssetSummary } from "./asset-shared";

// Payments that still count (a reversed payment stays on record but no
// longer counts as paid).
const livePayments = (history: { amount?: number | null; reversedAt?: Date | null }[] | undefined) =>
  (history || []).filter((p) => !p.reversedAt);

const UPDATABLE_FIELDS: (keyof CreateAssetInput)[] = [
  "name",
  "categoryId",
  "serialNumber",
  "purchaseDate",
  "purchaseCost",
  "warrantyUntil",
  "notes",
  "depreciationMethod",
  "usefulLifeYears",
  "salvageValue",
];

const update = async (
  id: string,
  data: Partial<CreateAssetInput>,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  checkLengths(data, { name: ["Asset name", 100], serialNumber: ["Serial number", 100], location: ["Location", 100], notes: ["Notes", 500] });
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (data.currentValue !== undefined) {
    return { errorCode: "value_locked", result: null };
  }
  if (
    (asset.acquisitionJournalEntryId || asset.purchaseInvoiceId || asset.assetPurchaseId) &&
    data.purchaseCost !== undefined &&
    Number(data.purchaseCost) !== Number(asset.purchaseCost || 0)
  ) {
    return { errorCode: "cost_locked", result: null };
  }
  // The purchase date drives the depreciation timeline and dates the
  // acquisition journal — once either exists it can't move.
  if (
    data.purchaseDate !== undefined &&
    String(data.purchaseDate || "").slice(0, 10) !== (asset.purchaseDate ? new Date(asset.purchaseDate).toISOString().slice(0, 10) : "") &&
    (asset.acquisitionJournalEntryId || asset.lastDepreciationThrough || (asset.valuationHistory || []).length)
  ) {
    invalid("The purchase date can't be changed after the asset is booked or depreciated.");
  }
  if (data.purchaseDate) notInFuture(data.purchaseDate, "Purchase date");
  nonNegativeMoney(data.purchaseCost, "Purchase cost");
  if (data.salvageValue !== undefined) {
    nonNegativeMoney(data.salvageValue, "Salvage value");
    const cost = Number(data.purchaseCost ?? asset.purchaseCost ?? 0);
    const limit = asset.acquisitionType === "opening" ? Math.max(cost, Number(asset.currentValue) || 0) : cost;
    if (limit > 0 && Number(data.salvageValue) > limit) invalid("Salvage value cannot be more than the purchase cost.");
  }
  if (data.usefulLifeYears !== undefined && data.usefulLifeYears !== null && !(Number(data.usefulLifeYears) > 0)) {
    invalid("Useful life must be greater than zero.");
  }
  if (data.categoryId !== undefined) {
    const category = await AssetCategoryModel.findOne({ _id: data.categoryId, adminId: asset.adminId, merchantId: asset.merchantId }).lean();
    if (!category) {
      return { errorCode: "category_not_found", result: null };
    }
  }

  for (const field of UPDATABLE_FIELDS) {
    if (data[field] === undefined) continue;
    if (field === "purchaseDate" || field === "warrantyUntil") {
      (asset)[field] = data[field] ? toDateOnly(data[field] as string) : null;
    } else {
      (asset as any)[field] = data[field];
    }
  }

  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

/**
 * UI helper: IAS 16 daily pro-rata suggestion for the current month to date.
 * Auto posting still runs at month-end via agenda (asset-depreciation-job).
 */
const suggestMonthlyDepreciation = (asset: {
  purchaseDate?: Date | string | null;
  createdAt?: Date | string | null;
  purchaseCost?: number | null;
  salvageValue?: number | null;
  usefulLifeYears?: number | null;
  depreciationMethod?: string | null;
  currentValue?: number | null;
  capitalizedAmount?: number | null;
  lastDepreciationThrough?: Date | string | null;
  lastDepreciationMonth?: string | null;
  status?: string | null;
}): number => suggestPeriodDepreciation(asset, new Date());

const addPayment = async (
  id: string,
  data: {
    date: string;
    amount: number;
    method?: string;
    reference?: string;
    bankAccountId?: string;
  },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<AssetResult> => {
  positiveMoney((data as { amount?: unknown }).amount, "Amount");
  const amount = round2(data.amount);
  if (amount <= 0) {
    return { errorCode: "invalid_amount", result: null };
  }
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  // Only an asset that put an amount in Accounts Payable can be paid: a
  // purchased asset, or an opening asset recorded as Pending/Partial. An
  // opening asset with no payment status was booked fully to equity — paying
  // it took AP below zero.
  const tracksPayment =
    asset.acquisitionType === "purchased" ||
    (asset.acquisitionType === "opening" && (asset.paymentStatus === "Pending" || asset.paymentStatus === "Partial"));
  if (!tracksPayment) {
    return { errorCode: "payment_not_applicable", result: null };
  }
  notInFuture(data.date, "Payment date");

  const payable = round2(asset.purchaseCost || asset.capitalizedAmount || asset.currentValue || 0);
  const paidToDate = livePayments(asset.paymentHistory).reduce((sum, p) => sum + (p.amount || 0), 0);
  const balanceDue = round2(payable - paidToDate);
  if (amount > balanceDue) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };

  let creditAccountId: string;
  let bankAccountId: unknown = null;
  if (data.bankAccountId) {
    const bankAccount = await BankAccountModel.findOne({
      _id: data.bankAccountId,
      ...inTenant(scope),
      status: "Active",
    }).lean();
    if (!bankAccount?.chartAccountId) {
      return { errorCode: "bank_account_required", result: null };
    }
    creditAccountId = String(bankAccount.chartAccountId);
    bankAccountId = bankAccount._id;
  } else {
    const code = data.method === "Cash" ? "1000" : "1010";
    const cashOrBank = await ChartOfAccountModel.findOne({ ...inTenant(scope), code }).lean();
    if (!cashOrBank) {
      throw new Error(`Chart of Accounts is missing code ${code} for this tenant.`);
    }
    creditAccountId = String(cashOrBank._id);
  }

  const accountsPayable = await ensureAccountsPayable(scope, createdBy);
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: `Payment sent — Asset ${asset.assetTag}`,
    lines: [
      { accountId: String(accountsPayable._id), debit: amount, credit: 0 },
      { accountId: creditAccountId, debit: 0, credit: amount },
    ],
  });

  asset.paymentHistory = [
    ...(asset.paymentHistory || []),
    {
      date: toDateOnly(data.date),
      amount,
      method: data.method || null,
      reference: data.reference || null,
      bankAccountId: bankAccountId as any,
      journalEntryId: journal._id,
    },
  ];
  const newPaid = round2(paidToDate + amount);
  asset.paymentStatus = newPaid >= payable ? "Cleared" : "Partial";
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

/**
 * Reverses one asset payment (with a reason): posts the opposite journal,
 * keeps the payment on record as reversed and recomputes the status.
 */
const reversePayment = async (
  id: string,
  paymentId: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) return { errorCode: "not_found", result: null };
  if (isClosed(asset)) return { errorCode: "already_disposed", result: null };
  const payment: any = (asset.paymentHistory || []).find((p) => String(p._id) === String(paymentId));
  if (!payment) invalid("Payment not found.");
  if (payment.reversedAt) invalid("This payment is already reversed.");
  if (!payment.journalEntryId) invalid("This payment was recorded without a journal (opening history) and has nothing to reverse.");
  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  const reversal = await postReversal(payment.journalEntryId, scope, actor, new Date(), `Payment reversed — Asset ${asset.assetTag}`, reason);
  payment.reversedAt = new Date();
  payment.reverseReason = reason;
  payment.reverseJournalEntryId = reversal._id;
  const payable = round2(asset.purchaseCost || asset.capitalizedAmount || asset.currentValue || 0);
  const paid = round2(livePayments(asset.paymentHistory).reduce((sum, p) => sum + (p.amount || 0), 0));
  asset.paymentStatus = paid <= 0 ? "Pending" : paid >= payable ? "Cleared" : "Partial";
  asset.markModified("paymentHistory");
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

/**
 * Voids an asset recorded by mistake (wrong cost, duplicate import…): its
 * acquisition journal is reversed and the asset is kept on record as
 * Voided. Only while nothing else has happened to it — no depreciation or
 * revaluation, no maintenance cost and no live payment. Assets that came
 * from an Asset Purchase are voided by voiding that purchase.
 */
const voidAsset = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) return { errorCode: "not_found", result: null };
  if (isClosed(asset)) return { errorCode: "already_disposed", result: null };
  if (asset.assetPurchaseId) invalid("This asset came from an asset purchase — void that purchase instead.");
  if ((asset.valuationHistory || []).length || asset.lastDepreciationThrough) {
    invalid("This asset already has depreciation or revaluation posted — dispose of it instead.");
  }
  if ((asset.maintenanceHistory || []).some((m) => m.journalEntryId)) {
    invalid("This asset has a booked maintenance cost — dispose of it instead.");
  }
  if (livePayments(asset.paymentHistory).some((p: any) => p.journalEntryId)) {
    invalid("Reverse this asset's payments first.");
  }
  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  if (asset.acquisitionJournalEntryId) {
    const reversal = await postReversal(asset.acquisitionJournalEntryId, scope, actor, new Date(), `Asset voided ${asset.assetTag} — ${asset.name}`, reason);
    asset.voidJournalEntryId = reversal._id;
  }
  asset.status = "Voided";
  asset.voidedAt = new Date();
  asset.voidReason = reason;
  asset.assignedToId = null;
  asset.assignedDate = null;
  for (const entry of asset.assignmentHistory || []) {
    if (!entry.returnDate) entry.returnDate = new Date();
  }
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const assignTx = transactional(assign);
const returnAssetTx = transactional(returnAsset);
const addMaintenanceTx = transactional(addMaintenance);
const updateMaintenanceTx = transactional(updateMaintenance);
const updateInsuranceTx = transactional(updateInsurance);
const transferLocationTx = transactional(transferLocation);
const addDocumentTx = transactional(addDocument);
const removeDocumentTx = transactional(removeDocument);
const disposeTx = transactional(dispose);
const postDepreciationTx = transactional(postDepreciation);
const postAppreciationTx = transactional(postAppreciation);
const addPaymentTx = transactional(addPayment);
const reversePaymentTx = transactional(reversePayment);
const voidAssetTx = transactional(voidAsset);

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  assignTx as assign,
  returnAssetTx as returnAsset,
  addMaintenanceTx as addMaintenance,
  updateMaintenanceTx as updateMaintenance,
  updateInsuranceTx as updateInsurance,
  transferLocationTx as transferLocation,
  addDocumentTx as addDocument,
  removeDocumentTx as removeDocument,
  disposeTx as dispose,
  getDistinctLocations,
  getDistinctLocationsPaged,
  getSummary,
  addDisposalReceipt,
  postDepreciationTx as postDepreciation,
  postAppreciationTx as postAppreciation,
  addPaymentTx as addPayment,
  reversePaymentTx as reversePayment,
  voidAssetTx as voidAsset,
  suggestMonthlyDepreciation,
};
