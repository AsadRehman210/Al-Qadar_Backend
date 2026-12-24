import { positiveMoney,nonNegativeMoney,nonNegative,invalid,notInFuture,assertInTenant } from "../../utility/helper/input-guard";
import { AssetModel } from "../../model/asset/asset-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/asset/asset-mapper";
import { toDateOnly } from "../../utility/helper/date-only";
import {
computeMonthDepreciation,
inclusiveDays,
yearMonthKey,
toUtcDateOnly
} from "../../utility/helper/asset-depreciation";
import { createJournalEntry } from "../finance/journal-service";
import {
ensureFixedAssetsAccount,
ensureAccumulatedDepreciation,ensureLossOnDisposal,
ensureGainOnDisposal,
ensureCashOnHand,
ensureDepreciationExpense,
ensureRevaluationReserve,ensureVatPayable,
ensureAccountsReceivable
} from "../../utility/helper/finance-accounts";
import { CustomerModel } from "../../model/sales/customer-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { AssetResult,getRetainedEarnings,inTenant,isClosed,populateAll,round2 } from "./asset-shared";

interface DisposeAssetInput {
  date?: string;
  method?: string;
  salePrice?: number;
  reason?: string;
  // Where the sale proceeds land: a Bank & Cash record, or "Cash" / "Bank"
  // for the default Cash on Hand / Bank - Main. Cash on Hand when omitted.
  bankAccountId?: string;
  receiptMethod?: string;
  // Output VAT on the sale price (selling a used asset is a taxable supply).
  taxPercent?: number;
  // Sold on credit: the buyer owes the price (+ VAT) and pays later through
  // addDisposalReceipt. Needs a customer; no bank account is used now.
  onCredit?: boolean;
  customerId?: string;
}

/**
 * Depreciation the asset has earned since its last post, up to and
 * including the disposal day (the month-end job only runs after a month
 * closes). Posted before the disposal so its gain/loss is on the real
 * carrying amount.
 */
const catchUpDepreciation = async (asset: any, disposalDate: Date, scope: TenantScope, actor: string): Promise<void> => {
  const day = toUtcDateOnly(disposalDate);
  const ym = yearMonthKey(day);
  const snap = { ...(typeof asset.toObject === "function" ? asset.toObject() : asset) };
  if (snap.lastDepreciationMonth === ym) snap.lastDepreciationMonth = null;
  const full = computeMonthDepreciation(snap, ym);
  if (full.skip || !full.amount || !full.periodStart || !full.periodEnd || !full.days) return;
  if (day < full.periodStart) return;
  const through = day < full.periodEnd ? day : full.periodEnd;
  const days = inclusiveDays(full.periodStart, through);
  const bookBefore = round2(asset.currentValue || 0);
  const salvage = round2(asset.salvageValue || 0);
  const amount = round2(Math.min(full.amount * (days / full.days), bookBefore - salvage));
  if (!(amount >= 0.01)) return;

  const depExpense = await ensureDepreciationExpense(scope, actor);
  const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: through,
    memo: `Depreciation to disposal ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: String(depExpense._id), debit: amount, credit: 0 },
      { accountId: String(accumulatedDep._id), debit: 0, credit: amount },
    ],
  });
  const bookAfter = round2(bookBefore - amount);
  asset.postedDepreciationAmount = round2((asset.postedDepreciationAmount || 0) + amount);
  asset.currentValue = bookAfter;
  asset.lastDepreciationThrough = through;
  asset.valuationHistory.unshift({
    type: "depreciation",
    amount,
    date: through,
    bookValueBefore: bookBefore,
    bookValueAfter: bookAfter,
    notes: "Depreciation up to the disposal date.",
    journalEntryId: journal._id,
    createdBy: actor,
  });
};

export const dispose = async (
  id: string,
  data: DisposeAssetInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  if (data.date) notInFuture(data.date, "Disposal date");
  nonNegativeMoney(data.salePrice, "Sale price");
  const disposalDate = data.date ? toDateOnly(data.date) : new Date();
  if (asset.purchaseDate && toUtcDateOnly(disposalDate) < toUtcDateOnly(asset.purchaseDate)) {
    invalid("Disposal date can't be before the purchase date.");
  }
  if (asset.lastDepreciationThrough && toUtcDateOnly(disposalDate) < toUtcDateOnly(asset.lastDepreciationThrough)) {
    invalid("Disposal date can't be before the last depreciation already posted for this asset.");
  }
  await catchUpDepreciation(asset, disposalDate, scope, actor);
  const grossFa = round2(asset.capitalizedAmount || asset.purchaseCost || asset.currentValue || 0);
  const salePrice = round2(data.salePrice || 0);
  nonNegative(data.taxPercent, "VAT %");
  const taxPercent = Number(data.taxPercent) || 0;
  if (taxPercent > 100) invalid("VAT % can't be more than 100.");
  const saleVat = salePrice > 0 ? round2(salePrice * (taxPercent / 100)) : 0;
  const bookValue = round2(asset.currentValue || 0);
  const accDep = round2(Math.max(0, grossFa - bookValue));
  const gain = round2(salePrice - bookValue);
  const onCredit = Boolean(data.onCredit);
  if (onCredit) {
    if (salePrice <= 0) invalid("A sale on credit needs a sale price.");
    if (!data.customerId) invalid("Choose the customer who bought the asset on credit.");
    await assertInTenant(CustomerModel, data.customerId, scope, "Customer");
  }

  let journalEntryId: string | null = null;
  if (grossFa > 0) {
    const lines: { accountId: string; debit: number; credit: number }[] = [];
    const fixedAssets = await ensureFixedAssetsAccount(scope, actor);
    if (accDep > 0) {
      const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);
      lines.push({ accountId: String(accumulatedDep._id), debit: accDep, credit: 0 });
    }
    if (salePrice > 0) {
      let proceedsAccountId: string;
      if (onCredit) {
        // Owed by the customer: lands on Accounts Receivable, cleared by receipts later.
        proceedsAccountId = String((await ensureAccountsReceivable(scope, actor))._id);
      } else if (data.bankAccountId) {
        const bankAccount = await BankAccountModel.findOne({ _id: data.bankAccountId, ...inTenant(scope), status: "Active" }).lean();
        if (!bankAccount?.chartAccountId) invalid("Choose an active bank or cash account for the sale proceeds.");
        proceedsAccountId = String(bankAccount!.chartAccountId);
      } else if (data.receiptMethod === "Bank") {
        const bank = await ChartOfAccountModel.findOne({ ...inTenant(scope), code: "1010" }).lean();
        if (!bank) throw new Error("Chart of Accounts is missing code 1010 for this tenant.");
        proceedsAccountId = String(bank._id);
      } else {
        const cash = await ensureCashOnHand(scope, actor);
        proceedsAccountId = String(cash._id);
      }
      lines.push({ accountId: proceedsAccountId, debit: round2(salePrice + saleVat), credit: 0 });
      if (saleVat > 0) {
        const vatPayable = await ensureVatPayable(scope, actor);
        lines.push({ accountId: String(vatPayable._id), debit: 0, credit: saleVat });
      }
    }
    if (gain < 0) {
      const lossAccount = await ensureLossOnDisposal(scope, actor);
      lines.push({ accountId: String(lossAccount._id), debit: round2(-gain), credit: 0 });
    } else if (gain > 0) {
      const gainAccount = await ensureGainOnDisposal(scope, actor);
      lines.push({ accountId: String(gainAccount._id), debit: 0, credit: gain });
    }
    lines.push({ accountId: String(fixedAssets._id), debit: 0, credit: grossFa });

    // The revaluation surplus this asset built up is realised on disposal:
    // it moves from the Revaluation Reserve to Retained Earnings (IAS 16.41)
    // instead of sitting in equity for an asset that no longer exists.
    const surplus = round2(
      (asset.valuationHistory || []).filter((v) => v.type === "appreciation").reduce((sum: number, v) => sum + (v.amount || 0), 0)
    );
    if (surplus > 0) {
      const retained = await getRetainedEarnings(scope);
      if (!retained) throw new Error("Chart of Accounts is missing code 3000 (Retained Earnings) for this tenant.");
      const revaluation = await ensureRevaluationReserve(scope, actor);
      lines.push(
        { accountId: String(revaluation._id), debit: surplus, credit: 0 },
        { accountId: String(retained._id), debit: 0, credit: surplus }
      );
    }

    const journal = await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: disposalDate,
      memo: `Asset Disposal ${asset.assetTag} — ${asset.name}`,
      lines,
    });
    journalEntryId = String(journal._id);
  }

  asset.status = "Disposed";
  asset.disposal = {
    date: disposalDate,
    method: data.method || null,
    salePrice,
    taxPercent,
    taxAmount: saleVat,
    reason: data.reason || null,
    approvedBy: actor as any,
    journalEntryId: journalEntryId as any,
    customerId: onCredit ? (data.customerId as any) : null,
    receivable: onCredit ? round2(salePrice + saleVat) : 0,
    receipts: [],
  };
  asset.assignedToId = null;
  asset.assignedDate = null;
  for (const entry of asset.assignmentHistory || []) {
    if (!entry.returnDate) entry.returnDate = disposalDate;
  }
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface DisposalReceiptInput {
  date: string;
  amount: number;
  method?: string;
  bankAccountId?: string;
  reference?: string;
}

/**
 * Money received from the customer an asset was sold to on credit:
 * Dr bank / cash, Cr Accounts Receivable. Cannot exceed what is still owed.
 */
export const addDisposalReceipt = async (
  id: string,
  data: DisposalReceiptInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) return { errorCode: "not_found", result: null };
  const disposal: any = asset.disposal;
  const receivable = round2(Number(disposal?.receivable) || 0);
  if (asset.status !== "Disposed" || receivable <= 0) invalid("This asset was not sold on credit.");
  positiveMoney(data.amount, "Amount");
  const amount = round2(Number(data.amount));
  const received = round2((disposal.receipts || []).reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0));
  if (amount > round2(receivable - received) + 0.004) {
    return { errorCode: "exceeds_balance", result: null };
  }
  if (!data.date) invalid("Enter the date the money was received.");
  notInFuture(data.date, "Receipt date");
  const date = toDateOnly(data.date);
  if (toUtcDateOnly(date) < toUtcDateOnly(disposal.date)) invalid("Receipt date can't be before the sale date.");

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  let bankChartId: string;
  if (data.bankAccountId) {
    const bank = await BankAccountModel.findOne({ _id: data.bankAccountId, ...inTenant(scope), status: "Active" }).lean();
    if (!bank?.chartAccountId) return { errorCode: "bank_account_required", result: null };
    bankChartId = String(bank.chartAccountId);
  } else if (data.method === "Cash") {
    bankChartId = String((await ensureCashOnHand(scope, actor))._id);
  } else {
    const main = await ChartOfAccountModel.findOne({ ...inTenant(scope), code: "1010" }).lean();
    if (!main) throw new Error("Chart of Accounts is missing code 1010 for this tenant.");
    bankChartId = String(main._id);
  }
  const receivableAccount = await ensureAccountsReceivable(scope, actor);
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date,
    memo: `Receipt for asset sale ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: bankChartId, debit: amount, credit: 0 },
      { accountId: String(receivableAccount._id), debit: 0, credit: amount },
    ],
  });
  disposal.receipts = [
    ...(disposal.receipts || []),
    {
      date,
      amount,
      method: data.method || null,
      reference: data.reference || null,
      bankAccountId: data.bankAccountId || null,
      journalEntryId: journal._id,
      createdBy: actor,
    },
  ];
  asset.markModified("disposal");
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};
