import { attachApproverNames } from "../../utility/helper/approver-names";
import { transactional, inTransaction } from "../../utility/helper/transaction";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { assertActiveWarehouses, assertActiveVariants } from "./active-guard";
import { nextCode } from "../../utility/helper/sequence";
import { validateLines, notInFuture, assertAllInTenant, invalid } from "../../utility/helper/input-guard";
import { StockTransferModel } from "../../model/warehouse/stock-transfer-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { stockTransferDto } from "../../utility/dtos/warehouse/stock-transfer-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/warehouse/stock-transfer-mapper";
import { buildExactFilters, buildRefSearch } from "../../utility/helper/list-query";
import { adjustStock } from "./stock-level-service";
import { getAvailableByBatch, getAvailableMapForWarehouse } from "../sales/stock-reservation";
import { consumeBatch, addStockBatch } from "../inventory/stock-batch-service";
import { toDateOnly } from "../../utility/helper/date-only";

const POPULATE: [string, string][] = [
  ["fromWarehouseId", "name"],
  ["toWarehouseId", "name"],
  ["items.variantId", "variantName sku"],
  ["items.batchId", "batchNo expiryDate remainingQty unitCost"],
];

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

export interface StockTransferListOptions {
  search?: string;
  status?: string;
  fromWarehouseId?: string;
  toWarehouseId?: string;
}

interface TransferItemInput {
  variantId: string;
  batchId: string;
  qty: number;
}

interface CreateStockTransferInput {
  fromWarehouseId: string;
  toWarehouseId: string;
  date: string;
  notes?: string;
  items: TransferItemInput[];
}

export interface TransferShortage {
  variantId: string;
  available: number;
  requested: number;
  sku?: string | null;
  variantName?: string | null;
  productName?: string | null;
  batchId?: string | null;
  batchNo?: string | null;
  expiryDate?: string | null;
}

interface StockTransferResult {
  errorCode: "success" | "not_found" | "invalid_status" | "same_warehouse" | "warehouse_not_found" | "insufficient_stock";
  result: stockTransferDto | null;
  shortages?: TransferShortage[];
}

type UpdateStockTransferInput = CreateStockTransferInput;

const generateTransferNo = async (tenant: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: StockTransferModel, field: "transferNo", prefix: "TRF-", pad: 6, scope: tenant });
};

const shortageLabel = (s: TransferShortage): string => {
  const name = [s.productName, s.variantName].filter(Boolean).join(" — ") || s.sku || s.variantId;
  const skuPart = s.sku ? ` (${s.sku})` : "";
  const batchPart = s.batchId
    ? ` [batch ${s.batchNo || s.expiryDate || s.batchId}${s.expiryDate && s.batchNo ? ` · exp ${s.expiryDate}` : ""}]`
    : "";
  return `${name}${skuPart}${batchPart}`;
};

/** Human-readable insufficient-stock message naming each short product/batch. */
const formatShortageMessage = (shortages: TransferShortage[]): string => {
  if (!shortages?.length) return "Insufficient stock available for this action.";
  const details = shortages
    .map((s) => `${shortageLabel(s)} — available ${s.available}, requested ${s.requested}`)
    .join("; ");
  return `Insufficient stock available: ${details}`;
};

const enrichShortageVariants = async (shortages: TransferShortage[]): Promise<void> => {
  if (!shortages.length) return;
  const variantIds = [...new Set(shortages.map((s) => s.variantId).filter(Boolean))];
  if (!variantIds.length) return;
  const variants = await VariantModel.find({ _id: { $in: variantIds } })
    .populate("productId", "productName")
    .select("sku variantName productId")
    .lean();
  const byId = new Map(variants.map((v: any) => [String(v._id), v]));
  for (const s of shortages) {
    const v = byId.get(s.variantId);
    if (!v) continue;
    s.sku = v.sku || null;
    s.variantName = v.variantName || null;
    s.productName = (v.productId as any)?.productName || null;
  }
};

/**
 * Warehouse-level + per-batch shortage checks. Every line must pin a batch
 * in the source warehouse; qty is validated against that batch's remainingQty
 * (sibling lines sharing a batch are summed).
 */
const findShortages = async (
  scope: TenantScope,
  fromWarehouseId: string,
  items: TransferItemInput[]
): Promise<TransferShortage[]> => {
  // Stock held by open (Pending / In Transit) sale invoices is not available.
  const availableMap = await getAvailableMapForWarehouse(scope, String(fromWarehouseId));
  const requestedByVariant = new Map<string, number>();
  for (const item of items || []) {
    const variantId = String(item.variantId);
    const qty = Number(item.qty) || 0;
    requestedByVariant.set(variantId, (requestedByVariant.get(variantId) || 0) + qty);
  }
  const shortages: TransferShortage[] = [];
  for (const [variantId, requested] of requestedByVariant) {
    const available = availableMap.get(variantId) || 0;
    if (requested > available) {
      shortages.push({ variantId, available, requested });
    }
  }

  const requestedByBatch = new Map<string, number>();
  for (const item of items || []) {
    if (!item.batchId) {
      shortages.push({
        variantId: String(item.variantId),
        available: 0,
        requested: Number(item.qty) || 0,
        batchId: null,
      });
      continue;
    }
    const batchId = String(item.batchId);
    requestedByBatch.set(batchId, (requestedByBatch.get(batchId) || 0) + (Number(item.qty) || 0));
  }

  if (requestedByBatch.size) {
    const batches = await StockBatchModel.find({ _id: { $in: Array.from(requestedByBatch.keys()) } }).lean();
    const batchById = new Map(batches.map((b) => [String(b._id), b]));
    const batchAvailable = await getAvailableByBatch(scope, batches);
    for (const [batchId, requested] of requestedByBatch) {
      const batch = batchById.get(batchId);
      const sameWarehouse = batch && String(batch.warehouseId) === String(fromWarehouseId);
      const sameVariantOk = !batch
        ? false
        : items.some(
            (it) =>
              String(it.batchId) === batchId &&
              String(it.variantId) === String(batch.variantId)
          );
      const available = batch && sameWarehouse && sameVariantOk ? batchAvailable.get(batchId) || 0 : 0;
      if (requested > available) {
        shortages.push({
          variantId: batch?.variantId ? String(batch.variantId) : "",
          available,
          requested,
          batchId,
          batchNo: batch?.batchNo || null,
          expiryDate: batch?.expiryDate ? String(batch.expiryDate).slice(0, 10) : null,
        });
      }
    }
  }

  await enrichShortageVariants(shortages);
  return shortages;
};

// Creating a transfer has no stock effect yet — it only moves once approved.
// Still reject if source warehouse cannot cover requested qty (same rule as approve).
const create = async (
  data: CreateStockTransferInput,
  scope: TenantScope,
  createdBy: string,
  createdBySubUser: string | null = null
): Promise<StockTransferResult> => {
  validateLines(data.items as any);
  notInFuture(data.date, "Transfer date");
  await assertAllInTenant(VariantModel, (data.items || []).map((i) => i.variantId), scope, "Product variant");
  if (String(data.fromWarehouseId) === String(data.toWarehouseId)) {
    return { errorCode: "same_warehouse", result: null };
  }
  await assertActiveWarehouses(scope, [data.fromWarehouseId, data.toWarehouseId]);
  await assertActiveVariants(scope, (data.items || []).map((i) => i.variantId));

  // Sequential: a transaction cannot run operations in parallel.
  const fromWarehouse = await WarehouseModel.findOne({ _id: data.fromWarehouseId, adminId: scope.adminId, merchantId: scope.merchantId }).lean();
  const toWarehouse = await WarehouseModel.findOne({ _id: data.toWarehouseId, adminId: scope.adminId, merchantId: scope.merchantId }).lean();
  if (!fromWarehouse || !toWarehouse) {
    return { errorCode: "warehouse_not_found", result: null };
  }

  const shortages = await findShortages(scope, data.fromWarehouseId, data.items || []);
  if (shortages.length) {
    return { errorCode: "insufficient_stock", result: null, shortages };
  }

  const transferNo = await generateTransferNo(scope);
  const transfer = await StockTransferModel.create({
    transferNo,
    fromWarehouseId: data.fromWarehouseId,
    toWarehouseId: data.toWarehouseId,
    date: toDateOnly(data.date),
    status: "Pending",
    notes: data.notes || null,
    items: data.items,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
    createdBySubUser,
  });
  await populateAll(transfer);
  return { errorCode: "success", result: mapDbToDto(transfer) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: StockTransferListOptions = {}
): Promise<{ totalCount: number; result: stockTransferDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...(await buildRefSearch(options.search, ["transferNo", "notes"], filter, [{ model: "WarehouseModel", path: "../../model/warehouse/warehouse-model", fields: ["name", "code"], on: ["fromWarehouseId", "toWarehouseId"] }])),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      fromWarehouseId: "fromWarehouseId",
      toWarehouseId: "toWarehouseId",
    }),
  };

  let cursor = StockTransferModel.find(query).skip(startIndex).limit(limit).sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  const count = await StockTransferModel.countDocuments(query);

  return { totalCount: count, result: await attachApproverNames(mapDbListToDtoList(data)) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<stockTransferDto | null> => {
  let cursor = StockTransferModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  return data ? attachApproverNames(mapDbToDto(data)) : null;
};

// Pending transfers only — once approved, stock has already moved.
const update = async (
  id: string,
  data: UpdateStockTransferInput,
  filter: Record<string, unknown>
): Promise<StockTransferResult> => {
  const transfer = await StockTransferModel.findOne({ _id: id, ...filter });
  if (!transfer) return { errorCode: "not_found", result: null };
  if (transfer.status !== "Pending") return { errorCode: "invalid_status", result: null };

  // Same input rules as create — an edit must not be a way around them.
  const editScope: TenantScope = {
    adminId: transfer.adminId ? String(transfer.adminId) : null,
    merchantId: transfer.merchantId ? String(transfer.merchantId) : null,
  };
  validateLines(data.items as any);
  notInFuture(data.date, "Transfer date");
  await assertAllInTenant(VariantModel, (data.items || []).map((i) => i.variantId), editScope, "Product variant");
  if (String(data.fromWarehouseId) === String(data.toWarehouseId)) {
    return { errorCode: "same_warehouse", result: null };
  }
  await assertActiveWarehouses(editScope, [data.fromWarehouseId, data.toWarehouseId]);
  await assertActiveVariants(editScope, (data.items || []).map((i) => i.variantId));

  // Sequential: a transaction cannot run operations in parallel.
  const fromWarehouse = await WarehouseModel.findOne({
      _id: data.fromWarehouseId,
      adminId: transfer.adminId,
      merchantId: transfer.merchantId,
    }).lean();
  const toWarehouse = await WarehouseModel.findOne({
      _id: data.toWarehouseId,
      adminId: transfer.adminId,
      merchantId: transfer.merchantId,
    }).lean();
  if (!fromWarehouse || !toWarehouse) {
    return { errorCode: "warehouse_not_found", result: null };
  }

  const scope: TenantScope = {
    adminId: transfer.adminId ? String(transfer.adminId) : null,
    merchantId: transfer.merchantId ? String(transfer.merchantId) : null,
  };
  const shortages = await findShortages(scope, data.fromWarehouseId, data.items || []);
  if (shortages.length) {
    return { errorCode: "insufficient_stock", result: null, shortages };
  }

  transfer.fromWarehouseId = data.fromWarehouseId as any;
  transfer.toWarehouseId = data.toWarehouseId as any;
  transfer.date = toDateOnly(data.date) as any;
  transfer.notes = data.notes || null;
  transfer.items = data.items as any;
  await transfer.save();
  await populateAll(transfer);
  return { errorCode: "success", result: mapDbToDto(transfer) };
};

const deleteByID = async (
  id: string,
  filter: Record<string, unknown>
): Promise<{ errorCode: "success" | "not_found" | "invalid_status" }> => {
  const transfer = await StockTransferModel.findOne({ _id: id, ...filter });
  if (!transfer) return { errorCode: "not_found" };
  if (transfer.status !== "Pending") return { errorCode: "invalid_status" };
  await StockTransferModel.deleteOne({ _id: id, ...filter });
  return { errorCode: "success" };
};

// Approve: subtract from source, add to destination — via adjustStock for
// warehouse totals, and consumeBatch for the user-selected source batch so
// the destination inherits that batch's cost/expiry (not a silent FEFO pick).
const approve = async (
  id: string,
  filter: Record<string, unknown>,
  approvedBy: string,
  approvingSubUser: string | null = null
): Promise<StockTransferResult> => {
  const current = await StockTransferModel.findOne({ _id: id, ...filter }).lean();
  if (!current) {
    return { errorCode: "not_found", result: null };
  }
  if (current.status !== "Pending") {
    return { errorCode: "invalid_status", result: null };
  }
  // Maker-checker: the staff member who raised a transfer cannot also be
  // the one who moves the stock.
  if (approvingSubUser && current.createdBySubUser && String(current.createdBySubUser) === String(approvingSubUser)) {
    invalid("You cannot approve a stock transfer you created. Another authorised user must approve it.");
  }
  // Claim Pending -> Completed in one conditional update: a double click or a
  // second approver gets "invalid_status" instead of moving the stock twice.
  const claim = await claimTransition<any>(StockTransferModel, { _id: id, ...filter }, ["Pending"], {
    status: "Completed",
    approvedBy,
  });
  if (!claim.ok) {
    return { errorCode: claim.reason === "not_found" ? "not_found" : "invalid_status", result: null };
  }
  let result: StockTransferResult | null = null;
  try {
    result = await approveClaimed(claim.doc, approvedBy);
    return result;
  } finally {
    if ((!result || result.errorCode !== "success") && !inTransaction()) {
      await releaseTransition(StockTransferModel, claim.doc._id, { status: "Pending", approvedBy: null });
    }
  }
};

const approveClaimed = async (transfer: any, approvedBy: string): Promise<StockTransferResult> => {

  const scope: TenantScope = {
    adminId: transfer.adminId ? String(transfer.adminId) : null,
    merchantId: transfer.merchantId ? String(transfer.merchantId) : null,
  };

  const shortages = await findShortages(
    scope,
    String(transfer.fromWarehouseId),
    (transfer.items || []).map((item: any) => ({
      variantId: String(item.variantId),
      batchId: item.batchId ? String(item.batchId) : "",
      qty: Number(item.qty) || 0,
    }))
  );
  if (shortages.length) {
    return { errorCode: "insufficient_stock", result: null, shortages };
  }

  for (const item of transfer.items || []) {
    const batchId = item.batchId ? String(item.batchId) : "";
    const batch = batchId ? await StockBatchModel.findById(batchId).lean() : null;

    await adjustStock(
      scope,
      String(item.variantId),
      String(transfer.fromWarehouseId),
      "subtract",
      item.qty,
      `Stock Transfer ${transfer.transferNo} — out`,
      approvedBy
    );
    await adjustStock(
      scope,
      String(item.variantId),
      String(transfer.toWarehouseId),
      "add",
      item.qty,
      `Stock Transfer ${transfer.transferNo} — in`,
      approvedBy
    );

    if (batchId) {
      await consumeBatch(batchId, item.qty);
      await addStockBatch(
        {
          variantId: String(item.variantId),
          warehouseId: String(transfer.toWarehouseId),
          qty: item.qty,
          unitCost: Number(batch?.unitCost) || 0,
          expiryDate: batch?.expiryDate ? new Date(batch.expiryDate).toISOString() : undefined,
          // Keep the supplier/production batch number so recalls and expiry
          // reports still find the goods after they move.
          batchNo: batch?.batchNo || undefined,
          // Moving stock does not make it newer — keep its age for the aging report and FEFO order.
          receivedDate: batch?.receivedDate ? new Date(batch.receivedDate).toISOString() : undefined,
          sourceType: "Stock Transfer",
          sourceRef: transfer.transferNo || undefined,
        },
        scope
      );
    }
  }

  transfer.status = "Completed";
  transfer.approvedBy = approvedBy as any;
  await transfer.save();
  await populateAll(transfer);

  return { errorCode: "success", result: mapDbToDto(transfer) };
};

// Every write path is one all-or-nothing transaction (document + stock +
// batches + journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const deleteByIDTx = transactional(deleteByID);
const approveTx = transactional(approve);

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  deleteByIDTx as deleteByID,
  approveTx as approve,
  formatShortageMessage,
};
