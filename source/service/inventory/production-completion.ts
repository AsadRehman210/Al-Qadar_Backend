import { inTransaction } from "../../utility/helper/transaction";
import { claimTransition,releaseTransition } from "../../utility/helper/state-transition";
import { ProductionOrderModel } from "../../model/inventory/production-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/inventory/production-mapper";
import { adjustStock,getStockByVariant } from "../warehouse/stock-level-service";
import { getAvailableByBatch } from "../sales/stock-reservation";
import { consumeBatch,addStockBatch } from "./stock-batch-service";
import { consume as consumeQuarantineLot,get as getQuarantineLot } from "./quarantine-lot-service";
import { updateCostWeightedAverage } from "./variant-service";
import { toDateOnly } from "../../utility/helper/date-only";
import { createJournalEntry } from "../finance/journal-service";
import {
ensureInventory,ensureCostOfGoodsSold,
ensureAppliedProductionOverhead
} from "../../utility/helper/finance-accounts";
import { ProductionResult,findRawShortages,populateAll,resolveOutputLines,resolveRawLines } from "./production-shared";

interface FefoTake {
  variantId: string;
  warehouseId: string;
  batchId: string;
  qty: number;
  unitCost: number;
  expiryDate: Date | null;
}

// The production date the user entered is the day the cost is booked — not
// the day someone pressed Complete. A date in the future is never booked ahead.
const productionBookDate = (order: any): Date => {
  const today = toDateOnly(new Date());
  const day = order.completedDate ? toDateOnly(order.completedDate) : today;
  return day.getTime() > today.getTime() ? today : day;
};

// Earliest expiry first, skipping what open sale invoices have reserved on a
// batch (an invoice that picked a batch must still find it at delivery).
const consumeFefo = async (
  scope: TenantScope,
  variantId: string,
  warehouseId: string,
  qty: number
): Promise<FefoTake[]> => {
  // Expired batches are never fed into production — they stay on hand for a
  // write-off (Stock Issue "Expired"). Unexpired first, then no-expiry batches.
  const today = toDateOnly(new Date());
  const batches = await StockBatchModel.find({
    variantId,
    warehouseId,
    remainingQty: { $gt: 0 },
    $or: [{ expiryDate: null }, { expiryDate: { $gte: today } }],
  })
    .sort({ expiryDate: 1 })
    .lean();
  const free = await getAvailableByBatch(scope, batches);
  const taken: FefoTake[] = [];
  let remaining = qty;
  for (const batch of batches) {
    if (remaining <= 0) break;
    const take = Math.min(free.get(String(batch._id)) || 0, remaining);
    if (take <= 0) continue;
    await consumeBatch(String(batch._id), take);
    taken.push({
      variantId,
      warehouseId,
      batchId: String(batch._id),
      qty: take,
      unitCost: Number(batch.unitCost) || 0,
      expiryDate: batch.expiryDate || null,
    });
    remaining -= take;
  }
  return taken;
};

/**
 * Status is flipped first with one conditional update, so two clicks (or two
 * tabs) can't both consume raw stock and post the journals. If anything after
 * the claim fails outside a transaction, the status is put back.
 */
export const complete = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string
): Promise<ProductionResult> => {
  const current = await ProductionOrderModel.findOne({ _id: id, ...filter }).select("status").lean();
  if (!current) return { errorCode: "not_found", result: null };
  const previousStatus = String(current.status || "Draft");
  if (!["Draft", "InProgress"].includes(previousStatus)) {
    return { errorCode: "invalid_status", result: null };
  }
  const claim = await claimTransition<any>(ProductionOrderModel, { _id: id, ...filter }, [previousStatus], {
    status: "Completed",
    finishedAt: new Date(),
  });
  if (!claim.ok) {
    return { errorCode: claim.reason === "not_found" ? "not_found" : "invalid_status", result: null };
  }
  let result: ProductionResult | null = null;
  try {
    result = await completeClaimed(claim.doc, actor);
    return result;
  } finally {
    if ((!result || result.errorCode !== "success") && !inTransaction()) {
      await releaseTransition(ProductionOrderModel, claim.doc._id, { status: previousStatus, finishedAt: null });
    }
  }
};

const completeClaimed = async (order: any, actor: string): Promise<ProductionResult> => {
  const scope: TenantScope = {
    adminId: order.adminId ? String(order.adminId) : null,
    merchantId: order.merchantId ? String(order.merchantId) : null,
  };

  const rawLines = resolveRawLines(order);
  const outputLines = resolveOutputLines(order);

  const shortages = await findRawShortages(scope, rawLines);
  if (shortages.length) {
    return { errorCode: "insufficient_stock", result: null, shortages };
  }

  if (order.quarantineLotId) {
    const take = Number(order.quarantineQty || order.outputQuantity) || 0;
    const consumed = await consumeQuarantineLot(String(order.quarantineLotId), take, String(order._id), {
      adminId: scope.adminId,
      merchantId: scope.merchantId,
    });
    if (consumed.errorCode === "not_found") {
      return { errorCode: "lot_not_found", result: null };
    }
    if (consumed.errorCode !== "success") {
      return { errorCode: "insufficient_quarantine", result: null };
    }
  }

  let totalRawCost = 0;
  const consumedBatches: FefoTake[] = [];

  for (const line of rawLines) {
    const variant = await VariantModel.findById(line.variantId).lean();
    const consumedQty = line.quantity;
    const warehouseId = line.warehouseId;

    await adjustStock(
      scope,
      line.variantId,
      warehouseId,
      "subtract",
      consumedQty,
      `Production ${order.orderNumber} — raw material consumed`,
      actor
    );
    const taken = await consumeFefo(scope, line.variantId, warehouseId, consumedQty);
    consumedBatches.push(...taken);
    const takenQty = taken.reduce((s, t) => s + t.qty, 0);
    const takenCost = taken.reduce((s, t) => s + t.qty * t.unitCost, 0);
    totalRawCost += takenCost + Math.max(0, consumedQty - takenQty) * (variant?.costPrice || 0);
  }

  // Not-for-sale lot being renewed — its held cost must enter the finished batch cost.
  if (order.quarantineLotId) {
    const take = Number(order.quarantineQty || order.outputQuantity) || 0;
    let unit = Number(order.quarantineCostPrice);
    if (!Number.isFinite(unit) || unit < 0) {
      const lot = await getQuarantineLot(String(order.quarantineLotId), {
        adminId: scope.adminId,
        merchantId: scope.merchantId,
      });
      unit = Number(lot?.costPrice) || 0;
      order.quarantineCostPrice = unit;
    }
    totalRawCost += take * unit;
  }

  const otherCostTotal = (order.otherCostLines || []).reduce((sum: number, l: any) => sum + (Number(l.amount) || 0), 0);
  const outputQty = outputLines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  const unitCostThisBatch = outputQty > 0 ? (totalRawCost + otherCostTotal) / outputQty : 0;

  const existingQty = await getStockByVariant(scope, String(order.outputVariantId));
  await updateCostWeightedAverage(
    String(order.outputVariantId),
    existingQty,
    outputQty,
    unitCostThisBatch
  );

  const savedOutputLines: any[] = [];
  let firstBatchId: string | null = null;
  for (const line of outputLines) {
    const qty = Number(line.quantity) || 0;
    if (qty <= 0) continue;
    await adjustStock(
      scope,
      String(order.outputVariantId),
      line.warehouseId,
      "add",
      qty,
      `Production ${order.orderNumber} — output produced`,
      actor
    );
    const createdBatch = await addStockBatch(
      {
        variantId: String(order.outputVariantId),
        warehouseId: line.warehouseId,
        qty,
        unitCost: unitCostThisBatch,
        expiryDate: line.expiryDate ? String(line.expiryDate) : undefined,
        sourceType: "Production",
        sourceRef: order.orderNumber || undefined,
      },
      scope
    );
    if (!firstBatchId) firstBatchId = createdBatch.id;
    savedOutputLines.push({
      warehouseId: line.warehouseId,
      quantity: qty,
      expiryDate: line.expiryDate || null,
      batchId: createdBatch.id,
    });
  }

  order.consumedBatches = consumedBatches;
  order.outputLines = savedOutputLines;
  order.outputBatchId = firstBatchId;
  order.outputQuantity = outputQty;
  order.outputWarehouseId = (savedOutputLines[0]?.warehouseId || order.outputWarehouseId);
  order.outputExpiryDate = savedOutputLines[0]?.expiryDate || order.outputExpiryDate;

  // Labor & overhead absorbed into stock: Dr Inventory / Cr Applied Production
  // Overhead (not Accounts Payable — there is no supplier bill behind it).
  order.overheadAccountCode = "2170";
  if (otherCostTotal > 0) {
    const inventoryAccount = await ensureInventory(scope, actor);
    const overheadAccount = await ensureAppliedProductionOverhead(scope, actor);
    await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: productionBookDate(order),
      memo: `Production ${order.orderNumber} — labor & overhead`,
      lines: [
        { accountId: String(inventoryAccount._id), debit: otherCostTotal, credit: 0 },
        { accountId: String(overheadAccount._id), debit: 0, credit: otherCostTotal },
      ],
    });
  }

  // The quarantined lot's cost was written to COGS when the goods came back
  // on a credit note. Renewing it puts that cost back on the shelf, so the
  // ledger has to move it too: Dr Inventory / Cr COGS.
  const quarantineCost = order.quarantineLotId
    ? (Number(order.quarantineQty || order.outputQuantity) || 0) * (Number(order.quarantineCostPrice) || 0)
    : 0;
  if (quarantineCost > 0) {
    const inventoryAccount = await ensureInventory(scope, actor);
    const cogsAccount = await ensureCostOfGoodsSold(scope, actor);
    await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: productionBookDate(order),
      memo: `Production ${order.orderNumber} — quarantined stock renewed`,
      lines: [
        { accountId: String(inventoryAccount._id), debit: quarantineCost, credit: 0 },
        { accountId: String(cogsAccount._id), debit: 0, credit: quarantineCost },
      ],
    });
  }

  order.status = "Completed";
  order.finishedAt = new Date();
  order.totalRawCost = totalRawCost;
  order.totalOtherCost = otherCostTotal;
  order.totalCost = totalRawCost + otherCostTotal;
  order.unitCost = unitCostThisBatch;
  await order.save();
  await populateAll(order);

  return { errorCode: "success", result: mapDbToDto(order) };
};
