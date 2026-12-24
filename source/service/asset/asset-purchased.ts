import { inTransaction } from "../../utility/helper/transaction";
import { invalid } from "../../utility/helper/input-guard";
import { AssetModel } from "../../model/asset/asset-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { create,round2 } from "./asset-shared";

export const createFromAssetPurchase = async (
  invoice: { id: string; purchaseNumber?: string | null; date?: Date | string | null },
  lines: {
    name: string;
    categoryId: string;
    qty: number;
    unitCost: number;
    serialNumber?: string;
    location?: string;
    usefulLifeYears?: number;
  }[],
  scope: TenantScope,
  createdBy: string,
  journalEntryId?: string
): Promise<void> => {
  // A Date must go through toISOString (String(date) gives "Tue Dec 15").
  const purchaseDate = invoice.date
    ? invoice.date instanceof Date
      ? invoice.date.toISOString().slice(0, 10)
      : String(invoice.date).slice(0, 10)
    : undefined;
  // All-or-nothing: if any unit fails, remove the units this call already
  // created so a failed post leaves no half-made assets behind.
  try {
  for (const line of lines) {
    const units = Math.max(1, Math.round(Number(line.qty) || 1));
    const unitCost = round2(line.unitCost || 0);
    for (let i = 0; i < units; i++) {
      const suffix = units > 1 ? ` (${i + 1}/${units})` : "";
      const res = await create(
        {
          name: `${line.name || "Asset"}${suffix}`,
          categoryId: line.categoryId,
          serialNumber: units === 1 ? line.serialNumber : undefined,
          location: line.location,
          purchaseDate,
          purchaseCost: unitCost,
          usefulLifeYears: line.usefulLifeYears,
          notes: `Capitalized from ${invoice.purchaseNumber || "asset purchase"}`,
          skipAcquisitionJournal: true,
          acquisitionType: "from_purchase",
          assetPurchaseId: invoice.id,
          acquisitionJournalEntryId: journalEntryId,
        },
        scope,
        createdBy
      );
      if (res.errorCode !== "success") {
        invalid(`Asset "${line.name || "Asset"}" could not be created (${res.errorCode}).`);
      }
    }
  }
  } catch (err) {
    // Inside a transaction the rollback removes them (and a write after a
    // failed one would itself fail and hide the real error).
    if (!inTransaction()) await removeAssetsOfPurchase(invoice.id, scope);
    throw err;
  }
};

const purchaseAssetsFilter = (assetPurchaseId: string, scope: TenantScope) => ({
  assetPurchaseId,
  adminId: scope.adminId,
  merchantId: scope.merchantId,
});

/** Undo assets created by a purchase post that did not complete. */
export const removeAssetsOfPurchase = async (assetPurchaseId: string, scope: TenantScope): Promise<void> => {
  await AssetModel.deleteMany(purchaseAssetsFilter(assetPurchaseId, scope));
};

/** Link assets created by a purchase post to the acquisition journal posted after them. */
export const linkPurchaseAssetsToJournal = async (
  assetPurchaseId: string,
  scope: TenantScope,
  journalEntryId: string
): Promise<void> => {
  await AssetModel.updateMany(purchaseAssetsFilter(assetPurchaseId, scope), {
    $set: { acquisitionJournalEntryId: journalEntryId },
  });
};
