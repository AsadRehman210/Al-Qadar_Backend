import { transactional, inTransaction } from "../../utility/helper/transaction";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { nextCode } from "../../utility/helper/sequence";
import { invalid, positiveQty, nonNegativeMoney, notInFuture, assertAllInTenant } from "../../utility/helper/input-guard";
import { ProductionOrderModel } from "../../model/inventory/production-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { productionOrderDto } from "../../utility/dtos/inventory/production-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/inventory/production-mapper";
import { buildExactFilters, buildRefSearch } from "../../utility/helper/list-query";
import { adjustStock, getStockByVariant } from "../warehouse/stock-level-service";
import { getAvailableByBatch, getAvailableMapForWarehouse } from "../sales/stock-reservation";
import { consumeBatch, addStockBatch, releaseBatch } from "./stock-batch-service";
import { consume as consumeQuarantineLot, get as getQuarantineLot, restore as restoreQuarantineLot } from "./quarantine-lot-service";
import { updateCostWeightedAverage, reverseCostWeightedAverage } from "./variant-service";
import { toDateOnly } from "../../utility/helper/date-only";
import { createJournalEntry, withReason } from "../finance/journal-service";
import {
  ensureInventory,
  ensureAccountsPayable,
  ensureCostOfGoodsSold,
  ensureAppliedProductionOverhead,
} from "../../utility/helper/finance-accounts";
import { assertActiveWarehouses, assertActiveVariants } from "../warehouse/active-guard";

const POPULATE: [string, string][] = [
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

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) {
    await doc.populate(field, select);
  }
  return doc;
};

export interface ProductionListOptions {
  search?: string;
  status?: string;
  warehouseId?: string;
}

interface RawLineInput {
  variantId: string;
  warehouseId: string;
  quantity: number;
  costPrice?: number;
}

interface OutputLineInput {
  warehouseId: string;
  quantity: number;
  expiryDate?: string;
}

interface CreateProductionInput {
  /** User-entered production date. */
  completedDate?: string;
  /** @deprecated Alias for completedDate. */
  scheduledDate?: string;
  outputVariantId: string;
  outputQuantity?: number;
  actualOutputQuantity?: number;
  /** @deprecated Prefer rawLines[].warehouseId — still accepted as fallback for legacy clients. */
  warehouseId?: string;
  /** @deprecated Prefer outputLines[].warehouseId. */
  outputWarehouseId?: string;
  /** @deprecated Prefer outputLines[].expiryDate. */
  outputExpiryDate?: string;
  outputBatchNo?: string;
  notes?: string;
  rawLines?: RawLineInput[];
  outputLines?: OutputLineInput[];
  otherCostLines?: { label: string; amount: number }[];
  quarantineLotId?: string;
  quarantineQty?: number;
}

interface FefoTake {
  variantId: string;
  warehouseId: string;
  batchId: string;
  qty: number;
  unitCost: number;
  expiryDate: Date | null;
}

export interface ProductionShortage {
  variantId: string;
  warehouseId: string;
  available: number;
  requested: number;
}

interface ProductionResult {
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

const findWarehouse = async (warehouseId: string, scope: TenantScope) =>
  WarehouseModel.findOne({ _id: warehouseId, adminId: scope.adminId, merchantId: scope.merchantId }).lean();

const snapshotRawLineCosts = async (rawLines: RawLineInput[]): Promise<RawLineInput[]> => {
  const ids = (rawLines || []).map((l) => l.variantId).filter(Boolean);
  if (!ids.length) return rawLines || [];
  const variants = await VariantModel.find({ _id: { $in: ids } }).select("costPrice").lean();
  const costById = new Map(variants.map((v) => [String(v._id), Number(v.costPrice) || 0]));
  return (rawLines || []).map((l) => ({
    ...l,
    costPrice: l.costPrice != null ? Number(l.costPrice) : costById.get(String(l.variantId)) || 0,
  }));
};

/** Cost totals + batch unit cost — saved on create/update (and refreshed on complete).
 *  `quarantineCost` is qty×unitCost of the not-for-sale lot being renewed (folded into raw). */
const computeBatchCosts = (
  rawLines: { quantity?: number; costPrice?: number }[],
  otherCostLines: { amount?: number }[],
  outputQuantity: number,
  quarantineCost = 0
): { totalRawCost: number; totalOtherCost: number; totalCost: number; unitCost: number } => {
  const materialsCost = (rawLines || []).reduce(
    (s, l) => s + (Number(l.quantity) || 0) * (Number(l.costPrice) || 0),
    0
  );
  const totalRawCost = materialsCost + (Number(quarantineCost) || 0);
  const totalOtherCost = (otherCostLines || []).reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const totalCost = totalRawCost + totalOtherCost;
  const qty = Number(outputQuantity) || 0;
  return {
    totalRawCost,
    totalOtherCost,
    totalCost,
    unitCost: qty > 0 ? totalCost / qty : 0,
  };
};

const resolveCompletedDateInput = (data: Partial<CreateProductionInput>): string | undefined =>
  data.completedDate || data.scheduledDate;

/** Group requested qty by variant+warehouse and compare against each warehouse's stock map. */
const findRawShortages = async (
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

const collectWarehouseIds = (rawLines: RawLineInput[], outputLines: OutputLineInput[]): string[] => {
  const ids = new Set<string>();
  for (const l of rawLines || []) if (l.warehouseId) ids.add(String(l.warehouseId));
  for (const l of outputLines || []) if (l.warehouseId) ids.add(String(l.warehouseId));
  return [...ids];
};

const normalizeCreatePayload = (
  data: CreateProductionInput
): { rawLines: RawLineInput[]; outputLines: OutputLineInput[]; outputQuantity: number; error?: string } => {
  const fallbackRawWh = data.warehouseId || "";
  const fallbackOutWh = data.outputWarehouseId || data.warehouseId || "";

  const rawLines: RawLineInput[] = (data.rawLines || [])
    .filter((l) => l?.variantId)
    .map((l) => ({
      variantId: String(l.variantId),
      warehouseId: String(l.warehouseId || fallbackRawWh),
      quantity: Number(l.quantity) || 0,
      costPrice: l.costPrice,
    }));

  let outputLines: OutputLineInput[] = (data.outputLines || [])
    .filter((l) => l?.warehouseId && Number(l.quantity) > 0)
    .map((l) => ({
      warehouseId: String(l.warehouseId),
      quantity: Number(l.quantity) || 0,
      expiryDate: l.expiryDate,
    }));

  if (!outputLines.length && fallbackOutWh && Number(data.outputQuantity) > 0) {
    outputLines = [
      {
        warehouseId: fallbackOutWh,
        quantity: Number(data.outputQuantity) || 0,
        expiryDate: data.outputExpiryDate,
      },
    ];
  }

  if (rawLines.some((l) => !l.warehouseId)) return { rawLines, outputLines, outputQuantity: 0, error: "invalid" };
  if (!outputLines.length || outputLines.some((l) => !l.warehouseId)) {
    return { rawLines, outputLines, outputQuantity: 0, error: "invalid" };
  }

  const outputQuantity = outputLines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  return { rawLines, outputLines, outputQuantity };
};

// Same rules on create and on edit: a product can't be produced from itself,
// every quantity is positive, extra costs aren't negative, every variant
// belongs to this tenant and is active, every warehouse is active.
const validateOrderInput = async (
  scope: TenantScope,
  outputVariantId: string,
  rawLines: RawLineInput[],
  outputLines: OutputLineInput[],
  otherCostLines: { amount?: number }[] | undefined
): Promise<void> => {
  if (!outputVariantId) invalid("Choose the product to produce.");
  if (rawLines.some((r) => String(r.variantId) === String(outputVariantId))) {
    invalid("The output product can't also be a raw material of the same order.");
  }
  rawLines.forEach((r, i) => positiveQty(r.quantity, `Raw line ${i + 1} quantity`));
  outputLines.forEach((o, i) => positiveQty(o.quantity, `Output line ${i + 1} quantity`));
  (otherCostLines || []).forEach((c, i) => nonNegativeMoney(c.amount, `Other cost ${i + 1}`));
  const variantIds = [outputVariantId, ...rawLines.map((r) => r.variantId)];
  await assertAllInTenant(VariantModel, variantIds, scope, "Product variant");
  await assertActiveVariants(scope, variantIds);
  await assertActiveWarehouses(scope, collectWarehouseIds(rawLines, outputLines));
};

const generateOrderNumber = async (tenant: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: ProductionOrderModel, field: "orderNumber", prefix: "PRD-", pad: 6, scope: tenant });
};

const create = async (
  data: CreateProductionInput,
  scope: TenantScope,
  createdBy: string
): Promise<ProductionResult> => {
  const normalized = normalizeCreatePayload(data);
  if (normalized.error || !normalized.outputQuantity) {
    return { errorCode: "invalid", result: null };
  }
  const { rawLines, outputLines, outputQuantity } = normalized;
  const warehouseIdsToCheck = collectWarehouseIds(rawLines, outputLines);
  for (const wid of warehouseIdsToCheck) {
    if (!(await findWarehouse(wid, scope))) return { errorCode: "warehouse_not_found", result: null };
  }
  await validateOrderInput(scope, data.outputVariantId, rawLines, outputLines, data.otherCostLines);
  notInFuture(data.completedDate || data.scheduledDate, "Production date");

  const warehouseIds = collectWarehouseIds(rawLines, outputLines);
  for (const wid of warehouseIds) {
    const warehouse = await findWarehouse(wid, scope);
    if (!warehouse) {
      return { errorCode: "warehouse_not_found", result: null };
    }
  }

  const variantIds = [data.outputVariantId, ...rawLines.map((l) => l.variantId)];
  const variantCount = await VariantModel.countDocuments({
    _id: { $in: variantIds },
    adminId: scope.adminId,
    merchantId: scope.merchantId,
  });
  if (variantCount !== new Set(variantIds).size) {
    return { errorCode: "variant_not_found", result: null };
  }

  const shortages = await findRawShortages(scope, rawLines);
  if (shortages.length) {
    return { errorCode: "insufficient_stock", result: null, shortages };
  }

  let quarantineLotId: string | null = null;
  let quarantineQty: number | null = null;
  let quarantineCostPrice: number | null = null;
  if (data.quarantineLotId) {
    const lot = await getQuarantineLot(data.quarantineLotId, {
      adminId: scope.adminId,
      merchantId: scope.merchantId,
    });
    if (!lot) {
      return { errorCode: "lot_not_found", result: null };
    }
    // Renewed finished goods must land in the lot's warehouse (at least one output line).
    if (!outputLines.some((l) => l.warehouseId === lot.warehouseId)) {
      return { errorCode: "warehouse_mismatch", result: null };
    }
    const take = Number(data.quarantineQty || outputQuantity) || 0;
    if (take <= 0 || take > (lot.remainingQty || 0)) {
      return { errorCode: "insufficient_quarantine", result: null };
    }
    quarantineLotId = lot.id;
    quarantineQty = take;
    quarantineCostPrice = Number(lot.costPrice) || 0;
  }

  const primaryRawWh = rawLines[0]?.warehouseId || data.warehouseId || outputLines[0].warehouseId;
  const primaryOutWh = outputLines[0].warehouseId;
  const primaryExpiry = outputLines[0].expiryDate || data.outputExpiryDate || null;
  const snappedRaw = await snapshotRawLineCosts(rawLines);
  const otherCostLines = data.otherCostLines || [];
  const quarantineCost = (quarantineQty || 0) * (quarantineCostPrice || 0);
  const costs = computeBatchCosts(snappedRaw, otherCostLines, outputQuantity, quarantineCost);
  const completedDateInput = resolveCompletedDateInput(data);

  const orderNumber = await generateOrderNumber(scope);
  const order = await ProductionOrderModel.create({
    orderNumber,
    status: "Draft",
    completedDate: completedDateInput ? toDateOnly(completedDateInput) : null,
    finishedAt: null,
    scheduledDate: null,
    outputVariantId: data.outputVariantId,
    outputQuantity,
    actualOutputQuantity: data.actualOutputQuantity ?? null,
    warehouseId: primaryRawWh,
    outputWarehouseId: primaryOutWh,
    outputExpiryDate: primaryExpiry ? toDateOnly(primaryExpiry) : null,
    outputBatchNo: data.outputBatchNo || null,
    notes: data.notes || null,
    rawLines: snappedRaw,
    outputLines: outputLines.map((l) => ({
      warehouseId: l.warehouseId,
      quantity: l.quantity,
      expiryDate: l.expiryDate ? toDateOnly(l.expiryDate) : null,
      batchId: null,
    })),
    otherCostLines,
    totalRawCost: costs.totalRawCost,
    totalOtherCost: costs.totalOtherCost,
    totalCost: costs.totalCost,
    unitCost: costs.unitCost,
    quarantineLotId,
    quarantineQty,
    quarantineCostPrice,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  await populateAll(order);
  return { errorCode: "success", result: mapDbToDto(order) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: ProductionListOptions = {}
): Promise<{ totalCount: number; result: productionOrderDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    ...(await buildRefSearch(options.search, ["orderNumber", "outputBatchNo"], filter, [{ model: "VariantModel", path: "../../model/inventory/variant-model", fields: ["variantName", "sku"], on: ["outputVariantId"] }])),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status" }),
  };
  if (options.warehouseId) {
    query.$or = [
      { warehouseId: options.warehouseId },
      { outputWarehouseId: options.warehouseId },
      { "rawLines.warehouseId": options.warehouseId },
      { "outputLines.warehouseId": options.warehouseId },
    ];
  }

  let cursor = ProductionOrderModel.find(query).skip(startIndex).limit(limit).sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  const count = await ProductionOrderModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<productionOrderDto | null> => {
  let cursor = ProductionOrderModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateProductionInput>,
  filter: Record<string, unknown>
): Promise<ProductionResult> => {
  const order = await ProductionOrderModel.findOne({ _id: id, ...filter });
  if (!order) {
    return { errorCode: "not_found", result: null };
  }
  if (order.status !== "Draft") {
    return { errorCode: "invalid_status", result: null };
  }

  const scope: TenantScope = {
    adminId: order.adminId ? String(order.adminId) : null,
    merchantId: order.merchantId ? String(order.merchantId) : null,
  };

  if (data.scheduledDate !== undefined || data.completedDate !== undefined) {
    const completedDateInput = resolveCompletedDateInput(data);
    notInFuture(completedDateInput, "Production date");
    order.completedDate = completedDateInput ? toDateOnly(completedDateInput) : null;
    order.scheduledDate = null;
  }
  if (data.outputVariantId !== undefined) order.outputVariantId = data.outputVariantId as any;
  if (data.actualOutputQuantity !== undefined) order.actualOutputQuantity = data.actualOutputQuantity ?? null;
  if (data.outputBatchNo !== undefined) order.outputBatchNo = data.outputBatchNo || null;
  if (data.notes !== undefined) order.notes = data.notes;

  const touchingLines =
    data.rawLines !== undefined ||
    data.outputLines !== undefined ||
    data.warehouseId !== undefined ||
    data.outputWarehouseId !== undefined ||
    data.outputQuantity !== undefined ||
    data.outputExpiryDate !== undefined;

  if (touchingLines) {
    const merged: CreateProductionInput = {
      outputVariantId: data.outputVariantId || String(order.outputVariantId),
      warehouseId: data.warehouseId || String(order.warehouseId),
      outputWarehouseId: data.outputWarehouseId || String(order.outputWarehouseId || order.warehouseId),
      outputQuantity: (data.outputQuantity ?? Number(order.outputQuantity)) || 0,
      outputExpiryDate: data.outputExpiryDate ?? (order.outputExpiryDate ? String(order.outputExpiryDate).slice(0, 10) : undefined),
      rawLines:
        data.rawLines !== undefined
          ? data.rawLines
          : ((order.rawLines || []) as any[]).map((l) => ({
              variantId: String(l.variantId),
              warehouseId: String(l.warehouseId || order.warehouseId),
              quantity: Number(l.quantity) || 0,
              costPrice: l.costPrice,
            })),
      outputLines:
        data.outputLines !== undefined
          ? data.outputLines
          : (order.outputLines || []).length
            ? ((order.outputLines || []) as any[]).map((l) => ({
                warehouseId: String(l.warehouseId),
                quantity: Number(l.quantity) || 0,
                expiryDate: l.expiryDate ? String(l.expiryDate).slice(0, 10) : undefined,
              }))
            : [
                {
                  warehouseId: String(order.outputWarehouseId || order.warehouseId),
                  quantity: Number(order.outputQuantity) || 0,
                  expiryDate: order.outputExpiryDate ? String(order.outputExpiryDate).slice(0, 10) : undefined,
                },
              ],
    };

    const normalized = normalizeCreatePayload(merged);
    if (normalized.error || !normalized.outputQuantity) {
      return { errorCode: "invalid", result: null };
    }

    for (const wid of collectWarehouseIds(normalized.rawLines, normalized.outputLines)) {
      const warehouse = await findWarehouse(wid, scope);
      if (!warehouse) return { errorCode: "warehouse_not_found", result: null };
    }
    await validateOrderInput(
      scope,
      merged.outputVariantId,
      normalized.rawLines,
      normalized.outputLines,
      data.otherCostLines !== undefined ? data.otherCostLines : (order.otherCostLines as any[])
    );

    const shortages = await findRawShortages(scope, normalized.rawLines);
    if (shortages.length) {
      return { errorCode: "insufficient_stock", result: null, shortages };
    }

    order.rawLines = (await snapshotRawLineCosts(normalized.rawLines)) as any;
    order.outputLines = normalized.outputLines.map((l) => ({
      warehouseId: l.warehouseId as any,
      quantity: l.quantity,
      expiryDate: l.expiryDate ? toDateOnly(l.expiryDate) : null,
      batchId: null,
    })) as any;
    order.outputQuantity = normalized.outputQuantity;
    order.warehouseId = (normalized.rawLines[0]?.warehouseId || order.warehouseId) as any;
    order.outputWarehouseId = normalized.outputLines[0].warehouseId as any;
    order.outputExpiryDate = normalized.outputLines[0].expiryDate
      ? toDateOnly(normalized.outputLines[0].expiryDate)
      : null;
  }

  if (!touchingLines && (data.outputVariantId !== undefined || data.otherCostLines !== undefined)) {
    // Header-only edit: the existing lines were already checked, but the new
    // output product / extra costs still have to pass the same rules.
    await validateOrderInput(
      scope,
      String(order.outputVariantId || ""),
      resolveRawLines(order),
      resolveOutputLines(order).map((l) => ({ warehouseId: l.warehouseId, quantity: l.quantity })),
      data.otherCostLines !== undefined ? data.otherCostLines : (order.otherCostLines as any[])
    );
  }
  if (data.otherCostLines !== undefined) order.otherCostLines = data.otherCostLines as any;

  if (data.quarantineLotId !== undefined) {
    if (!data.quarantineLotId) {
      order.quarantineLotId = null;
      order.quarantineQty = null;
      order.quarantineCostPrice = null;
    } else {
      const lot = await getQuarantineLot(data.quarantineLotId, filter);
      if (!lot) {
        return { errorCode: "lot_not_found", result: null };
      }
      const outWhIds = (order.outputLines || []).map((l) => String(l.warehouseId));
      if (!outWhIds.length) outWhIds.push(String(order.outputWarehouseId || order.warehouseId));
      if (!outWhIds.includes(lot.warehouseId || "")) {
        return { errorCode: "warehouse_mismatch", result: null };
      }
      const take = Number(data.quarantineQty ?? order.quarantineQty ?? order.outputQuantity) || 0;
      if (take <= 0 || take > (lot.remainingQty || 0)) {
        return { errorCode: "insufficient_quarantine", result: null };
      }
      order.quarantineLotId = data.quarantineLotId as any;
      order.quarantineQty = take;
      order.quarantineCostPrice = Number(lot.costPrice) || 0;
    }
  } else if (data.quarantineQty !== undefined) {
    if (order.quarantineLotId) {
      const lot = await getQuarantineLot(String(order.quarantineLotId), filter);
      const take = Number(data.quarantineQty) || 0;
      if (!lot) return { errorCode: "lot_not_found", result: null };
      if (take <= 0 || take > (lot.remainingQty || 0)) {
        return { errorCode: "insufficient_quarantine", result: null };
      }
    }
    order.quarantineQty = data.quarantineQty;
  }

  if (
    touchingLines ||
    data.otherCostLines !== undefined ||
    data.quarantineLotId !== undefined ||
    data.quarantineQty !== undefined
  ) {
    const qCost =
      (Number(order.quarantineQty) || 0) * (Number(order.quarantineCostPrice) || 0);
    const costs = computeBatchCosts(
      (order.rawLines || []) as any[],
      (order.otherCostLines || []) as any[],
      Number(order.outputQuantity) || 0,
      qCost
    );
    order.totalRawCost = costs.totalRawCost;
    order.totalOtherCost = costs.totalOtherCost;
    order.totalCost = costs.totalCost;
    order.unitCost = costs.unitCost;
  }

  await order.save();
  await populateAll(order);
  return { errorCode: "success", result: mapDbToDto(order) };
};

const resolveOutputLines = (order: any): { warehouseId: string; quantity: number; expiryDate?: Date | null; batchId?: any }[] => {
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

const resolveRawLines = (order: any): { variantId: string; warehouseId: string; quantity: number; costPrice?: number }[] =>
  (order.rawLines || []).map((l: any) => ({
    variantId: String(l.variantId),
    warehouseId: String(l.warehouseId || order.warehouseId),
    quantity: Number(l.quantity) || 0,
    costPrice: l.costPrice,
  }));

// Accounts by code for the tenant (overhead credit must mirror on reverse).
const accountByCode = async (scope: TenantScope, code: string, actor: string) => {
  if (code === "2170") return ensureAppliedProductionOverhead(scope, actor);
  if (code === "2000") return ensureAccountsPayable(scope, actor);
  const acc = await ChartOfAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, code });
  return acc || ensureAccountsPayable(scope, actor);
};

/**
 * Status is flipped first with one conditional update, so two clicks (or two
 * tabs) can't both consume raw stock and post the journals. If anything after
 * the claim fails outside a transaction, the status is put back.
 */
const complete = async (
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

  order.consumedBatches = consumedBatches as any;
  order.outputLines = savedOutputLines as any;
  order.outputBatchId = firstBatchId as any;
  order.outputQuantity = outputQty;
  order.outputWarehouseId = (savedOutputLines[0]?.warehouseId || order.outputWarehouseId) as any;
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

const qtyClose = (a: unknown, b: unknown) =>
  Math.round((Number(a) || 0) * 1000) === Math.round((Number(b) || 0) * 1000);

const reverse = async (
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

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<ProductionResult> => {
  const order = await ProductionOrderModel.findOne({ _id: id, ...filter }).lean();
  if (!order) {
    return { errorCode: "not_found", result: null };
  }
  if (order.status === "Completed" || order.status === "Reversed") {
    return { errorCode: "invalid_status", result: null };
  }
  await ProductionOrderModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(order) };
};

// Every write path is one all-or-nothing transaction (document + stock +
// batches + journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const completeTx = transactional(complete);
const reverseTx = transactional(reverse);
const deleteByIDTx = transactional(deleteByID);

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  completeTx as complete,
  reverseTx as reverse,
  deleteByIDTx as deleteByID,
};
