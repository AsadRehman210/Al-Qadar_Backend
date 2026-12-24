import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { productionOrderDto } from "../../utility/dtos/inventory/production-dto";
import { getAvailableMapForWarehouse } from "../sales/stock-reservation";
import { toDateOnly } from "../../utility/helper/date-only";

export const POPULATE: [string, string][] = [
  ["outputVariantId", "variantName sku"],
  ["warehouseId", "name"],
  ["outputWarehouseId", "name"],
  ["rawLines.variantId", "variantName sku costPrice"],
  ["rawLines.warehouseId", "name"],
  ["outputLines.warehouseId", "name"],
  ["consumedBatches.variantId", "variantName sku"],
  ["consumedBatches.warehouseId", "name"],
  ["quarantineLotId", "lotNumber remainingQty"],
];

export const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) {
    await doc.populate(field, select);
  }
  return doc;
};

export interface ProductionShortage {
  variantId: string;
  warehouseId: string;
  available: number;
  requested: number;
}

export interface ProductionResult {
  errorCode:
    | "success"
    | "not_found"
    | "invalid_status"
    | "variant_not_found"
    | "warehouse_not_found"
    | "insufficient_stock"
    | "lot_not_found"
    | "insufficient_quarantine"
    | "warehouse_mismatch"
    | "output_consumed"
    | "invalid";
  result: productionOrderDto | null;
  shortages?: ProductionShortage[];
}

/** Group requested qty by variant+warehouse and compare against each warehouse's stock map. */
export const findRawShortages = async (
  scope: TenantScope,
  rawLines: { variantId?: unknown; warehouseId?: unknown; quantity?: number }[],
  fallbackWarehouseId?: string | null
): Promise<ProductionShortage[]> => {
  const requestedByKey = new Map<string, { variantId: string; warehouseId: string; requested: number }>();
  for (const line of rawLines || []) {
    if (!line?.variantId) continue;
    const warehouseId = String(line.warehouseId || fallbackWarehouseId || "");
    if (!warehouseId) continue;
    const qty = Number(line.quantity) || 0;
    const variantId = String(line.variantId);
    const key = `${variantId}|${warehouseId}`;
    const prev = requestedByKey.get(key);
    if (prev) prev.requested += qty;
    else requestedByKey.set(key, { variantId, warehouseId, requested: qty });
  }
  if (!requestedByKey.size) return [];

  const byWarehouse = new Map<string, Map<string, number>>();
  for (const { warehouseId } of requestedByKey.values()) {
    if (byWarehouse.has(warehouseId)) continue;
    byWarehouse.set(
      warehouseId,
      // Stock held by open sale invoices is not available to production.
      await getAvailableMapForWarehouse(scope, warehouseId)
    );
  }

  // Expired batches are not usable raw material (consumeFefo skips them).
  const today = toDateOnly(new Date());
  const expiredByKey = new Map<string, number>();
  for (const { variantId, warehouseId } of requestedByKey.values()) {
    const expired = await StockBatchModel.find({
      variantId,
      warehouseId,
      remainingQty: { $gt: 0 },
      expiryDate: { $ne: null, $lt: today },
    })
      .select("remainingQty")
      .lean();
    expiredByKey.set(`${variantId}|${warehouseId}`, expired.reduce((s, b) => s + (Number(b.remainingQty) || 0), 0));
  }

  const shortages: ProductionShortage[] = [];
  for (const { variantId, warehouseId, requested } of requestedByKey.values()) {
    const available = Math.max(
      0,
      (byWarehouse.get(warehouseId)?.get(variantId) || 0) - (expiredByKey.get(`${variantId}|${warehouseId}`) || 0)
    );
    if (requested > available) {
      shortages.push({ variantId, warehouseId, available, requested });
    }
  }
  return shortages;
};

export const resolveOutputLines = (order: any): { warehouseId: string; quantity: number; expiryDate?: Date | null; batchId?: any }[] => {
  if (order.outputLines?.length) {
    return order.outputLines.map((l: any) => ({
      warehouseId: String(l.warehouseId),
      quantity: Number(l.quantity) || 0,
      expiryDate: l.expiryDate || null,
      batchId: l.batchId || null,
    }));
  }
  return [
    {
      warehouseId: String(order.outputWarehouseId || order.warehouseId),
      quantity: Number(order.actualOutputQuantity ?? order.outputQuantity) || 0,
      expiryDate: order.outputExpiryDate || null,
      batchId: order.outputBatchId || null,
    },
  ];
};

export const resolveRawLines = (order: any): { variantId: string; warehouseId: string; quantity: number; costPrice?: number }[] =>
  (order.rawLines || []).map((l: any) => ({
    variantId: String(l.variantId),
    warehouseId: String(l.warehouseId || order.warehouseId),
    quantity: Number(l.quantity) || 0,
    costPrice: l.costPrice,
  }));
