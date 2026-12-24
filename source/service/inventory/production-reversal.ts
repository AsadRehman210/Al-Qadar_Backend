import { inTransaction } from "../../utility/helper/transaction";
import { claimTransition,releaseTransition } from "../../utility/helper/state-transition";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { ProductionOrderModel } from "../../model/inventory/production-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/inventory/production-mapper";
import { adjustStock,getStockByVariant } from "../warehouse/stock-level-service";
import { getAvailableByBatch,getAvailableMapForWarehouse } from "../sales/stock-reservation";
import { consumeBatch,releaseBatch } from "./stock-batch-service";
import { restore as restoreQuarantineLot } from "./quarantine-lot-service";
import { reverseCostWeightedAverage } from "./variant-service";
import { toDateOnly } from "../../utility/helper/date-only";
import { createJournalEntry,withReason } from "../finance/journal-service";
import {
ensureInventory,
ensureAccountsPayable,
ensureCostOfGoodsSold,
ensureAppliedProductionOverhead,
} from "../../utility/helper/finance-accounts";
import { ProductionResult,populateAll,resolveOutputLines,resolveRawLines } from "./production-shared";

// Accounts by code for the tenant (overhead credit must mirror on reverse).
const accountByCode = async (scope: TenantScope, code: string, actor: string) => {
  if (code === "2170") return ensureAppliedProductionOverhead(scope, actor);
  if (code === "2000") return ensureAccountsPayable(scope, actor);
  const acc = await ChartOfAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, code });
  return acc || ensureAccountsPayable(scope, actor);
};

const qtyClose = (a: unknown, b: unknown) =>
  Math.round((Number(a) || 0) * 1000) === Math.round((Number(b) || 0) * 1000);

export const reverse = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<ProductionResult> => {
  const claim = await claimTransition<any>(ProductionOrderModel, { _id: id, ...filter }, ["Completed"], {
    status: "Reversed",
    reversalReason: reason,
  });
  if (!claim.ok) {
    return { errorCode: claim.reason === "not_found" ? "not_found" : "invalid_status", result: null };
  }
  let result: ProductionResult | null = null;
  try {
    result = await reverseClaimed(claim.doc, filter, actor, reason);
    return result;
  } finally {
    if ((!result || result.errorCode !== "success") && !inTransaction()) {
      await releaseTransition(ProductionOrderModel, claim.doc._id, { status: "Completed", reversalReason: null });
    }
  }
};

const reverseClaimed = async (
  order: any,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<ProductionResult> => {
  const scope: TenantScope = {
    adminId: order.adminId ? String(order.adminId) : null,
    merchantId: order.merchantId ? String(order.merchantId) : null,
  };

  const outputLines = resolveOutputLines(order);
  const rawLines = resolveRawLines(order);
  const producedQty = outputLines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);

  // Every finished batch must still be fully on hand.
  for (const line of outputLines) {
    const qty = Number(line.quantity) || 0;
    if (qty <= 0) continue;
    let outputBatch = line.batchId ? await StockBatchModel.findById(line.batchId) : null;
    if (!outputBatch && order.orderNumber) {
      outputBatch = await StockBatchModel.findOne({
        adminId: scope.adminId,
        merchantId: scope.merchantId,
        variantId: order.outputVariantId,
        warehouseId: line.warehouseId,
        sourceType: "Production",
        sourceRef: order.orderNumber,
      });
    }
    const remaining = outputBatch
      ? (await getAvailableByBatch(scope, [outputBatch])).get(String(outputBatch._id)) || 0
      : 0;
    if (!qtyClose(remaining, qty)) {
      return { errorCode: "output_consumed", result: null };
    }

    // Output already promised to an open sale invoice can't be un-produced.
    const stockMap = await getAvailableMapForWarehouse(scope, line.warehouseId);
    const available = stockMap.get(String(order.outputVariantId)) || 0;
    if (available + 0.0001 < qty) {
      return { errorCode: "output_consumed", result: null };
    }
  }

  if (producedQty > 0) {
    // Weighted-average reverse once for the whole produced qty (same unit cost across lines).
    const firstBatchId = outputLines.find((l) => l.batchId)?.batchId || order.outputBatchId;
    const firstBatch = firstBatchId ? await StockBatchModel.findById(firstBatchId) : null;
    const existingQty = await getStockByVariant(scope, String(order.outputVariantId));
    await reverseCostWeightedAverage(
      String(order.outputVariantId),
      existingQty,
      producedQty,
      Number(firstBatch?.unitCost) || 0
    );

    for (const line of outputLines) {
      const qty = Number(line.quantity) || 0;
      if (qty <= 0) continue;
      await adjustStock(
        scope,
        String(order.outputVariantId),
        line.warehouseId,
        "subtract",
        qty,
        `Production ${order.orderNumber} — reverse output`,
        actor
      );
      let outputBatch = line.batchId ? await StockBatchModel.findById(line.batchId) : null;
      if (!outputBatch && order.orderNumber) {
        outputBatch = await StockBatchModel.findOne({
          adminId: scope.adminId,
          merchantId: scope.merchantId,
          variantId: order.outputVariantId,
          warehouseId: line.warehouseId,
          sourceType: "Production",
          sourceRef: order.orderNumber,
        });
      }
      if (outputBatch) {
        await consumeBatch(String(outputBatch._id), qty);
      }
    }
  }

  for (const line of rawLines) {
    const qty = Number(line.quantity) || 0;
    if (qty <= 0) continue;
    await adjustStock(
      scope,
      line.variantId,
      line.warehouseId,
      "add",
      qty,
      `Production ${order.orderNumber} — reverse raw material`,
      actor
    );
  }
  for (const taken of order.consumedBatches || []) {
    if (!taken.batchId) continue;
    await releaseBatch(String(taken.batchId), Number(taken.qty) || 0);
  }

  if (order.quarantineLotId && order.quarantineQty) {
    await restoreQuarantineLot(String(order.quarantineLotId), Number(order.quarantineQty) || 0, filter);
  }

  const otherCostTotal = (order.otherCostLines || []).reduce((sum: number, l: any) => sum + (Number(l.amount) || 0), 0);
  if (otherCostTotal > 0) {
    const inventoryAccount = await ensureInventory(scope, actor);
    // Mirror whatever completion credited (orders completed before 2170 used AP).
    const overheadAccount = await accountByCode(scope, String(order.overheadAccountCode || "2000"), actor);
    await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: toDateOnly(new Date()),
      memo: withReason(`Production ${order.orderNumber} — reverse labor & overhead`, reason),
      reversalReason: reason,
      lines: [
        { accountId: String(overheadAccount._id), debit: otherCostTotal, credit: 0 },
        { accountId: String(inventoryAccount._id), debit: 0, credit: otherCostTotal },
      ],
    });
  }

  // Undo the quarantine renewal entry — only orders completed after it was
  // introduced posted one (they carry overheadAccountCode).
  const quarantineCost =
    order.quarantineLotId && order.overheadAccountCode
      ? (Number(order.quarantineQty || order.outputQuantity) || 0) * (Number(order.quarantineCostPrice) || 0)
      : 0;
  if (quarantineCost > 0) {
    const inventoryAccount = await ensureInventory(scope, actor);
    const cogsAccount = await ensureCostOfGoodsSold(scope, actor);
    await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: toDateOnly(new Date()),
      memo: withReason(`Production ${order.orderNumber} — reverse quarantined stock renewal`, reason),
      reversalReason: reason,
      lines: [
        { accountId: String(cogsAccount._id), debit: quarantineCost, credit: 0 },
        { accountId: String(inventoryAccount._id), debit: 0, credit: quarantineCost },
      ],
    });
  }

  order.status = "Reversed";
  order.reversalReason = reason;
  await order.save();
  await populateAll(order);
  return { errorCode: "success", result: mapDbToDto(order) };
};
