import { attachApproverNames } from "../../utility/helper/approver-names";
import { transactional, inTransaction } from "../../utility/helper/transaction";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { assertActiveVariants } from "./active-guard";
import { nextCode } from "../../utility/helper/sequence";
import { validateLines, notInFuture, assertAllInTenant } from "../../utility/helper/input-guard";
import { StockIssueModel } from "../../model/warehouse/stock-issue-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { stockIssueDto } from "../../utility/dtos/warehouse/stock-issue-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/warehouse/stock-issue-mapper";
import { buildExactFilters, buildRefSearch } from "../../utility/helper/list-query";
import { adjustStock } from "./stock-level-service";
import { getAvailableByBatch, getAvailableMapForWarehouse } from "../sales/stock-reservation";
import { consumeBatch, releaseBatch } from "../inventory/stock-batch-service";
import { toDateOnly } from "../../utility/helper/date-only";
import { createJournalEntry, withReason } from "../finance/journal-service";
import {
  ensureInventory,
  ensureInventoryLossExpense,
  ensureInternalUseExpense,
  ensureSamplesExpense,
  ensureOtherOperatingExpense,
} from "../../utility/helper/finance-accounts";

// Every issueType writes inventory off the balance sheet into its own
// expense line — goods left the warehouse without a sale, so Inventory
// is credited and a typed expense is debited.
const ISSUE_TYPE_EXPENSE_ACCOUNT: Record<string, typeof ensureInventoryLossExpense> = {
  Damage: ensureInventoryLossExpense,
  // Write-off of stock past its expiry date — the only way expired batches
  // leave the books (sales and production skip them).
  Expired: ensureInventoryLossExpense,
  "Internal Use": ensureInternalUseExpense,
  Sample: ensureSamplesExpense,
};

const POPULATE: [string, string][] = [
  ["warehouseId", "name"],
  ["items.variantId", "variantName sku"],
  ["items.batchId", "batchNo expiryDate remainingQty unitCost"],
];

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

export interface StockIssueListOptions {
  search?: string;
  warehouseId?: string;
  issueType?: string;
  status?: string;
}

interface IssueItemInput {
  variantId: string;
  batchId: string;
  qty: number;
}

interface CreateStockIssueInput {
  warehouseId: string;
  date: string;
  issueType?: string;
  issuedTo?: string;
  reference?: string;
  notes?: string;
  items: IssueItemInput[];
}

export interface IssueShortage {
  variantId: string;
  available: number;
  requested: number;
  batchId?: string | null;
  batchNo?: string | null;
  expiryDate?: string | null;
  sku?: string | null;
  variantName?: string | null;
  productName?: string | null;
}

export interface StockIssueResult {
  errorCode:
    | "success"
    | "warehouse_not_found"
    | "insufficient_stock"
    | "not_found"
    | "invalid_status"
    | "missing_batch";
  result: stockIssueDto | null;
  shortages?: IssueShortage[];
}

const generateIssueNo = async (tenant: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: StockIssueModel, field: "issueNo", prefix: "ISS-", pad: 6, scope: tenant });
};

const enrichShortageVariants = async (shortages: IssueShortage[]): Promise<void> => {
  const ids = [...new Set(shortages.map((s) => s.variantId).filter(Boolean))];
  if (!ids.length) return;
  const variants = await VariantModel.find({ _id: { $in: ids } })
    .populate("productId", "productName")
    .lean();
  const byId = new Map(variants.map((v) => [String(v._id), v]));
  for (const s of shortages) {
    const v = byId.get(String(s.variantId));
    if (!v) continue;
    s.sku = v.sku || null;
    s.variantName = v.variantName || null;
    s.productName = (v.productId as any)?.productName || null;
  }
};

/**
 * Warehouse-level + per-batch shortage checks. Every line must pin a batch
 * in the issue warehouse; qty is validated against that batch's remainingQty
 * (sibling lines sharing a batch are summed).
 */
const findShortages = async (
  scope: TenantScope,
  warehouseId: string,
  items: IssueItemInput[]
): Promise<IssueShortage[]> => {
  // Stock held by open (Pending / In Transit) sale invoices is not available.
  const availableMap = await getAvailableMapForWarehouse(scope, String(warehouseId));
  const requestedByVariant = new Map<string, number>();
  for (const item of items || []) {
    const variantId = String(item.variantId);
    const qty = Number(item.qty) || 0;
    requestedByVariant.set(variantId, (requestedByVariant.get(variantId) || 0) + qty);
  }
  const shortages: IssueShortage[] = [];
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
      const sameWarehouse = batch && String(batch.warehouseId) === String(warehouseId);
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

// Dispatch-and-done — no approval stage, stock is subtracted immediately on
// create. Lines must include batchId so the issue records which batch left
// the warehouse (same rule as Stock Transfer).
const create = async (
  data: CreateStockIssueInput,
  scope: TenantScope,
  createdBy: string
): Promise<StockIssueResult> => {
  validateLines(data.items as any);
  notInFuture(data.date, "Issue date");
  await assertAllInTenant(VariantModel, (data.items || []).map((i) => i.variantId), scope, "Product variant");
  // Inactive warehouses/products may still be written off (that's how they
  // get emptied), but internal use and samples need an active product.
  if (!["Damage", "Expired", "Other"].includes(String(data.issueType || "Internal Use"))) {
    await assertActiveVariants(scope, (data.items || []).map((i) => i.variantId));
  }
  const warehouse = await WarehouseModel.findOne({
    _id: data.warehouseId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
  }).lean();
  if (!warehouse) {
    return { errorCode: "warehouse_not_found", result: null };
  }

  const shortages = await findShortages(scope, data.warehouseId, data.items || []);
  if (shortages.length) {
    return { errorCode: "insufficient_stock", result: null, shortages };
  }

  const issueNo = await generateIssueNo(scope);
  const issue = await StockIssueModel.create({
    issueNo,
    warehouseId: data.warehouseId,
    date: toDateOnly(data.date),
    issueType: data.issueType || "Internal Use",
    status: "Issued",
    issuedTo: data.issuedTo || null,
    reference: data.reference || null,
    notes: data.notes || null,
    issuedBy: createdBy,
    items: data.items,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  let issuedValue = 0;
  for (const item of data.items) {
    const batchId = String(item.batchId);
    const batch = await StockBatchModel.findById(batchId).lean();
    const variant = await VariantModel.findById(item.variantId).lean();
    const unitCost = Number(batch?.unitCost) || Number(variant?.costPrice) || 0;
    issuedValue += item.qty * unitCost;

    await adjustStock(
      scope,
      item.variantId,
      data.warehouseId,
      "subtract",
      item.qty,
      `Stock Issue ${issueNo} — ${data.issueType || "Internal Use"}`,
      createdBy
    );
    await consumeBatch(batchId, item.qty);
  }

  if (issuedValue > 0) {
    const ensureExpenseAccount =
      ISSUE_TYPE_EXPENSE_ACCOUNT[data.issueType || "Internal Use"] || ensureOtherOperatingExpense;
    const expenseAccount = await ensureExpenseAccount(scope, createdBy);
    const inventoryAccount = await ensureInventory(scope, createdBy);
    await createJournalEntry({
      tenant: scope,
      createdBy,
      date: toDateOnly(data.date),
      memo: `Stock Issue ${issueNo} — ${data.issueType || "Internal Use"}`,
      lines: [
        { accountId: String(expenseAccount._id), debit: issuedValue, credit: 0 },
        { accountId: String(inventoryAccount._id), debit: 0, credit: issuedValue },
      ],
    });
  }

  await populateAll(issue);
  return { errorCode: "success", result: mapDbToDto(issue) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: StockIssueListOptions = {}
): Promise<{ totalCount: number; result: stockIssueDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...(await buildRefSearch(options.search, ["issueNo", "issuedTo", "reference"], filter, [{ model: "WarehouseModel", path: "../../model/warehouse/warehouse-model", fields: ["name", "code"], on: ["warehouseId"] }])),
    ...buildExactFilters(options as Record<string, unknown>, {
      warehouseId: "warehouseId",
      issueType: "issueType",
      status: "status",
    }),
  };

  let cursor = StockIssueModel.find(query).skip(startIndex).limit(limit).sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  const count = await StockIssueModel.countDocuments(query);

  return { totalCount: count, result: await attachApproverNames(mapDbListToDtoList(data)) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<stockIssueDto | null> => {
  let cursor = StockIssueModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  return data ? attachApproverNames(mapDbToDto(data)) : null;
};

// Full undo of an Issued stock issue: restore warehouse stock, release the
// same batches that were consumed, and reverse the expense/inventory journal.
// Only once — status becomes Reversed.
const reverse = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<StockIssueResult> => {
  const current = await StockIssueModel.findOne({ _id: id, ...filter }).lean();
  if (!current) {
    return { errorCode: "not_found", result: null };
  }
  if ((current.status || "Issued") !== "Issued") {
    return { errorCode: "invalid_status", result: null };
  }
  if ((current.items || []).some((it: any) => !it.batchId)) {
    return { errorCode: "missing_batch", result: null };
  }
  // Claim Issued -> Reversed in one conditional update so a double click
  // can't put the stock back (and post the journal) twice.
  const claim = await claimTransition<any>(StockIssueModel, { _id: id, ...filter }, ["Issued", null as any], {
    status: "Reversed",
    reversedAt: new Date(),
    reversedBy: actor,
    reversalReason: reason,
  });
  if (!claim.ok) {
    return { errorCode: claim.reason === "not_found" ? "not_found" : "invalid_status", result: null };
  }
  let result: StockIssueResult | null = null;
  try {
    result = await reverseClaimed(claim.doc, id, actor, reason);
    return result;
  } finally {
    if ((!result || result.errorCode !== "success") && !inTransaction()) {
      await releaseTransition(StockIssueModel, claim.doc._id, {
        status: "Issued",
        reversedAt: null,
        reversedBy: null,
        reversalReason: null,
      });
    }
  }
};

const reverseClaimed = async (issue: any, id: string, actor: string, reason: string): Promise<StockIssueResult> => {
  const items: any[] = issue.items || [];
  if (items.some((it) => !it.batchId)) {
    return { errorCode: "missing_batch", result: null };
  }

  const scope: TenantScope = {
    adminId: issue.adminId ? String(issue.adminId) : null,
    merchantId: issue.merchantId ? String(issue.merchantId) : null,
  };
  const warehouseId = String(issue.warehouseId);
  const issueType = issue.issueType || "Internal Use";
  const issueNo = issue.issueNo || id;

  let issuedValue = 0;
  for (const item of items) {
    const qty = Number(item.qty) || 0;
    if (qty <= 0) continue;
    const batchId = String(item.batchId);
    const batch = await StockBatchModel.findById(batchId).lean();
    const variant = await VariantModel.findById(item.variantId).lean();
    const unitCost = Number(batch?.unitCost) || Number(variant?.costPrice) || 0;
    issuedValue += qty * unitCost;

    await adjustStock(
      scope,
      String(item.variantId),
      warehouseId,
      "add",
      qty,
      `Stock Issue ${issueNo} — reverse`,
      actor
    );
    await releaseBatch(batchId, qty);
  }

  if (issuedValue > 0) {
    const ensureExpenseAccount =
      ISSUE_TYPE_EXPENSE_ACCOUNT[issueType] || ensureOtherOperatingExpense;
    const expenseAccount = await ensureExpenseAccount(scope, actor);
    const inventoryAccount = await ensureInventory(scope, actor);
    await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: toDateOnly(new Date()),
      memo: withReason(`Stock Issue ${issueNo} — reverse`, reason),
      reversalReason: reason,
      lines: [
        { accountId: String(inventoryAccount._id), debit: issuedValue, credit: 0 },
        { accountId: String(expenseAccount._id), debit: 0, credit: issuedValue },
      ],
    });
  }

  issue.status = "Reversed";
  issue.reversedAt = new Date();
  issue.reversedBy = actor as any;
  issue.reversalReason = reason;
  await issue.save();

  await populateAll(issue);
  return { errorCode: "success", result: mapDbToDto(issue) };
};

// Every write path is one all-or-nothing transaction (document + stock +
// batches + journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const reverseTx = transactional(reverse);

export {
  createTx as create,
  getAll,
  get,
  reverseTx as reverse,
};
