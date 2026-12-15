import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { stockBatchDto } from "../../utility/dtos/inventory/stock-batch-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/inventory/stock-batch-mapper";
import { buildExactFilters } from "../../utility/helper/list-query";
import { toDateOnly } from "../../utility/helper/date-only";
import { invalid } from "../../utility/helper/input-guard";
import { getAvailableByBatch } from "../sales/stock-reservation";

const POPULATE: [string, string][] = [
  ["variantId", "variantName sku"],
  ["warehouseId", "name"],
];

interface AddStockBatchInput {
  variantId: string;
  warehouseId: string;
  batchNo?: string;
  qty: number;
  unitCost?: number;
  expiryDate?: string;
  receivedDate?: string;
  sourceType?: string;
  sourceRef?: string;
}

// Called alongside adjustStock() by Purchase receipt / Production complete —
// never exposed as a standalone write endpoint on its own, since a batch
// only ever exists as a side effect of an actual stock-adding event.
const addStockBatch = async (data: AddStockBatchInput, scope: TenantScope): Promise<stockBatchDto> => {
  const batch = await StockBatchModel.create({
    variantId: data.variantId,
    warehouseId: data.warehouseId,
    batchNo: data.batchNo || null,
    qty: data.qty,
    remainingQty: data.qty,
    unitCost: data.unitCost || 0,
    expiryDate: data.expiryDate ? toDateOnly(data.expiryDate) : null,
    receivedDate: toDateOnly(data.receivedDate ? new Date(data.receivedDate) : new Date()),
    sourceType: data.sourceType || null,
    sourceRef: data.sourceRef || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
  });
  for (const [field, select] of POPULATE) await batch.populate(field, select);
  return mapDbToDto(batch);
};

// Called alongside adjustStock() when a Sale Invoice line that picked a
// specific batch gets Delivered — mirrors adjustStock's warehouse-level
// decrement, but at the batch level, so FEFO availability stays accurate
// for the next sale. Taking more than the batch holds is refused: clamping it
// to 0 in silence left the batch record, the stock level and the books
// disagreeing about what was on the shelf.
const consumeBatch = async (batchId: string, qty: number): Promise<void> => {
  const batch = await StockBatchModel.findById(batchId);
  if (!batch) return;
  const take = Number(qty) || 0;
  const have = Number(batch.remainingQty) || 0;
  if (take > have + 1e-6) {
    invalid(
      `Batch ${batch.batchNo || batch._id} only has ${have} left but ${take} was asked for. Refresh and pick another batch.`
    );
  }
  batch.remainingQty = Math.max(0, have - take);
  await batch.save();
};

/**
 * A sale/return line that names no batch still takes goods off the shelf —
 * without this, batch remainingQty stayed above the real stock and expiry
 * reports / batch-wise transfers read stock that was already gone. Takes
 * earliest expiry first (undated batches last, then oldest received), and
 * only from what open sale invoices haven't reserved on a batch.
 */
const consumeFefoBatches = async (
  scope: TenantScope,
  variantId: string,
  warehouseId: string,
  qty: number,
  options: { skipExpired?: boolean } = {}
): Promise<number> => {
  // Sales skip expired batches (they stay on hand for a write-off); a return
  // to the supplier may take them.
  const batches = await StockBatchModel.find({
    variantId,
    warehouseId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    remainingQty: { $gt: 0 },
    ...(options.skipExpired ? { $or: [{ expiryDate: null }, { expiryDate: { $gte: toDateOnly(new Date()) } }] } : {}),
  }).lean();
  const time = (d: unknown) => (d ? new Date(d as Date).getTime() : Number.POSITIVE_INFINITY);
  batches.sort(
    (a, b) => time(a.expiryDate) - time(b.expiryDate) || time(a.receivedDate) - time(b.receivedDate)
  );
  const free = await getAvailableByBatch(scope, batches);
  let remaining = Number(qty) || 0;
  for (const batch of batches) {
    if (remaining <= 0) break;
    const take = Math.min(free.get(String(batch._id)) || 0, remaining);
    if (take <= 0) continue;
    await consumeBatch(String(batch._id), take);
    remaining = round3(remaining - take);
  }
  return round3((Number(qty) || 0) - remaining);
};

// The reverse of consumeBatch — a Sale Invoice line that had reserved
// against this batch is being cancelled or edited away, so its qty goes
// back. Capped at the batch's original qty so a double-release can never
// inflate a batch past what it actually ever held.
const releaseBatch = async (batchId: string, qty: number): Promise<void> => {
  const batch = await StockBatchModel.findById(batchId);
  if (!batch) return;
  const cap = Number(batch.qty) || 0;
  batch.remainingQty = Math.min(cap, (Number(batch.remainingQty) || 0) + (Number(qty) || 0));
  await batch.save();
};

// Purchase Invoice's update() lets a line's expiryDate keep changing even
// after Received (see that function's own comment on why), but the batch
// row it already wrote at Received-time never re-read that edit on its
// own — this is what keeps the two in sync. Matched by (variant, warehouse,
// sourceType, sourceRef) rather than a batch id, since the invoice itself
// never stored which batch document it created.
const updateBatchExpiryBySource = async (
  scope: TenantScope,
  variantId: string,
  warehouseId: string,
  sourceType: string,
  sourceRef: string,
  expiryDate: string | null | undefined
): Promise<void> => {
  await StockBatchModel.updateMany(
    {
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      variantId,
      warehouseId,
      sourceType,
      sourceRef,
    },
    { $set: { expiryDate: expiryDate ? toDateOnly(expiryDate) : null } }
  );
};

export interface StockBatchListOptions {
  variantId?: string;
  warehouseId?: string;
  onlyAvailable?: boolean;
  // The sale invoice being edited: its own reservation still counts as free.
  excludeInvoiceId?: string;
  sortId?: string;
}

// Batch history's own sort control (Stock/Variant detail pages) — ignored
// for the FEFO picker, which always sorts earliest-expiry-first regardless.
const SORT_MAP: Record<string, Record<string, 1 | -1>> = {
  expiry_asc: { expiryDate: 1 },
  expiry_desc: { expiryDate: -1 },
  cost_asc: { unitCost: 1 },
  cost_desc: { unitCost: -1 },
  stock_asc: { remainingQty: 1 },
  stock_desc: { remainingQty: -1 },
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: StockBatchListOptions = {}
): Promise<{ totalCount: number; result: stockBatchDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildExactFilters(options as Record<string, unknown>, { variantId: "variantId", warehouseId: "warehouseId" }),
    // FEFO picker (Sale Invoice's per-line batch dropdown) only ever wants
    // batches that still have stock left — sorted earliest-expiry-first so
    // that's the default/top pick.
    ...(options.onlyAvailable ? { remainingQty: { $gt: 0 } } : {}),
  };

  // FEFO picker sorts earliest-expiry-first (that's the pick order) no
  // matter what; every other consumer defaults to latest-added-first, or
  // its own explicit sortId if one was requested.
  const sort: Record<string, 1 | -1> = options.onlyAvailable
    ? { expiryDate: 1 }
    : (options.sortId && SORT_MAP[options.sortId]) || { createdAt: -1 };
  let cursor = StockBatchModel.find(query).skip(startIndex).limit(limit).sort(sort);
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  const count = await StockBatchModel.countDocuments(query);

  const free = await getAvailableByBatch(filter, data as any[], options.excludeInvoiceId);
  const result = mapDbListToDtoList(data).map((dto) => {
    const availableQty = free.get(dto.id) ?? Number(dto.remainingQty) ?? 0;
    return { ...dto, availableQty, reservedQty: Math.max(0, round3((Number(dto.remainingQty) || 0) - availableQty)) };
  });
  return { totalCount: count, result };
};

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

export { addStockBatch, consumeBatch, consumeFefoBatches, releaseBatch, updateBatchExpiryBySource, getAll };
