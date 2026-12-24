import { positiveMoney,invalid,notInFuture } from "../../utility/helper/input-guard";
import { AssetModel } from "../../model/asset/asset-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/asset/asset-mapper";
import { toDateOnly } from "../../utility/helper/date-only";
import {
toUtcDateOnly
} from "../../utility/helper/asset-depreciation";
import { createJournalEntry } from "../finance/journal-service";
import {
ensureFixedAssetsAccount,
ensureAccumulatedDepreciation,ensureDepreciationExpense,
ensureRevaluationReserve
} from "../../utility/helper/finance-accounts";
import { AssetResult,isClosed,notBeforePurchase,populateAll,round2 } from "./asset-shared";

interface ValuationInput {
  amount: number;
  date?: string;
  notes?: string;
}

export const postDepreciation = async (
  id: string,
  data: ValuationInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  positiveMoney(data.amount, "Amount");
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
  const bookBefore = round2(asset.currentValue || 0);
  const salvage = round2(asset.salvageValue || 0);
  const bookAfter = round2(bookBefore - amount);
  if (bookAfter < salvage) {
    return { errorCode: "below_salvage", result: null };
  }

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  if (data.date) notInFuture(data.date, "Depreciation date");
  const entryDate = data.date ? toDateOnly(data.date) : toDateOnly(new Date());
  // Never on or before a day already depreciated (those days would be
  // counted twice) or before the asset was bought.
  if (asset.lastDepreciationThrough && toUtcDateOnly(entryDate) <= toUtcDateOnly(asset.lastDepreciationThrough)) {
    invalid(`Depreciation is already posted up to ${toUtcDateOnly(asset.lastDepreciationThrough).toISOString().slice(0, 10)}. Use a later date.`);
  }
  if (asset.purchaseDate && toUtcDateOnly(entryDate) < toUtcDateOnly(asset.purchaseDate)) {
    invalid("The depreciation date can't be before the purchase date.");
  }
  const depExpense = await ensureDepreciationExpense(scope, actor);
  const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: entryDate,
    memo: `Depreciation ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: String(depExpense._id), debit: amount, credit: 0 },
      { accountId: String(accumulatedDep._id), debit: 0, credit: amount },
    ],
  });

  asset.postedDepreciationAmount = round2((asset.postedDepreciationAmount || 0) + amount);
  asset.currentValue = bookAfter;
  // lastDepreciationMonth is deliberately NOT set here: it is the auto job's
  // "month done" marker, and setting it made the month-end run skip the
  // whole month — the days after a mid-month manual post were never
  // depreciated. lastDepreciationThrough (below) already stops the job from
  // counting the days this post covered.
  // Manual post covers through the entry date so auto job does not double-count those days.
  const through = toUtcDateOnly(entryDate);
  if (
    !asset.lastDepreciationThrough ||
    toUtcDateOnly(asset.lastDepreciationThrough).getTime() < through.getTime()
  ) {
    asset.lastDepreciationThrough = through;
  }
  asset.valuationHistory.unshift({
    type: "depreciation",
    amount,
    date: entryDate,
    bookValueBefore: bookBefore,
    bookValueAfter: bookAfter,
    notes: data.notes || null,
    journalEntryId: journal._id,
    createdBy: actor as any,
  });
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

export const postAppreciation = async (
  id: string,
  data: ValuationInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  positiveMoney(data.amount, "Amount");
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
  const bookBefore = round2(asset.currentValue || 0);
  const bookAfter = round2(bookBefore + amount);

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  const fixedAssets = await ensureFixedAssetsAccount(scope, actor);
  const revaluation = await ensureRevaluationReserve(scope, actor);
  if (data.date) notInFuture(data.date, "Appreciation date");
  notBeforePurchase(asset, data.date, "Appreciation date");
  const entryDate = data.date ? toDateOnly(data.date) : toDateOnly(new Date());
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: entryDate,
    memo: `Appreciation ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: String(fixedAssets._id), debit: amount, credit: 0 },
      { accountId: String(revaluation._id), debit: 0, credit: amount },
    ],
  });

  asset.currentValue = bookAfter;
  asset.capitalizedAmount = round2((asset.capitalizedAmount || asset.purchaseCost || 0) + amount);
  asset.valuationHistory.unshift({
    type: "appreciation",
    amount,
    date: entryDate,
    bookValueBefore: bookBefore,
    bookValueAfter: bookAfter,
    notes: data.notes || null,
    journalEntryId: journal._id,
    createdBy: actor as any,
  });
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};
