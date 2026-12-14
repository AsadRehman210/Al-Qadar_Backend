import mongoose from "mongoose";
import { SaleInvoiceModel } from "../../model/sales/sale-invoice-model";
import { StockLevelModel } from "../../model/warehouse/stock-level-model";

// Stock reservation for sale invoices.
//
// A sale invoice that is still Pending or In Transit (stock not yet taken
// out) holds its quantities: nothing else may use them. Reservations are not
// stored anywhere — they are always worked out from the open invoices, so
// they can never drift: Delivered takes the stock (reservation becomes the
// real movement), Cancel or delete simply stop counting.
//
// Every place that takes stock out (sale invoice create/edit/deliver, stock
// issue, stock transfer, production) checks against
//   available = on hand − reserved by open invoices (minus the invoice being
//               edited/delivered itself).

const OPEN_STATUSES = ["Pending", "InTransit"];

type Scope = { adminId?: unknown; merchantId?: unknown };

const toOid = (id: unknown): mongoose.Types.ObjectId | null => {
  if (id == null || id === "") return null;
  const s = String(id);
  return mongoose.Types.ObjectId.isValid(s) ? new mongoose.Types.ObjectId(s) : null;
};

// Only the tenant keys the caller actually has: a merchant's list filter is
// { merchantId } alone, a TenantScope always carries both (null included).
const tenantMatch = (scope: Scope): Record<string, unknown> => {
  const m: Record<string, unknown> = {};
  if ("adminId" in scope) m.adminId = toOid(scope.adminId);
  if ("merchantId" in scope) m.merchantId = toOid(scope.merchantId);
  return m;
};

const openInvoiceMatch = (scope: Scope, excludeInvoiceId?: string | null): Record<string, unknown> => ({
  ...tenantMatch(scope),
  deliveryStatus: { $in: OPEN_STATUSES },
  stockApplied: { $ne: true },
  ...(excludeInvoiceId && toOid(excludeInvoiceId) ? { _id: { $ne: toOid(excludeInvoiceId) } } : {}),
});

/** Reserved qty per variant in one warehouse. */
export const getReservedMapForWarehouse = async (
  scope: Scope,
  warehouseId: string,
  excludeInvoiceId?: string | null
): Promise<Map<string, number>> => {
  const wh = toOid(warehouseId);
  const map = new Map<string, number>();
  if (!wh) return map;
  const rows = await SaleInvoiceModel.aggregate([
    { $match: { ...openInvoiceMatch(scope, excludeInvoiceId), warehouseId: wh } },
    { $unwind: "$products" },
    { $group: { _id: "$products.variantId", qty: { $sum: "$products.qty" } } },
  ]);
  for (const r of rows) map.set(String(r._id), Number(r.qty) || 0);
  return map;
};

/** Reserved qty per batch (only lines that pin a batch). */
export const getReservedByBatch = async (
  scope: Scope,
  batchIds: string[],
  excludeInvoiceId?: string | null
): Promise<Map<string, number>> => {
  const ids = batchIds.map(toOid).filter(Boolean) as mongoose.Types.ObjectId[];
  const map = new Map<string, number>();
  if (!ids.length) return map;
  const rows = await SaleInvoiceModel.aggregate([
    { $match: { ...openInvoiceMatch(scope, excludeInvoiceId), "products.batchId": { $in: ids } } },
    { $unwind: "$products" },
    { $match: { "products.batchId": { $in: ids } } },
    { $group: { _id: "$products.batchId", qty: { $sum: "$products.qty" } } },
  ]);
  for (const r of rows) map.set(String(r._id), Number(r.qty) || 0);
  return map;
};

/** On-hand minus reserved, per variant, for one warehouse (never below 0). */
export const getAvailableMapForWarehouse = async (
  scope: Scope,
  warehouseId: string,
  excludeInvoiceId?: string | null
): Promise<Map<string, number>> => {
  const rows = await StockLevelModel.find({
    ...tenantMatch(scope),
    warehouseId: toOid(warehouseId),
    qty: { $gt: 0 },
  }).lean();
  const reserved = await getReservedMapForWarehouse(scope, warehouseId, excludeInvoiceId);
  const map = new Map<string, number>();
  for (const row of rows) {
    const id = String(row.variantId);
    map.set(id, Math.max(0, round3((row.qty || 0) - (reserved.get(id) || 0))));
  }
  return map;
};

/** A batch's remainingQty minus what open invoices have reserved on it. */
export const getAvailableByBatch = async (
  scope: Scope,
  batches: { _id: unknown; remainingQty?: number | null }[],
  excludeInvoiceId?: string | null
): Promise<Map<string, number>> => {
  const reserved = await getReservedByBatch(scope, batches.map((b) => String(b._id)), excludeInvoiceId);
  const map = new Map<string, number>();
  for (const b of batches) {
    const id = String(b._id);
    map.set(id, Math.max(0, round3((Number(b.remainingQty) || 0) - (reserved.get(id) || 0))));
  }
  return map;
};

/**
 * Touch the stock rows a reservation depends on. Inside a transaction this
 * makes two invoices reserving the same stock at the same moment collide
 * (write conflict → retried with fresh numbers), so they can't both take the
 * last units. Stock movements already write these rows, so they collide too.
 */
export const lockStockRows = async (scope: Scope, warehouseId: string, variantIds: string[]): Promise<void> => {
  const ids = variantIds.map(toOid).filter(Boolean) as mongoose.Types.ObjectId[];
  if (!ids.length || !toOid(warehouseId)) return;
  await StockLevelModel.updateMany(
    {
      ...tenantMatch(scope),
      warehouseId: toOid(warehouseId),
      variantId: { $in: ids },
    },
    { $inc: { reserveVersion: 1 } },
    { timestamps: false }
  );
};

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Reserved qty per "variantId|warehouseId" for the given variants (for the
 * Stock list's Reserved / Available columns). `match` is an aggregate-ready
 * tenant filter (ObjectIds).
 */
export const getReservedByVariantWarehouse = async (
  match: Record<string, unknown>,
  variantIds: unknown[],
  warehouseId?: string | null
): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  if (!variantIds.length) return map;
  const rows = await SaleInvoiceModel.aggregate([
    {
      $match: {
        ...match,
        deliveryStatus: { $in: OPEN_STATUSES },
        stockApplied: { $ne: true },
        ...(warehouseId && toOid(warehouseId) ? { warehouseId: toOid(warehouseId) } : {}),
      },
    },
    { $unwind: "$products" },
    { $match: { "products.variantId": { $in: variantIds } } },
    { $group: { _id: { v: "$products.variantId", w: "$warehouseId" }, qty: { $sum: "$products.qty" } } },
  ]);
  for (const r of rows) map.set(`${String(r._id.v)}|${String(r._id.w)}`, Number(r.qty) || 0);
  return map;
};
