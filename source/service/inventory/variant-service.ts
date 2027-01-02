import { transactional } from "../../utility/helper/transaction";
import { assertInTenant, nonNegative, nonNegativeMoney, invalid, checkLengths } from "../../utility/helper/input-guard";
import { variantInUse } from "./reference-guard";
import { VariantModel } from "../../model/inventory/variant-model";
import { ProductModel } from "../../model/inventory/product-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { variantDto } from "../../utility/dtos/inventory/variant-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/inventory/variant-mapper";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { getStockTotalsByVariantIds, getStockByVariant } from "../warehouse/stock-level-service";
import { getAvailableMapForWarehouse } from "../sales/stock-reservation";
import { variantsHaveStockHistory, variantIdsWithStockHistory } from "./stock-history-guard";

const VARIANT_TEXT: Record<string, [string, number]> = { sku: ["SKU", 100], variantName: ["Variant name", 100], attrSize: ["Size", 50], attrColor: ["Color", 50], unit: ["Unit", 20] };

const POPULATE_FIELD = "productId";
const POPULATE_SELECT = "productName productType";

export interface VariantListOptions {
  search?: string;
  productId?: string;
  productType?: string;
  // When set, restricts results to variants with physical stock in this one
  // warehouse (Sale Invoice's variant picker) and attaches that warehouse's
  // qty as `availableQty` on each row instead of the cross-warehouse total.
  warehouseId?: string;
  // The sale invoice being edited: its own reservation still counts as free.
  excludeInvoiceId?: string;
}

interface CreateVariantInput {
  productId: string;
  variantName?: string;
  sku: string;
  attributes?: Record<string, string>;
  costPrice?: number;
  salePrice?: number;
  unit?: string;
  lowStockQty?: number;
}

interface VariantResult {
  errorCode: "success" | "not_found" | "duplicate_sku" | "has_stock_history";
  result: variantDto | null;
}

// SKUs are compared ignoring case/outer spaces: "AB-1" and "ab-1" are the
// same product code to a person, and must not both exist.
const skuMatch = (sku: string) => ({
  $regex: `^${String(sku).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
  $options: "i",
});

const create = async (
  data: CreateVariantInput,
  scope: TenantScope,
  createdBy: string
): Promise<VariantResult> => {
  checkLengths(data, VARIANT_TEXT);
  nonNegativeMoney(data.costPrice, "Cost price");
  nonNegativeMoney(data.salePrice, "Sale price");
  nonNegative(data.lowStockQty, "Low stock quantity");
  await assertInTenant(ProductModel, data.productId, scope, "Product");
  const existing = await VariantModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    sku: skuMatch(data.sku),
  }).select("_id").lean();
  if (existing) {
    return { errorCode: "duplicate_sku", result: null };
  }

  const variant = await VariantModel.create({
    productId: data.productId,
    variantName: data.variantName || "",
    sku: data.sku,
    attributes: data.attributes || {},
    costPrice: Number(data.costPrice) || 0,
    salePrice: Number(data.salePrice) || 0,
    unit: data.unit || "pcs",
    lowStockQty: Math.max(0, Number(data.lowStockQty) || 0),
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  await variant.populate(POPULATE_FIELD, POPULATE_SELECT);
  return { errorCode: "success", result: mapDbToDto(variant) };
};

// productType lives on Product, not Variant — resolve it to a set of
// productIds first so the raw-material vs finished-good picker filters can
// stay server-side instead of the frontend bulk-fetching everything and
// matching client-side.
const resolveProductTypeFilter = async (
  filter: Record<string, unknown>,
  productType: string | undefined
): Promise<Record<string, unknown>> => {
  if (!productType) return {};
  const products = await ProductModel.find({ ...filter, productType } as any).select("_id").lean();
  return { productId: { $in: products.map((p) => p._id) } };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: VariantListOptions = {}
): Promise<{ totalCount: number; result: variantDto[] }> => {
  const startIndex = (page - 1) * limit;

  // Resolved before the main query (not after) so pagination/totalCount are
  // correct against the warehouse-restricted set, not the full catalog.
  // availableQty = on hand minus what open sale invoices hold (variants
  // whose stock is fully reserved are still listed, with 0 available).
  const warehouseStock = options.warehouseId
    ? await getAvailableMapForWarehouse(filter, options.warehouseId, options.excludeInvoiceId)
    : null;

  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["variantName", "sku"]),
    ...buildExactFilters(options as Record<string, unknown>, { productId: "productId" }),
    ...(await resolveProductTypeFilter(filter, options.productType)),
    ...(warehouseStock ? { _id: { $in: Array.from(warehouseStock.keys()) } } : {}),
  };

  const data = await VariantModel.find(query)
    .populate(POPULATE_FIELD, POPULATE_SELECT)
    .skip(startIndex)
    .limit(limit)
    .sort({ createdAt: -1 })
    .lean();
  const count = await VariantModel.countDocuments(query);

  // One bulk stock query for this page instead of the frontend cross-joining
  // a separate unpaginated Stock fetch — keeps table rows/pickers accurate
  // regardless of how many variants exist.
  const variantIds = data.map((v) => String(v._id));
  const stockByVariantId = await getStockTotalsByVariantIds(filter, variantIds);
  const withHistory = await variantIdsWithStockHistory(variantIds, filter);
  const canDeleteByVariantId = new Map<string, boolean>();
  for (const id of variantIds) {
    canDeleteByVariantId.set(id, !withHistory.has(id));
  }

  return {
    totalCount: count,
    result: mapDbListToDtoList(data, stockByVariantId, warehouseStock || undefined, canDeleteByVariantId),
  };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<variantDto | null> => {
  const data = await VariantModel.findOne({ _id: id, ...filter }).populate(POPULATE_FIELD, POPULATE_SELECT).lean();
  if (!data) return null;
  const scope: TenantScope = {
    adminId: data.adminId ? String(data.adminId) : null,
    merchantId: data.merchantId ? String(data.merchantId) : null,
  };
  const totalStock = await getStockByVariant(scope, id);
  const canDelete = !(await variantsHaveStockHistory([id], filter));
  return mapDbToDto(data, totalStock, null, canDelete);
};

// Every variant, unfiltered — used by Production/Purchases/Sales to build
// raw-material and finished-good pickers without pagination getting in the
// way of "give me the whole catalog for this dropdown's initial fetch".
// Callers still paginate through the normal getAll for the interactive list.
const getByIds = async (ids: string[], filter: Record<string, unknown>): Promise<variantDto[]> => {
  const data = await VariantModel.find({ _id: { $in: ids }, ...filter }).populate(POPULATE_FIELD, POPULATE_SELECT).lean();
  return mapDbListToDtoList(data);
};

const update = async (
  id: string,
  data: Partial<CreateVariantInput>,
  filter: Record<string, unknown>
): Promise<VariantResult> => {
  checkLengths(data, VARIANT_TEXT);
  nonNegativeMoney(data.costPrice, "Cost price");
  nonNegativeMoney(data.salePrice, "Sale price");
  nonNegative(data.lowStockQty, "Low stock quantity");
  if (data.sku) {
    const existing = await VariantModel.findOne({ ...filter, sku: skuMatch(data.sku), _id: { $ne: id } }).select("_id").lean();
    if (existing) {
      return { errorCode: "duplicate_sku", result: null };
    }
  }

  const current = await VariantModel.findOne({ _id: id, ...filter }).lean();
  if (!current) {
    return { errorCode: "not_found", result: null };
  }
  const scope: TenantScope = {
    adminId: current.adminId ? String(current.adminId) : null,
    merchantId: current.merchantId ? String(current.merchantId) : null,
  };
  if (data.productId !== undefined && String(data.productId) !== String(current.productId)) {
    await assertInTenant(ProductModel, data.productId, scope, "Product");
  }
  // Cost price is the weighted average of what is on the shelf, and the
  // Inventory account holds exactly that value. Typing a new number while
  // stock exists would make every later sale post the wrong COGS, so it is
  // locked until the stock is gone (purchases/production keep it updated).
  if (data.costPrice !== undefined) {
    const nextCost = Number(data.costPrice) || 0;
    const prevCost = Number(current.costPrice) || 0;
    if (Math.round(nextCost * 100) !== Math.round(prevCost * 100)) {
      const onHand = await getStockByVariant(scope, id);
      if (onHand > 0) {
        invalid(
          `Cost price can't be changed while ${onHand} unit(s) are in stock — it is the average cost of that stock and is kept up to date by purchases and production.`
        );
      }
    }
  }

  const updatePayload: Record<string, unknown> = {};
  if (data.productId !== undefined) updatePayload.productId = data.productId;
  if (data.variantName !== undefined) updatePayload.variantName = data.variantName;
  if (data.sku !== undefined) updatePayload.sku = data.sku;
  if (data.attributes !== undefined) updatePayload.attributes = data.attributes;
  if (data.costPrice !== undefined) updatePayload.costPrice = Number(data.costPrice) || 0;
  if (data.salePrice !== undefined) updatePayload.salePrice = Number(data.salePrice) || 0;
  if (data.unit !== undefined) updatePayload.unit = data.unit || "pcs";
  if (data.lowStockQty !== undefined) updatePayload.lowStockQty = Math.max(0, Number(data.lowStockQty) || 0);

  const updated = await VariantModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).populate(POPULATE_FIELD, POPULATE_SELECT).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// Weighted-average cost roll-up after a new batch adds stock at a new unit
// cost — called by Production (complete) and Purchases (receive). Mirrors
// the frontend's updateVariantCostWeightedAverage exactly.
const updateCostWeightedAverage = async (
  variantId: string,
  existingQty: number,
  newQty: number,
  newBatchUnitCost: number
): Promise<number> => {
  const variant = await VariantModel.findById(variantId);
  if (!variant) return 0;

  const oldQty = Math.max(0, Number(existingQty) || 0);
  const addedQty = Math.max(0, Number(newQty) || 0);
  const oldCost = Number(variant.costPrice) || 0;
  const totalQty = oldQty + addedQty;
  const weightedCost = totalQty > 0 ? (oldQty * oldCost + addedQty * newBatchUnitCost) / totalQty : newBatchUnitCost;
  const rounded = Math.round(weightedCost * 100) / 100;

  variant.costPrice = rounded;
  await variant.save();
  return rounded;
};

// Inverse of updateCostWeightedAverage — pull this batch's qty/cost back
// out of the running average. Called by Production reverse while the
// finished goods are still on hand (so existingQty still includes them).
const reverseCostWeightedAverage = async (
  variantId: string,
  existingQty: number,
  removedQty: number,
  removedBatchUnitCost: number
): Promise<number> => {
  const variant = await VariantModel.findById(variantId);
  if (!variant) return 0;

  const currentQty = Math.max(0, Number(existingQty) || 0);
  const take = Math.max(0, Number(removedQty) || 0);
  const remainingQty = currentQty - take;
  const currentCost = Number(variant.costPrice) || 0;
  const batchCost = Number(removedBatchUnitCost) || 0;
  const next =
    remainingQty > 0 ? (currentQty * currentCost - take * batchCost) / remainingQty : 0;
  const rounded = Math.round(Math.max(0, next) * 100) / 100;

  variant.costPrice = rounded;
  await variant.save();
  return rounded;
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<VariantResult> => {
  const deleted = await VariantModel.findOne({ _id: id, ...filter }).lean();
  if (!deleted) {
    return { errorCode: "not_found", result: null };
  }

  // Once stock was ever received/assigned, keep the variant for history
  // even if current qty is 0.
  if (await variantsHaveStockHistory([id], filter)) {
    return { errorCode: "has_stock_history", result: null };
  }
  // A variant named on any document (even a draft) keeps its lines readable.
  const usedIn = await variantInUse(id, { adminId: deleted.adminId ?? null, merchantId: deleted.merchantId ?? null });
  if (usedIn) {
    invalid(`This variant is used on a ${usedIn} and can't be deleted. Set its product to Inactive instead.`);
  }

  await VariantModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(deleted) };
};

// Every write path is one all-or-nothing transaction (document + stock +
// batches + journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const deleteByIDTx = transactional(deleteByID);

export {
  createTx as create,
  getAll,
  get,
  getByIds,
  updateTx as update,
  updateCostWeightedAverage,
  reverseCostWeightedAverage,
  deleteByIDTx as deleteByID,
};
