import { invalid } from "../../utility/helper/input-guard";
import mongoose from "mongoose";
import { StockLevelModel } from "../../model/warehouse/stock-level-model";
import { StockAdjustmentModel, StockAdjustmentType } from "../../model/warehouse/stock-adjustment-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { ProductModel } from "../../model/inventory/product-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { getReservedByVariantWarehouse } from "../sales/stock-reservation";

export interface StockRow {
  variantId: string;
  variantName: string | null;
  sku: string | null;
  productId: string | null;
  productName: string | null;
  productType: string | null;
  totalQty: number;
  // Held by open (Pending / In Transit) sale invoices; available = total − reserved.
  reservedQty: number;
  availableQty: number;
  minQty: number;
  status?: "in_stock" | "low_stock" | "out_of_stock";
  unit: string | null;
  productStatus: string | null;
  // Value at cost: batches at their own cost, stock without a batch at the
  // item's average cost (the same costs sales and counts book COGS at).
  unitCost: number;
  stockValue: number;
  batchCount: number;
  byWarehouse: {
    warehouseId: string;
    warehouseName: string | null;
    qty: number;
    reservedQty: number;
    availableQty: number;
    minQty: number;
    stockValue: number;
  }[];
}

/**
 * The one function that ever mutates StockLevel. Every stock-moving action
 * in the system — Production complete, Sale delivery, Purchase receive,
 * Credit/Debit Note reversal, Stock Transfer approve, Stock Issue create —
 * funnels through here. Also writes one StockAdjustment audit row per call,
 * so "why does this warehouse hold this much" is always traceable via `reason`.
 */
const toOid = (id: string | null | undefined): mongoose.Types.ObjectId | null => {
  if (!id) return null;
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const oid = new mongoose.Types.ObjectId(id);
  return String(oid) === String(id) ? oid : null;
};

const adjustStock = async (
  scope: TenantScope,
  variantId: string,
  warehouseId: string,
  type: StockAdjustmentType,
  qty: number,
  reason: string,
  actor: string | null
): Promise<number> => {
  const amount = Math.max(0, Number(qty) || 0);
  const adminId = toOid(scope.adminId);
  const merchantId = toOid(scope.merchantId);
  const warehouseOid = toOid(warehouseId);
  const variantOid = toOid(variantId);
  if (!warehouseOid || !variantOid) {
    throw new Error("adjustStock requires a valid warehouseId and variantId");
  }

  // Query with ObjectIds — string vs ObjectId mismatch was creating a
  // second StockLevel (qty 0) while the list view kept reading the original.
  const key = { adminId, merchantId, warehouseId: warehouseOid, variantId: variantOid };

  // Each change is one atomic update on the row: two requests moving the
  // same item at once can no longer both read the old qty and overwrite
  // each other (read-modify-write lost one of the movements).
  const upsertOnce = async (update: Record<string, unknown>, returnNew: boolean) => {
    const run = () =>
      StockLevelModel.findOneAndUpdate(key, update, { upsert: true, new: returnNew, setDefaultsOnInsert: false });
    try {
      return await run();
    } catch (err: any) {
      // Two first-time upserts can race on the unique index — the loser retries as an update.
      if (err?.code === 11000) return run();
      throw err;
    }
  };

  let before: number;
  let after: number;
  if (type === "add") {
    const doc = await upsertOnce({ $inc: { qty: amount }, $setOnInsert: { minQty: 0, reserveVersion: 0 } }, true);
    after = Number(doc?.qty) || 0;
    before = after - amount;
  } else if (type === "subtract") {
    // Taking out more than the warehouse holds used to be clamped to 0 in
    // silence — the movement then recorded a qty that never existed and
    // the books (COGS, batches) disagreed with the shelf. Refuse instead;
    // the condition is part of the update, so it holds under concurrency too.
    const doc = await StockLevelModel.findOneAndUpdate(
      { ...key, qty: { $gte: amount - 1e-6 } },
      { $inc: { qty: -amount } },
      { new: true }
    );
    if (!doc) {
      const current = await StockLevelModel.findOne(key).select("qty").lean();
      invalid(`Cannot remove ${amount}: only ${Number(current?.qty) || 0} in stock in this warehouse.`);
    }
    after = Number(doc!.qty) || 0;
    if (after < 0) {
      // Float dust from the 1e-6 tolerance — never leave a negative row.
      await StockLevelModel.updateOne({ _id: doc!._id, qty: { $lt: 0 } }, { $set: { qty: 0 } });
      after = 0;
    }
    before = after + amount;
  } else {
    // "set"
    const prev = await upsertOnce({ $set: { qty: amount }, $setOnInsert: { minQty: 0, reserveVersion: 0 } }, false);
    before = Number(prev?.qty) || 0;
    after = amount;
  }

  await StockAdjustmentModel.create({
    warehouseId: warehouseOid,
    variantId: variantOid,
    type,
    qty: amount,
    reason,
    balanceBefore: before,
    balanceAfter: after,
    adjustedBy: actor,
    adminId,
    merchantId,
  });

  return after;
};

const setMinStock = async (
  scope: TenantScope,
  variantId: string,
  warehouseId: string,
  minQty: number
): Promise<void> => {
  await StockLevelModel.findOneAndUpdate(
    { adminId: scope.adminId, merchantId: scope.merchantId, warehouseId, variantId },
    { $set: { minQty: Number(minQty) || 0 }, $setOnInsert: { qty: 0 } },
    { upsert: true }
  );
};

// Total physical quantity for a variant, summed across every warehouse.
const getStockByVariant = async (scope: TenantScope, variantId: string): Promise<number> => {
  const rows = await StockLevelModel.find({ adminId: scope.adminId, merchantId: scope.merchantId, variantId }).lean();
  return rows.reduce((sum, r) => sum + (r.qty || 0), 0);
};

// Bulk version of getStockByVariant — one query for a whole page of variants
// instead of N+1, used by Variant's list endpoint so the frontend never has
// to bulk-fetch stock separately and join client-side.
const getStockTotalsByVariantIds = async (
  filter: Record<string, unknown>,
  variantIds: string[]
): Promise<Map<string, number>> => {
  if (!variantIds.length) return new Map();
  const rows = await StockLevelModel.find({ ...filter, variantId: { $in: variantIds } }).lean();
  const totals = new Map<string, number>();
  for (const row of rows) {
    const key = String(row.variantId);
    totals.set(key, (totals.get(key) || 0) + (row.qty || 0));
  }
  return totals;
};

// Every variant with physical stock in one specific warehouse, tenant-scoped
// — a single query that does double duty: the returned key set is exactly
// "which variants are sellable from this warehouse" (Sale Invoice's variant
// picker), and the values are each variant's available qty there (both the
// picker's display and the create/update stock-sufficiency check use this
// same map, so the two can never disagree).
const getStockMapForWarehouse = async (
  filter: Record<string, unknown>,
  warehouseId: string
): Promise<Map<string, number>> => {
  const rows = await StockLevelModel.find({ ...filter, warehouseId, qty: { $gt: 0 } }).lean();
  const map = new Map<string, number>();
  for (const row of rows) map.set(String(row.variantId), row.qty || 0);
  return map;
};

// True if this warehouse still holds any physical stock — used to block deletion.
const hasWarehouseStock = async (scope: TenantScope, warehouseId: string): Promise<boolean> => {
  const found = await StockLevelModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    warehouseId,
    qty: { $gt: 0 },
  }).lean();
  return !!found;
};

// The warehouse currently holding the most of this variant — used as the
// default target for manual adjustments when no warehouse is specified.
const getPrimaryWarehouseForVariant = async (scope: TenantScope, variantId: string): Promise<string | null> => {
  const rows = await StockLevelModel.find({ adminId: scope.adminId, merchantId: scope.merchantId, variantId })
    .sort({ qty: -1 })
    .lean();
  return rows[0] ? String(rows[0].warehouseId) : null;
};

export type StockStatus = "in_stock" | "low_stock" | "out_of_stock";

export interface StockViewOptions {
  search?: string;
  warehouseId?: string;
  variantId?: string;
  status?: StockStatus | string;
  // Inactive products with no stock left are hidden by default — they used
  // to count as SKUs and as "out of stock" forever.
  includeInactive?: boolean;
  page?: number;
  // 0 = every row (exports).
  limit?: number;
}

// At or below the minimum is "low" (the stock alert already reads it that way).
const computeStockStatus = (totalQty: number, lowStockQty: number): StockStatus => {
  if (totalQty <= 0) return "out_of_stock";
  if (lowStockQty > 0 && totalQty <= lowStockQty) return "low_stock";
  return "in_stock";
};

const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;
const pairKey = (variantId: unknown, warehouseId: unknown): string => `${String(variantId)}|${String(warehouseId)}`;

/**
 * Stock value at cost for each variant × warehouse: open batches at their
 * own unit cost, and any quantity not covered by a batch (opening stock,
 * count surplus, ...) at the item's average cost. Sales, issues and counts
 * book COGS the same way, so this follows the Inventory account (1300).
 */
const valueStockLevels = async (
  matchScope: Record<string, unknown>,
  levels: { variantId?: unknown; warehouseId?: unknown; qty?: number | null }[],
  costByVariant: Map<string, number>
): Promise<Map<string, number>> => {
  const result = new Map<string, number>();
  const withQty = levels.filter((l) => (Number(l.qty) || 0) > 0);
  if (!withQty.length) return result;
  const variantIds = [...new Set(withQty.map((l) => String(l.variantId)))].map((id) => new mongoose.Types.ObjectId(id));
  const batches = await StockBatchModel.aggregate([
    { $match: { ...matchScope, variantId: { $in: variantIds }, remainingQty: { $gt: 0 } } },
    {
      $group: {
        _id: { v: "$variantId", w: "$warehouseId" },
        qty: { $sum: "$remainingQty" },
        value: { $sum: { $multiply: ["$remainingQty", { $ifNull: ["$unitCost", 0] }] } },
      },
    },
  ]);
  const batchByPair = new Map(batches.map((b) => [pairKey(b._id.v, b._id.w), { qty: Number(b.qty) || 0, value: Number(b.value) || 0 }]));
  for (const l of withQty) {
    const wid = (l.warehouseId as any)?._id ?? l.warehouseId;
    const key = pairKey(l.variantId, wid);
    const qty = Number(l.qty) || 0;
    const avg = costByVariant.get(String(l.variantId)) || 0;
    const b = batchByPair.get(key);
    let value: number;
    if (!b || b.qty <= 0) value = qty * avg;
    else if (b.qty >= qty) value = b.value * (qty / b.qty);
    else value = b.value + (qty - b.qty) * avg;
    result.set(key, round2(value));
  }
  return result;
};

/** Variant ids whose product is not Active (scope-limited). */
const inactiveProductIds = async (matchScope: Record<string, unknown>): Promise<mongoose.Types.ObjectId[]> => {
  const rows = await ProductModel.find({ ...matchScope, status: { $nin: ["Active", null] } }).select("_id").lean();
  return rows.map((r) => r._id as mongoose.Types.ObjectId);
};

// Variant x total qty x per-warehouse breakdown — the Inventory "Stock" read
// view (§10.2), aggregated from StockLevel (Warehouse's data), joined with
// Variant/Product for display fields. Takes the same scope `filter` object
// buildScopeFilter() already produces for every other list endpoint (can be
// `{}` for a Super Admin viewing everything) — not a strict TenantScope,
// since "both fields null" must mean "no scope restriction", not "match
// nothing".
//
// Status (in_stock/low_stock/out_of_stock) is derived from totalQty summed
// across warehouses, which only exists after joining StockLevel — so unlike
// every other list endpoint, pagination has to happen *after* that join and
// the status filter are applied, not as a Mongo skip/limit on Variant alone.
const getStockView = async (
  filter: Record<string, unknown>,
  options: StockViewOptions = {}
): Promise<{
  totalCount: number;
  result: StockRow[];
  summary: StockSummary;
}> => {
  const page = Math.max(1, options.page || 1);
  const limit = options.limit === 0 ? 0 : Math.max(1, options.limit || 10);
  const startIndex = (page - 1) * limit;
  const matchScope = toAggregateFilter(filter);

  const variantMatch: Record<string, unknown> = { ...matchScope };
  if (options.search && options.search.trim()) {
    Object.assign(variantMatch, buildSearchCondition(options.search, ["variantName", "sku"]));
  }
  if (options.variantId) {
    if (!mongoose.Types.ObjectId.isValid(options.variantId)) return { totalCount: 0, result: [], summary: emptySummary() };
    variantMatch._id = new mongoose.Types.ObjectId(options.variantId);
  }
  if (options.warehouseId && !mongoose.Types.ObjectId.isValid(options.warehouseId)) {
    return { totalCount: 0, result: [], summary: emptySummary() };
  }

  // Light pass over every matching variant: only what status, totals and
  // value need. Names, batches and reservations are loaded for the page only.
  const variants = await VariantModel.find(variantMatch)
    .select("_id productId variantName sku costPrice unit lowStockQty createdAt")
    .sort({ createdAt: -1 })
    .lean();
  if (!variants.length) {
    return { totalCount: 0, result: [], summary: emptySummary() };
  }
  const variantIds = variants.map((v) => v._id);

  const levelMatch: Record<string, unknown> = { ...matchScope, variantId: { $in: variantIds } };
  if (options.warehouseId) levelMatch.warehouseId = new mongoose.Types.ObjectId(options.warehouseId);
  const levels = await StockLevelModel.find(levelMatch).select("variantId warehouseId qty").lean();
  const levelsByVariant = new Map<string, typeof levels>();
  for (const l of levels) {
    const k = String(l.variantId);
    if (!levelsByVariant.has(k)) levelsByVariant.set(k, []);
    levelsByVariant.get(k)!.push(l);
  }
  const costByVariant = new Map(variants.map((v) => [String(v._id), Number(v.costPrice) || 0]));
  const valueByPair = await valueStockLevels(matchScope, levels, costByVariant);
  const inactive = new Set((await inactiveProductIds(matchScope)).map(String));

  type Light = { v: (typeof variants)[number]; totalQty: number; minQty: number; status: StockStatus; value: number; inactive: boolean };
  let light: Light[] = variants.map((v) => {
    const vl = levelsByVariant.get(String(v._id)) || [];
    const totalQty = vl.reduce((sum, l) => sum + (l.qty || 0), 0);
    const minQty = Math.max(0, Number(v.lowStockQty) || 0);
    const value = round2(vl.reduce((sum, l) => sum + (valueByPair.get(pairKey(l.variantId, l.warehouseId)) || 0), 0));
    return { v, totalQty, minQty, status: computeStockStatus(totalQty, minQty), value, inactive: inactive.has(String(v.productId)) };
  });

  if (!options.includeInactive) light = light.filter((r) => !r.inactive || r.totalQty > 0);
  if (options.status) {
    const statuses = String(options.status).split(",").map((s) => s.trim());
    light = light.filter((r) => statuses.includes(r.status));
  }

  // Filter-aware KPI cards — same search/warehouse/status set as the page.
  const summary = summarize(light.map((r) => ({ qty: r.totalQty, status: r.status, value: r.value, unit: r.v.unit || null })));

  const totalCount = light.length;
  const pageRows = limit === 0 ? light : light.slice(startIndex, startIndex + limit);
  if (!pageRows.length) return { totalCount, result: [], summary };

  const pageIds = pageRows.map((r) => r.v._id);
  const products = await ProductModel.find({ _id: { $in: pageRows.map((r) => r.v.productId).filter(Boolean) } })
    .select("productName productType status")
    .lean();
  const productById = new Map(products.map((p) => [String(p._id), p]));
  const pageLevels = await StockLevelModel.find({ ...levelMatch, variantId: { $in: pageIds } })
    .populate("warehouseId", "name")
    .lean();
  const batchCounts = await StockBatchModel.aggregate([
    {
      $match: {
        ...matchScope,
        variantId: { $in: pageIds },
        ...(options.warehouseId ? { warehouseId: new mongoose.Types.ObjectId(options.warehouseId) } : {}),
      },
    },
    { $group: { _id: "$variantId", count: { $sum: 1 } } },
  ]);
  const batchCountByVariant = new Map(batchCounts.map((b) => [String(b._id), b.count as number]));
  const reserved = await getReservedByVariantWarehouse(matchScope, pageIds, options.warehouseId);

  const result: StockRow[] = pageRows.map(({ v, totalQty, minQty, status, value }) => {
    const variantLevels = pageLevels.filter((l) => String(l.variantId) === String(v._id));
    const product = productById.get(String(v.productId)) as any;
    const levelWarehouseId = (l: (typeof variantLevels)[number]) => {
      const wh = l.warehouseId as any;
      return wh && typeof wh === "object" && "_id" in wh ? String(wh._id) : String(wh);
    };
    const reservedAt = (warehouseId: string) => reserved.get(`${String(v._id)}|${warehouseId}`) || 0;
    const reservedQty = variantLevels.reduce((sum, l) => sum + reservedAt(levelWarehouseId(l)), 0);
    const unitCost = Number(v.costPrice) || 0;
    return {
      variantId: String(v._id),
      variantName: v.variantName || null,
      sku: v.sku || null,
      productId: v.productId ? String(v.productId) : null,
      productName: product?.productName || null,
      productType: product?.productType || null,
      productStatus: product?.status || null,
      unit: v.unit || null,
      totalQty,
      reservedQty,
      availableQty: Math.max(0, totalQty - reservedQty),
      minQty,
      status,
      unitCost,
      stockValue: value,
      batchCount: batchCountByVariant.get(String(v._id)) || 0,
      byWarehouse: variantLevels.map((l) => {
        const wh = l.warehouseId as any;
        const whId = levelWarehouseId(l);
        return {
          warehouseId: whId,
          warehouseName: wh && typeof wh === "object" && "name" in wh ? wh.name || null : null,
          qty: l.qty || 0,
          reservedQty: reservedAt(whId),
          availableQty: Math.max(0, (l.qty || 0) - reservedAt(whId)),
          minQty,
          stockValue: valueByPair.get(pairKey(v._id, whId)) || 0,
        };
      }),
    };
  });

  return { totalCount, result, summary };
};

export interface StockSummary {
  totalSkus: number;
  // Kept for old screens; units of different measures don't add up, so
  // the per-unit split below is what reports show.
  totalUnits: number;
  unitsByUom: { unit: string; qty: number }[];
  lowStockCount: number;
  outOfStockCount: number;
  totalValue: number;
}

const emptySummary = (): StockSummary => ({
  totalSkus: 0,
  totalUnits: 0,
  unitsByUom: [],
  lowStockCount: 0,
  outOfStockCount: 0,
  totalValue: 0,
});

const summarize = (rows: { qty: number; status: StockStatus; value: number; unit: string | null }[]): StockSummary => {
  const byUom = new Map<string, number>();
  for (const r of rows) {
    const u = (r.unit || "pcs").trim() || "pcs";
    byUom.set(u, (byUom.get(u) || 0) + (r.qty || 0));
  }
  return {
    totalSkus: rows.length,
    totalUnits: rows.reduce((sum, r) => sum + (r.qty || 0), 0),
    unitsByUom: [...byUom.entries()].map(([unit, qty]) => ({ unit, qty })).sort((a, b) => b.qty - a.qty),
    lowStockCount: rows.filter((r) => r.status === "low_stock").length,
    outOfStockCount: rows.filter((r) => r.status === "out_of_stock").length,
    totalValue: round2(rows.reduce((sum, r) => sum + (r.value || 0), 0)),
  };
};

// Aggregate stat cards (total SKUs, total units, low/out-of-stock counts) —
// computed server-side so the frontend never has to bulk-fetch every row
// just to total them up.
const getStockSummary = async (filter: Record<string, unknown>, warehouseId?: string): Promise<StockSummary> => {
  const view = await getStockView(filter, { warehouseId, page: 1, limit: 1 });
  return view.summary;
};

export interface AdjustmentHistoryOptions {
  variantId?: string;
  warehouseId?: string;
  // Business-day range, already turned into UTC instants by the caller.
  from?: Date;
  to?: Date;
  // "in" = stock added, "out" = stock taken out.
  direction?: "in" | "out";
}

const getAdjustmentHistory = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: AdjustmentHistoryOptions = {}
) => {
  const startIndex = (page - 1) * limit;
  const createdAt: Record<string, Date> = {};
  if (options.from) createdAt.$gte = options.from;
  if (options.to) createdAt.$lt = options.to;
  const query: Record<string, unknown> = {
    ...filter,
    ...(options.variantId ? { variantId: options.variantId } : {}),
    ...(options.warehouseId ? { warehouseId: options.warehouseId } : {}),
    ...(Object.keys(createdAt).length ? { createdAt } : {}),
  };
  if (options.direction === "in") query.$expr = { $gt: ["$balanceAfter", "$balanceBefore"] };
  if (options.direction === "out") query.$expr = { $lt: ["$balanceAfter", "$balanceBefore"] };

  let cursor = StockAdjustmentModel.find(query)
    .populate("warehouseId", "name")
    .populate("variantId", "variantName sku unit costPrice")
    .sort({ createdAt: -1, _id: -1 });
  if (limit > 0) cursor = cursor.skip(startIndex).limit(limit);
  const data = await cursor.lean();
  const count = await StockAdjustmentModel.countDocuments(query);

  return {
    totalCount: count,
    result: data.map((a) => ({
      id: String(a._id),
      warehouseId: a.warehouseId ? String((a.warehouseId as any)._id || a.warehouseId) : null,
      warehouseName: (a.warehouseId as any)?.name || null,
      variantId: a.variantId ? String((a.variantId as any)._id || a.variantId) : null,
      variantName: (a.variantId as any)?.variantName || null,
      sku: (a.variantId as any)?.sku || null,
      unit: (a.variantId as any)?.unit || null,
      type: a.type,
      qty: a.qty,
      // Signed change in this warehouse: + in, − out ("set" counts as its difference).
      change: (Number(a.balanceAfter) || 0) - (Number(a.balanceBefore) || 0),
      // Indicative only: the item's current average cost × change.
      approxValue: round2(((Number(a.balanceAfter) || 0) - (Number(a.balanceBefore) || 0)) * (Number((a.variantId as any)?.costPrice) || 0)),
      adjustedBy: a.adjustedBy ? String(a.adjustedBy) : null,
      reason: a.reason,
      balanceBefore: a.balanceBefore,
      balanceAfter: a.balanceAfter,
      createdAt: a.createdAt,
    })),
  };
};

export {
  adjustStock,
  setMinStock,
  getStockByVariant,
  getStockTotalsByVariantIds,
  getStockMapForWarehouse,
  hasWarehouseStock,
  getPrimaryWarehouseForVariant,
  getStockView,
  getStockSummary,
  getAdjustmentHistory,
  valueStockLevels,
  computeStockStatus,
  pairKey,
  round2,
};
