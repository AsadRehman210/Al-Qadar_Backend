import { transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { invalid,positiveQty,nonNegativeMoney,notInFuture,assertAllInTenant } from "../../utility/helper/input-guard";
import { ProductionOrderModel } from "../../model/inventory/production-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { productionOrderDto } from "../../utility/dtos/inventory/production-dto";
import { mapDbToDto,mapDbListToDtoList } from "../../utility/mapper/inventory/production-mapper";
import { buildExactFilters,buildRefSearch } from "../../utility/helper/list-query";
import { get as getQuarantineLot } from "./quarantine-lot-service";
import { toDateOnly } from "../../utility/helper/date-only";
import { assertActiveWarehouses,assertActiveVariants } from "../warehouse/active-guard";
import { reverse } from "./production-reversal";
import { complete } from "./production-completion";
import { POPULATE,ProductionResult,findRawShortages,populateAll,resolveOutputLines,resolveRawLines } from "./production-shared";
export { type ProductionShortage } from "./production-shared";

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
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
  const data = await cursor.lean();
  const count = await ProductionOrderModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<productionOrderDto | null> => {
  let cursor = ProductionOrderModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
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
    }));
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
  if (data.otherCostLines !== undefined) order.otherCostLines = data.otherCostLines;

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
