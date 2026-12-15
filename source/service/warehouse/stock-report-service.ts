import mongoose from "mongoose";
import { StockLevelModel } from "../../model/warehouse/stock-level-model";
import { StockAdjustmentModel } from "../../model/warehouse/stock-adjustment-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { ProductModel } from "../../model/inventory/product-model";
import { CategoryModel } from "../../model/inventory/category-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { getTenantBooks, calendarDayIn } from "../../utility/helper/tenant-books";
import { invalid, validateDateRange } from "../../utility/helper/input-guard";
import { getStockView, valueStockLevels, pairKey, round2 } from "./stock-level-service";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const oid = (id: string): mongoose.Types.ObjectId => new mongoose.Types.ObjectId(id);

const checkWarehouse = (warehouseId?: string): void => {
  if (warehouseId && !mongoose.Types.ObjectId.isValid(warehouseId)) invalid("Invalid warehouse.");
};

/** Offset (ms) of a time zone from UTC at a given instant. */
const tzOffsetMs = (at: Date, timezone: string): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
};

/** The instant a company's calendar day (YYYY-MM-DD) starts. */
export const dayStartInTz = (ymd: string, timezone: string): Date => {
  const guess = new Date(`${ymd}T00:00:00.000Z`);
  const first = new Date(guess.getTime() - tzOffsetMs(guess, timezone));
  // Second pass settles days where the offset changes (daylight saving).
  return new Date(guess.getTime() - tzOffsetMs(first, timezone));
};

const addDays = (ymd: string, days: number): string =>
  new Date(new Date(`${ymd}T00:00:00.000Z`).getTime() + days * MS_PER_DAY).toISOString().slice(0, 10);

/** Today on the company's calendar as a UTC-midnight Date (how calendar dates are stored). */
export const tenantTodayDate = async (filter: Record<string, unknown>): Promise<{ today: Date; ymd: string; timezone: string }> => {
  const { timezone } = await getTenantBooks(filter);
  const ymd = calendarDayIn(new Date(), timezone);
  return { today: new Date(`${ymd}T00:00:00.000Z`), ymd, timezone };
};

const paginate = <T>(rows: T[], page: number, limit: number): T[] =>
  limit === 0 ? rows : rows.slice((page - 1) * limit, (page - 1) * limit + limit);

const productInfo = async (productIds: unknown[]) => {
  const ids = [...new Set(productIds.filter(Boolean).map(String))];
  const products = ids.length
    ? await ProductModel.find({ _id: { $in: ids } }).select("productName categoryId status").lean()
    : [];
  return new Map(products.map((p) => [String(p._id), p]));
};

// ---------------------------------------------------------------------------
// Valuation — what the stock is worth at cost, by item, warehouse and
// category, side by side with the Inventory account (1300) in the books.
// ---------------------------------------------------------------------------

export interface ValuationOptions {
  warehouseId?: string;
  search?: string;
  page: number;
  limit: number;
}

const inventoryGlBalance = async (filter: Record<string, unknown>): Promise<number | null> => {
  const accounts = await ChartOfAccountModel.find({ ...filter, code: "1300" }).select("_id").lean();
  if (!accounts.length) return null;
  const rows = await LedgerLineModel.aggregate([
    { $match: { ...toAggregateFilter(filter), accountId: { $in: accounts.map((a) => a._id) } } },
    { $group: { _id: null, dr: { $sum: "$debit" }, cr: { $sum: "$credit" } } },
  ]);
  return rows.length ? round2(Number(rows[0].dr || 0) - Number(rows[0].cr || 0)) : 0;
};

export const getValuation = async (filter: Record<string, unknown>, options: ValuationOptions) => {
  checkWarehouse(options.warehouseId);
  const matchScope = toAggregateFilter(filter);

  // Item rows: everything that still has stock (inactive products included —
  // their stock is still an asset).
  const view = await getStockView(filter, {
    warehouseId: options.warehouseId,
    search: options.search,
    status: "in_stock,low_stock",
    includeInactive: true,
    page: options.page,
    limit: options.limit,
  });

  // Totals by warehouse / category over every level, not just this page.
  const levels = await StockLevelModel.find({
    ...matchScope,
    qty: { $gt: 0 },
    ...(options.warehouseId ? { warehouseId: oid(options.warehouseId) } : {}),
  })
    .select("variantId warehouseId qty")
    .lean();
  const variants = await VariantModel.find({ _id: { $in: [...new Set(levels.map((l) => String(l.variantId)))] } })
    .select("costPrice productId")
    .lean();
  const variantById = new Map(variants.map((v) => [String(v._id), v]));
  const costByVariant = new Map(variants.map((v) => [String(v._id), Number(v.costPrice) || 0]));
  const valueByPair = await valueStockLevels(matchScope, levels, costByVariant);
  const products = await productInfo(variants.map((v) => v.productId));

  const byWarehouse = new Map<string, { value: number; items: Set<string> }>();
  const byCategory = new Map<string, { value: number; items: Set<string> }>();
  let totalValue = 0;
  for (const l of levels) {
    const value = valueByPair.get(pairKey(l.variantId, l.warehouseId)) || 0;
    totalValue += value;
    const w = String(l.warehouseId);
    if (!byWarehouse.has(w)) byWarehouse.set(w, { value: 0, items: new Set() });
    byWarehouse.get(w)!.value += value;
    byWarehouse.get(w)!.items.add(String(l.variantId));
    const product = products.get(String(variantById.get(String(l.variantId))?.productId));
    const c = product?.categoryId ? String(product.categoryId) : "none";
    if (!byCategory.has(c)) byCategory.set(c, { value: 0, items: new Set() });
    byCategory.get(c)!.value += value;
    byCategory.get(c)!.items.add(String(l.variantId));
  }
  const warehouses = await WarehouseModel.find({ _id: { $in: [...byWarehouse.keys()] } }).select("name code").lean();
  const warehouseById = new Map(warehouses.map((w) => [String(w._id), w]));
  const categories = await CategoryModel.find({ _id: { $in: [...byCategory.keys()].filter((k) => k !== "none") } })
    .select("name")
    .lean();
  const categoryById = new Map(categories.map((c) => [String(c._id), c.name || "—"]));

  totalValue = round2(totalValue);
  // The books only make sense against the whole company's stock.
  const glBalance = options.warehouseId || options.search ? null : await inventoryGlBalance(filter);

  return {
    totalCount: view.totalCount,
    result: view.result,
    summary: {
      totalValue,
      itemCount: new Set(levels.map((l) => String(l.variantId))).size,
      unitsByUom: view.summary.unitsByUom,
      glBalance,
      difference: glBalance === null ? null : round2(glBalance - totalValue),
      byWarehouse: [...byWarehouse.entries()]
        .map(([id, v]) => ({
          warehouseId: id,
          warehouseName: warehouseById.get(id)?.name || "—",
          itemCount: v.items.size,
          value: round2(v.value),
        }))
        .sort((a, b) => b.value - a.value),
      byCategory: [...byCategory.entries()]
        .map(([id, v]) => ({
          categoryId: id === "none" ? null : id,
          categoryName: id === "none" ? null : categoryById.get(id) || "—",
          itemCount: v.items.size,
          value: round2(v.value),
        }))
        .sort((a, b) => b.value - a.value),
    },
  };
};

// ---------------------------------------------------------------------------
// Movement — opening, in, out and closing quantity per item for a period,
// read off the stock audit log every stock change writes.
// ---------------------------------------------------------------------------

export interface MovementOptions {
  fromDate?: string;
  toDate?: string;
  warehouseId?: string;
  search?: string;
  page: number;
  limit: number;
}

export const getMovementReport = async (filter: Record<string, unknown>, options: MovementOptions) => {
  checkWarehouse(options.warehouseId);
  const range = validateDateRange(options.fromDate, options.toDate);
  const { ymd: todayYmd, timezone } = await tenantTodayDate(filter);
  const toYmd = range.toDate || todayYmd;
  const fromYmd = range.fromDate || `${toYmd.slice(0, 7)}-01`;
  if (fromYmd > toYmd) invalid("From date can't be after To date.");
  const from = dayStartInTz(fromYmd, timezone);
  const toExcl = dayStartInTz(addDays(toYmd, 1), timezone);

  const matchScope = toAggregateFilter(filter);
  const base: Record<string, unknown> = { ...matchScope };
  if (options.warehouseId) base.warehouseId = oid(options.warehouseId);

  if (options.search && options.search.trim()) {
    const found = await VariantModel.find({ ...matchScope, ...buildSearchCondition(options.search, ["variantName", "sku"]) })
      .select("_id")
      .lean();
    base.variantId = { $in: found.map((v) => v._id) };
  }

  const before = await StockAdjustmentModel.aggregate([
    { $match: { ...base, createdAt: { $lt: from } } },
    { $sort: { createdAt: 1, _id: 1 } },
    { $group: { _id: { v: "$variantId", w: "$warehouseId" }, balance: { $last: "$balanceAfter" } } },
  ]);
  const during = await StockAdjustmentModel.aggregate([
    { $match: { ...base, createdAt: { $gte: from, $lt: toExcl } } },
    { $sort: { createdAt: 1, _id: 1 } },
    {
      $project: {
        variantId: 1,
        warehouseId: 1,
        balanceBefore: 1,
        balanceAfter: 1,
        diff: { $subtract: [{ $ifNull: ["$balanceAfter", 0] }, { $ifNull: ["$balanceBefore", 0] }] },
      },
    },
    {
      $group: {
        _id: { v: "$variantId", w: "$warehouseId" },
        opening: { $first: "$balanceBefore" },
        closing: { $last: "$balanceAfter" },
        qtyIn: { $sum: { $cond: [{ $gt: ["$diff", 0] }, "$diff", 0] } },
        qtyOut: { $sum: { $cond: [{ $lt: ["$diff", 0] }, { $multiply: ["$diff", -1] }, 0] } },
        moves: { $sum: 1 },
      },
    },
  ]);

  type Acc = { opening: number; qtyIn: number; qtyOut: number; closing: number; moves: number };
  const byVariant = new Map<string, Acc>();
  const add = (variantId: unknown, a: Acc) => {
    const k = String(variantId);
    const cur = byVariant.get(k) || { opening: 0, qtyIn: 0, qtyOut: 0, closing: 0, moves: 0 };
    cur.opening += a.opening;
    cur.qtyIn += a.qtyIn;
    cur.qtyOut += a.qtyOut;
    cur.closing += a.closing;
    cur.moves += a.moves;
    byVariant.set(k, cur);
  };
  const duringKeys = new Set(during.map((d) => pairKey(d._id.v, d._id.w)));
  for (const d of during) {
    add(d._id.v, {
      opening: Number(d.opening) || 0,
      qtyIn: Number(d.qtyIn) || 0,
      qtyOut: Number(d.qtyOut) || 0,
      closing: Number(d.closing) || 0,
      moves: Number(d.moves) || 0,
    });
  }
  for (const b of before) {
    if (duringKeys.has(pairKey(b._id.v, b._id.w))) continue;
    const bal = Number(b.balance) || 0;
    add(b._id.v, { opening: bal, qtyIn: 0, qtyOut: 0, closing: bal, moves: 0 });
  }

  const variants = await VariantModel.find({ _id: { $in: [...byVariant.keys()] } })
    .select("variantName sku unit costPrice productId")
    .lean();
  const products = await productInfo(variants.map((v) => v.productId));

  const rows = variants
    .map((v) => {
      const a = byVariant.get(String(v._id))!;
      const cost = Number(v.costPrice) || 0;
      return {
        variantId: String(v._id),
        sku: v.sku || null,
        variantName: v.variantName || null,
        productName: products.get(String(v.productId))?.productName || null,
        unit: v.unit || null,
        openingQty: round2(a.opening),
        qtyIn: round2(a.qtyIn),
        qtyOut: round2(a.qtyOut),
        closingQty: round2(a.closing),
        movements: a.moves,
        // At today's average cost — the log doesn't keep the cost of each move.
        unitCost: cost,
        closingValue: round2(a.closing * cost),
      };
    })
    .filter((r) => r.movements > 0 || r.openingQty !== 0 || r.closingQty !== 0)
    .sort((a, b) => b.movements - a.movements || String(a.sku).localeCompare(String(b.sku)));

  return {
    totalCount: rows.length,
    result: paginate(rows, options.page, options.limit),
    summary: {
      fromDate: fromYmd,
      toDate: toYmd,
      itemCount: rows.length,
      movedItems: rows.filter((r) => r.movements > 0).length,
      movements: rows.reduce((s, r) => s + r.movements, 0),
      closingValue: round2(rows.reduce((s, r) => s + r.closingValue, 0)),
    },
  };
};

// ---------------------------------------------------------------------------
// Aging & slow / dead stock — how long stock has sat (by batch receipt date)
// and how long since anything was taken out of it.
// ---------------------------------------------------------------------------

export const AGE_BUCKETS = [
  { key: "d0_30", max: 30 },
  { key: "d31_90", max: 90 },
  { key: "d91_180", max: 180 },
  { key: "d181_365", max: 365 },
  { key: "d365_plus", max: Infinity },
] as const;
type AgeKey = (typeof AGE_BUCKETS)[number]["key"] | "unknown";

export interface AgingOptions {
  warehouseId?: string;
  search?: string;
  // Only items with no stock taken out for at least this many days.
  idleDays?: number;
  page: number;
  limit: number;
}

const ageKey = (days: number): AgeKey => (AGE_BUCKETS.find((b) => days <= b.max) || AGE_BUCKETS[AGE_BUCKETS.length - 1]).key;

export const getAgingReport = async (filter: Record<string, unknown>, options: AgingOptions) => {
  checkWarehouse(options.warehouseId);
  const idleDays = options.idleDays === undefined ? 0 : Number(options.idleDays);
  if (!Number.isFinite(idleDays) || idleDays < 0 || idleDays > 3650) invalid("Idle days must be between 0 and 3650.");
  const { today, ymd: asOf, timezone } = await tenantTodayDate(filter);
  const matchScope = toAggregateFilter(filter);
  const whMatch = options.warehouseId ? { warehouseId: oid(options.warehouseId) } : {};

  let variantFilter: Record<string, unknown> = {};
  if (options.search && options.search.trim()) {
    const found = await VariantModel.find({ ...matchScope, ...buildSearchCondition(options.search, ["variantName", "sku"]) })
      .select("_id")
      .lean();
    variantFilter = { variantId: { $in: found.map((v) => v._id) } };
  }

  const levels = await StockLevelModel.find({ ...matchScope, ...whMatch, ...variantFilter, qty: { $gt: 0 } })
    .select("variantId warehouseId qty")
    .lean();
  if (!levels.length) {
    return { totalCount: 0, result: [], summary: { asOf, idleDays, totalValue: 0, buckets: emptyBuckets(), itemCount: 0 } };
  }
  const variantIds = [...new Set(levels.map((l) => String(l.variantId)))].map(oid);
  const variants = await VariantModel.find({ _id: { $in: variantIds } }).select("variantName sku unit costPrice productId").lean();
  const products = await productInfo(variants.map((v) => v.productId));

  const batches = await StockBatchModel.find({ ...matchScope, ...whMatch, variantId: { $in: variantIds }, remainingQty: { $gt: 0 } })
    .select("variantId warehouseId remainingQty unitCost receivedDate createdAt")
    .lean();

  // Last time stock went OUT (sale, issue, production use, write-off) —
  // moving it between warehouses doesn't count as use.
  const lastOut = await StockAdjustmentModel.aggregate([
    {
      $match: {
        ...matchScope,
        ...whMatch,
        variantId: { $in: variantIds },
        $expr: { $lt: ["$balanceAfter", "$balanceBefore"] },
        reason: { $not: /^Stock Transfer/ },
      },
    },
    { $group: { _id: "$variantId", at: { $max: "$createdAt" } } },
  ]);
  const lastOutByVariant = new Map(lastOut.map((r) => [String(r._id), r.at as Date]));
  const lastIn = await StockAdjustmentModel.aggregate([
    {
      $match: {
        ...matchScope,
        ...whMatch,
        variantId: { $in: variantIds },
        $expr: { $gt: ["$balanceAfter", "$balanceBefore"] },
        reason: { $not: /^Stock Transfer/ },
      },
    },
    { $group: { _id: "$variantId", at: { $min: "$createdAt" } } },
  ]);
  const firstInByVariant = new Map(lastIn.map((r) => [String(r._id), r.at as Date]));

  type Row = {
    variantId: string;
    sku: string | null;
    variantName: string | null;
    productName: string | null;
    unit: string | null;
    qty: number;
    value: number;
    buckets: Record<AgeKey, { qty: number; value: number }>;
    lastOutDate: string | null;
    daysSinceLastOut: number | null;
    firstInDate: string | null;
  };
  const rows = new Map<string, Row>();
  const variantById = new Map(variants.map((v) => [String(v._id), v]));
  const rowFor = (variantId: string): Row => {
    if (!rows.has(variantId)) {
      const v = variantById.get(variantId);
      rows.set(variantId, {
        variantId,
        sku: v?.sku || null,
        variantName: v?.variantName || null,
        productName: products.get(String(v?.productId))?.productName || null,
        unit: v?.unit || null,
        qty: 0,
        value: 0,
        buckets: emptyBuckets(),
        lastOutDate: null,
        daysSinceLastOut: null,
        firstInDate: null,
      });
    }
    return rows.get(variantId)!;
  };

  // Batches per pair, oldest first; a pair's level caps how much of its
  // batches still counts (batches and the level can drift apart).
  const batchesByPair = new Map<string, typeof batches>();
  for (const b of batches) {
    const k = pairKey(b.variantId, b.warehouseId);
    if (!batchesByPair.has(k)) batchesByPair.set(k, []);
    batchesByPair.get(k)!.push(b);
  }
  for (const l of levels) {
    const variantId = String(l.variantId);
    const row = rowFor(variantId);
    const avg = Number(variantById.get(variantId)?.costPrice) || 0;
    let left = Number(l.qty) || 0;
    const list = (batchesByPair.get(pairKey(l.variantId, l.warehouseId)) || []).sort(
      (a, b) => new Date(b.receivedDate || b.createdAt || 0).getTime() - new Date(a.receivedDate || a.createdAt || 0).getTime()
    );
    // Newest batches first: FEFO/FIFO uses the old ones, so what's left on
    // the shelf beyond the batches is treated as the newest stock.
    for (const b of list) {
      if (left <= 0) break;
      const q = Math.min(left, Number(b.remainingQty) || 0);
      const received = new Date(b.receivedDate || b.createdAt || today);
      const receivedDay = new Date(`${received.toISOString().slice(0, 10)}T00:00:00.000Z`);
      const days = Math.max(0, Math.round((today.getTime() - receivedDay.getTime()) / MS_PER_DAY));
      const key = ageKey(days);
      const value = q * (Number(b.unitCost) || 0);
      row.buckets[key].qty += q;
      row.buckets[key].value += value;
      row.qty += q;
      row.value += value;
      left -= q;
    }
    if (left > 0) {
      row.buckets.unknown.qty += left;
      row.buckets.unknown.value += left * avg;
      row.qty += left;
      row.value += left * avg;
    }
  }

  let result = [...rows.values()].map((r) => {
    const out = lastOutByVariant.get(r.variantId);
    const firstIn = firstInByVariant.get(r.variantId);
    const since = out || firstIn || null;
    const sinceDay = since ? calendarDayIn(new Date(since), timezone) : null;
    return {
      ...r,
      qty: round2(r.qty),
      value: round2(r.value),
      buckets: Object.fromEntries(
        Object.entries(r.buckets).map(([k, b]) => [k, { qty: round2(b.qty), value: round2(b.value) }])
      ) as Row["buckets"],
      lastOutDate: out ? calendarDayIn(new Date(out), timezone) : null,
      firstInDate: firstIn ? calendarDayIn(new Date(firstIn), timezone) : null,
      // Days with no stock taken out: since the last out, or since it first
      // came in when it has never moved out.
      daysSinceLastOut: sinceDay ? Math.max(0, Math.round((today.getTime() - new Date(`${sinceDay}T00:00:00.000Z`).getTime()) / MS_PER_DAY)) : null,
    };
  });
  if (idleDays > 0) result = result.filter((r) => r.daysSinceLastOut === null || r.daysSinceLastOut >= idleDays);
  result.sort((a, b) => (b.daysSinceLastOut ?? Infinity) - (a.daysSinceLastOut ?? Infinity) || b.value - a.value);

  const buckets = emptyBuckets();
  for (const r of result) {
    for (const [k, b] of Object.entries(r.buckets)) {
      buckets[k as AgeKey].qty += b.qty;
      buckets[k as AgeKey].value += b.value;
    }
  }
  for (const b of Object.values(buckets)) {
    b.qty = round2(b.qty);
    b.value = round2(b.value);
  }

  return {
    totalCount: result.length,
    result: paginate(result, options.page, options.limit),
    summary: {
      asOf,
      idleDays,
      itemCount: result.length,
      totalValue: round2(result.reduce((s, r) => s + r.value, 0)),
      buckets,
    },
  };
};

const emptyBuckets = (): Record<AgeKey, { qty: number; value: number }> => ({
  d0_30: { qty: 0, value: 0 },
  d31_90: { qty: 0, value: 0 },
  d91_180: { qty: 0, value: 0 },
  d181_365: { qty: 0, value: 0 },
  d365_plus: { qty: 0, value: 0 },
  unknown: { qty: 0, value: 0 },
});
