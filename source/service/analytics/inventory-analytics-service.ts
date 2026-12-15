import { ProductModel } from "../../model/inventory/product-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { CategoryModel } from "../../model/inventory/category-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import { getStockSummary } from "../warehouse/stock-level-service";
import { formatDateOnly } from "../../utility/helper/date-only";
import { getOrSet, buildCacheKey } from "../../utility/helper/cache";
import { tenantTodayDate } from "../warehouse/stock-report-service";

// Dashboard/Reports hit these with the same tenant+params repeatedly —
// short TTL so it's a staleness/perf tradeoff, never a source-of-truth
// change (a stale KPI for at most this long, never wrong-tenant data).
const CACHE_TTL_SECONDS = 30;

export interface InventoryOverview {
  totalProducts: number;
  totalVariants: number;
  totalCategories: number;
  totalSkus: number;
  totalUnits: number;
  unitsByUom: { unit: string; qty: number }[];
  totalStockValue: number;
  lowStockCount: number;
  outOfStockCount: number;
  byCategory: { categoryId: string; categoryName: string; productCount: number }[];
  byProductType: { type: string; count: number }[];
}

const getOverview = async (filter: Record<string, unknown>): Promise<InventoryOverview> =>
  getOrSet(buildCacheKey("inventory-analytics:getOverview", filter), CACHE_TTL_SECONDS, () => getOverviewImpl(filter));

const getOverviewImpl = async (filter: Record<string, unknown>): Promise<InventoryOverview> => {
  const matchScope = toAggregateFilter(filter);

  const totalProducts = await ProductModel.countDocuments(filter as any);
  const totalVariants = await VariantModel.countDocuments(filter as any);
  const totalCategories = await CategoryModel.countDocuments(filter as any);

  // Value at cost: open batches at their own cost, the rest at the item's
  // average cost — the same basis COGS is booked on (see valueStockLevels).
  const { totalSkus, totalUnits, unitsByUom, lowStockCount, outOfStockCount, totalValue: totalStockValue } =
    await getStockSummary(filter);

  const categoryGrouped = await ProductModel.aggregate([
    { $match: matchScope },
    { $group: { _id: "$categoryId", productCount: { $sum: 1 } } },
    { $sort: { productCount: -1 } },
  ]);
  const categoryIds = categoryGrouped.map((g) => g._id).filter(Boolean);
  const categories = await CategoryModel.find({ _id: { $in: categoryIds } }, { name: 1 }).lean();
  const categoryNameById = new Map(categories.map((c) => [String(c._id), c.name || "—"]));
  const byCategory = categoryGrouped
    .filter((g) => g._id)
    .map((g) => ({
      categoryId: String(g._id),
      categoryName: categoryNameById.get(String(g._id)) || "—",
      productCount: g.productCount,
    }));

  const productTypeGrouped = await ProductModel.aggregate([
    { $match: matchScope },
    { $group: { _id: "$productType", count: { $sum: 1 } } },
  ]);
  const byProductType = productTypeGrouped.map((g) => ({ type: g._id || "unspecified", count: g.count }));

  return {
    totalProducts,
    totalVariants,
    totalCategories,
    totalSkus,
    totalUnits,
    unitsByUom,
    totalStockValue,
    lowStockCount,
    outOfStockCount,
    byCategory,
    byProductType,
  };
};

export interface ExpiryBatchRow {
  batchId: string;
  batchNo: string | null;
  variantId: string;
  sku: string | null;
  variantName: string | null;
  productName: string | null;
  unit: string | null;
  warehouseId: string;
  warehouseName: string | null;
  expiryDate: string | null;
  remainingQty: number;
  unitCost: number;
  value: number;
  daysLeft: number;
}

export interface ExpiryBucket {
  key: "expired" | "within_1_month" | "within_6_months" | "within_1_year";
  label: string;
  count: number;
  totalQty: number;
  // Cost of what's left in these batches — the write-off at stake.
  totalValue: number;
  rows: ExpiryBatchRow[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const EXPIRY_BUCKET_KEYS: ExpiryBucket["key"][] = ["expired", "within_1_month", "within_6_months", "within_1_year"];
const EXPIRY_BUCKET_LABELS: Record<ExpiryBucket["key"], string> = {
  expired: "Expired",
  within_1_month: "Expiring within 1 month",
  within_6_months: "Expiring within 6 months",
  within_1_year: "Expiring within 1 year",
};

/**
 * Bucket limits on the company's own calendar. Expiry dates are calendar
 * days, so a batch expiring today is still usable today ("within 1 month",
 * 0 days left) and only counts as expired from tomorrow — it used to flip to
 * "Expired" at the server's clock time, with −1 days left on the day itself.
 */
const expiryWindows = async (filter: Record<string, unknown>) => {
  const { today, ymd } = await tenantTodayDate(filter);
  const plusMonths = (n: number) => {
    const d = new Date(today);
    d.setUTCMonth(d.getUTCMonth() + n);
    return d;
  };
  const ranges: Record<ExpiryBucket["key"], Record<string, Date>> = {
    expired: { $lt: today },
    within_1_month: { $gte: today, $lte: plusMonths(1) },
    within_6_months: { $gt: plusMonths(1), $lte: plusMonths(6) },
    within_1_year: { $gt: plusMonths(6), $lte: plusMonths(12) },
  };
  return { today, asOf: ymd, ranges };
};

const openBatchMatch = (filter: Record<string, unknown>) => ({
  ...toAggregateFilter(filter),
  remainingQty: { $gt: 0 },
  expiryDate: { $ne: null },
});

// Lightweight summary — count, qty and value per bucket, grouped in the
// database (no batch rows loaded). Dashboard KPI cards and Reports' cards.
const getExpiryBuckets = async (filter: Record<string, unknown>): Promise<{ asOf: string; buckets: ExpiryBucket[] }> =>
  getOrSet(buildCacheKey("inventory-analytics:getExpiryBuckets", filter), CACHE_TTL_SECONDS, () => getExpiryBucketsImpl(filter));

const getExpiryBucketsImpl = async (filter: Record<string, unknown>): Promise<{ asOf: string; buckets: ExpiryBucket[] }> => {
  const { asOf, ranges } = await expiryWindows(filter);
  const result: ExpiryBucket[] = [];
  for (const key of EXPIRY_BUCKET_KEYS) {
    const rows = await StockBatchModel.aggregate([
      { $match: { ...openBatchMatch(filter), expiryDate: ranges[key] } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          qty: { $sum: "$remainingQty" },
          value: { $sum: { $multiply: ["$remainingQty", { $ifNull: ["$unitCost", 0] }] } },
        },
      },
    ]);
    const g = rows[0] || {};
    result.push({
      key,
      label: EXPIRY_BUCKET_LABELS[key],
      count: Number(g.count) || 0,
      totalQty: Number(g.qty) || 0,
      totalValue: Math.round((Number(g.value) || 0) * 100) / 100,
      rows: [],
    });
  }
  return { asOf, buckets: result };
};

// One bucket's rows, paginated in the database — backs both the Dashboard
// drill-down modal and Reports' Expiry tab table. limit 0 = every row (export).
const getExpiryBucketDetail = async (
  filter: Record<string, unknown>,
  bucket: ExpiryBucket["key"],
  page: number,
  limit: number
): Promise<{ totalCount: number; result: ExpiryBatchRow[] }> => {
  const { today, ranges } = await expiryWindows(filter);
  const query = { ...openBatchMatch(filter), expiryDate: ranges[bucket] };
  const totalCount = await StockBatchModel.countDocuments(query);
  let cursor = StockBatchModel.find(query)
    .populate("variantId", "sku variantName productId unit costPrice")
    .populate("warehouseId", "name")
    .sort({ expiryDate: 1, _id: 1 });
  if (limit > 0) cursor = cursor.skip((Math.max(1, page) - 1) * limit).limit(limit);
  const batches = await cursor.lean();

  const productIds = [...new Set(batches.map((b) => (b.variantId as any)?.productId).filter(Boolean).map(String))];
  const products = productIds.length ? await ProductModel.find({ _id: { $in: productIds } }, { productName: 1 }).lean() : [];
  const productNameById = new Map(products.map((p) => [String(p._id), p.productName || "—"]));

  const result = batches.map((b) => {
    const variant = b.variantId as any;
    const warehouse = b.warehouseId as any;
    const expiryDay = new Date(`${formatDateOnly(b.expiryDate as Date)}T00:00:00.000Z`);
    const unitCost = Number(b.unitCost) || Number(variant?.costPrice) || 0;
    const remainingQty = Number(b.remainingQty) || 0;
    return {
      batchId: String(b._id),
      batchNo: b.batchNo || null,
      variantId: variant?._id ? String(variant._id) : String(b.variantId),
      sku: variant?.sku || null,
      variantName: variant?.variantName || null,
      productName: variant?.productId ? productNameById.get(String(variant.productId)) || "—" : "—",
      unit: variant?.unit || null,
      warehouseId: warehouse?._id ? String(warehouse._id) : String(b.warehouseId),
      warehouseName: warehouse?.name || null,
      expiryDate: formatDateOnly(expiryDay),
      remainingQty,
      unitCost,
      value: Math.round(remainingQty * unitCost * 100) / 100,
      daysLeft: Math.round((expiryDay.getTime() - today.getTime()) / MS_PER_DAY),
    };
  });
  return { totalCount, result };
};

export { getOverview, getExpiryBuckets, getExpiryBucketDetail };
