import { runInTransaction } from "../../utility/helper/transaction";
import { invalid, notInFuture, assertAllInTenant, nonNegative, assertInTenant } from "../../utility/helper/input-guard";
import { StockLevelModel } from "../../model/warehouse/stock-level-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { adjustStock } from "./stock-level-service";
import { addStockBatch, consumeFefoBatches } from "../inventory/stock-batch-service";
import { createJournalEntry } from "../finance/journal-service";
import { toDateOnly } from "../../utility/helper/date-only";
import {
  ensureInventory,
  ensureInventoryLossExpense,
  ensureInventoryCountGain,
} from "../../utility/helper/finance-accounts";

export interface StockCountLineInput {
  variantId: string;
  countedQty: number;
}

export interface StockCountInput {
  warehouseId: string;
  date?: string;
  notes?: string;
  lines: StockCountLineInput[];
}

export interface StockCountLineResult {
  variantId: string;
  variantName: string | null;
  sku: string | null;
  systemQty: number;
  countedQty: number;
  difference: number;
  unitCost: number;
  value: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Physical stock count for one warehouse. Each counted line is compared with
 * the system qty; the difference is booked as a stock movement and valued at
 * the variant's average cost:
 *   shortage → Dr Inventory Loss & Write-off (5310) / Cr Inventory (1300)
 *   surplus  → Dr Inventory (1300) / Cr Inventory Count Gain (4400)
 * Batches follow the shelf too: a shortage is taken earliest-expiry first, a
 * surplus becomes a "Stock Count" batch at average cost.
 */
const postCount = async (
  data: StockCountInput,
  scope: TenantScope,
  actor: string
): Promise<{ lines: StockCountLineResult[]; totalLoss: number; totalGain: number }> => {
  const lines = (data.lines || []).filter((l) => l && l.variantId);
  if (!lines.length) invalid("Add at least one counted item.");
  if (!data.warehouseId) invalid("Choose the warehouse that was counted.");
  const notes = String(data.notes || "").trim();
  if (notes.length < 3) invalid("Please give a reason or reference for this count (at least 3 characters).");
  if (notes.length > 500) invalid("The reason can be at most 500 characters.");
  if (data.date) notInFuture(data.date, "Count date");
  const seen = new Set<string>();
  lines.forEach((l, i) => {
    nonNegative(l.countedQty, `Counted qty on line ${i + 1}`);
    if (l.countedQty === undefined || l.countedQty === null || (l.countedQty as unknown) === "") {
      invalid(`Enter the counted qty on line ${i + 1}.`);
    }
    const key = String(l.variantId);
    if (seen.has(key)) invalid("Each item can appear only once in a count.");
    seen.add(key);
  });
  await assertInTenant(WarehouseModel, data.warehouseId, scope, "Warehouse");
  await assertAllInTenant(VariantModel, lines.map((l) => l.variantId), scope, "Product variant");

  const date = toDateOnly(data.date || new Date());
  const reason = `Stock count — ${notes}`;
  const results: StockCountLineResult[] = [];
  let totalLoss = 0;
  let totalGain = 0;

  for (const line of lines) {
    const variant = await VariantModel.findById(line.variantId).select("variantName sku costPrice").lean();
    const level = await StockLevelModel.findOne({
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      warehouseId: data.warehouseId,
      variantId: line.variantId,
    })
      .select("qty")
      .lean();
    const systemQty = round3(Number(level?.qty) || 0);
    const countedQty = round3(Number(line.countedQty) || 0);
    const difference = round3(countedQty - systemQty);
    const unitCost = Number(variant?.costPrice) || 0;
    const value = round2(Math.abs(difference) * unitCost);

    if (difference < 0) {
      await adjustStock(scope, line.variantId, data.warehouseId, "subtract", -difference, reason, actor);
      await consumeFefoBatches(scope, line.variantId, data.warehouseId, -difference);
      totalLoss += value;
    } else if (difference > 0) {
      await adjustStock(scope, line.variantId, data.warehouseId, "add", difference, reason, actor);
      await addStockBatch(
        {
          variantId: line.variantId,
          warehouseId: data.warehouseId,
          qty: difference,
          unitCost,
          sourceType: "Stock Count",
          sourceRef: notes.slice(0, 60),
        },
        scope
      );
      totalGain += value;
    }

    results.push({
      variantId: String(line.variantId),
      variantName: variant?.variantName || null,
      sku: variant?.sku || null,
      systemQty,
      countedQty,
      difference,
      unitCost,
      value,
    });
  }

  totalLoss = round2(totalLoss);
  totalGain = round2(totalGain);
  if (totalLoss > 0 || totalGain > 0) {
    const inventory = await ensureInventory(scope, actor);
    const journalLines: { accountId: string; debit: number; credit: number }[] = [];
    if (totalLoss > 0) {
      const loss = await ensureInventoryLossExpense(scope, actor);
      journalLines.push(
        { accountId: String(loss._id), debit: totalLoss, credit: 0 },
        { accountId: String(inventory._id), debit: 0, credit: totalLoss }
      );
    }
    if (totalGain > 0) {
      const gain = await ensureInventoryCountGain(scope, actor);
      journalLines.push(
        { accountId: String(inventory._id), debit: totalGain, credit: 0 },
        { accountId: String(gain._id), debit: 0, credit: totalGain }
      );
    }
    await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date,
      memo: reason,
      lines: journalLines,
    });
  }

  return { lines: results, totalLoss, totalGain };
};

// Stock, batches and the journal commit together or not at all.
const postCountTx = (data: StockCountInput, scope: TenantScope, actor: string) =>
  runInTransaction(() => postCount(data, scope, actor));

export { postCountTx as postCount };
