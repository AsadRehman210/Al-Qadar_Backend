import { registerOpenKind } from "../../utility/helper/open-balances";

import { isExplicitlyNotVatRegistered } from "../finance/vat-config-service";
import { assertActiveWarehouses,assertActiveVariants,assertActiveParty } from "../warehouse/active-guard";
import { getTenantCurrency } from "../account/account-service";
import { transactional,inTransaction } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { invalid,assertInTenant,assertAllInTenant,validateLines,percent,notInFuture } from "../../utility/helper/input-guard";
import { fillProductNames } from "../../utility/helper/line-names";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { QuotationModel } from "../../model/sales/quotation-model";
import { SaleInvoiceModel,saleDateMatch } from "../../model/sales/sale-invoice-model";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { CustomerModel } from "../../model/sales/customer-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { saleInvoiceDto } from "../../utility/dtos/sales/sale-invoice-dto";
import { mapDbToDto,mapDbListToDtoList } from "../../utility/mapper/sales/sale-invoice-mapper";
import { pageWithCount,buildExactFilters,buildRefSearch } from "../../utility/helper/list-query";
import { adjustStock } from "../warehouse/stock-level-service";
import { consumeBatch,releaseBatch,consumeFefoBatches } from "../inventory/stock-batch-service";
import { getAvailableByBatch,getAvailableMapForWarehouse,lockStockRows } from "./stock-reservation";
import { createJournalEntry,withReason,requireReason } from "../finance/journal-service";
import { ensureAccountsReceivable,ensureVatPayable,ensureInventory,ensureCostOfGoodsSold } from "../../utility/helper/finance-accounts";
import { toDateOnly,formatDateOnly } from "../../utility/helper/date-only";
import { addPayment,addRefund } from "./sale-invoice-payments";
import { getCollectedTaxReport,getReceivables } from "./sale-invoice-reports";
import { POPULATE,SaleInvoiceResult,StockShortage,applyReturnFigures,getCreditedAmounts,populateAll,round2 } from "./sale-invoice-shared";
export { type StockShortage } from "./sale-invoice-shared";

const getRevenueAccount = async (scope: TenantScope) => {
  const account = await ChartOfAccountModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    code: "4000",
  }).lean();
  if (!account) {
    throw new Error("Chart of Accounts is missing code 4000 (Operating Revenue) for this tenant.");
  }
  return account;
};

export interface SaleInvoiceListOptions {
  search?: string;
  customerId?: string;
  deliveryStatus?: string;
  paymentStatus?: string;
  fromDate?: string;
  toDate?: string;
}

interface SaleLineInput {
  variantId: string;
  productName?: string;
  qty: number;
  price: number;
  unit?: string;
  // Which specific batch this line sells from — optional, see the model's
  // ISaleLine comment for the same note.
  batchId?: string;
  // undefined/null = use the invoice's own taxPercent; set = this line's
  // own override. Same "same for all" vs "different per product" flow as
  // Purchase Invoice.
  taxPercent?: number | null;
}

// Every line's own effective rate — its own override if set, otherwise the
// invoice-level rate. Mirrors Purchase Invoice's identical helper exactly.
const effectiveLineTaxPercent = (line: { taxPercent?: number | null }, invoiceTaxPercent: number): number =>
  line.taxPercent !== undefined && line.taxPercent !== null ? line.taxPercent : invoiceTaxPercent;

interface CreateSaleInvoiceInput {
  customerId: string;
  warehouseId: string;
  receiverName?: string;
  products: SaleLineInput[];
  taxPercent?: number;
  // Recoverable (true, default) vs non-recoverable (false) — same flag as
  // Quotation / Purchase Invoice.
  taxRecoverable?: boolean;
  shippingAddress?: string;
  deliveryDate: string;
  /** Invoice date (YYYY-MM-DD). Defaults to today; can't be in the future. */
  invoiceDate?: string;
  notes?: string;
  currency?: string;
  // Set only when this invoice was created via Quotation's manual "Continue
  // to Sale Invoice" flow — a structured back-link so the Sale Detail UI can
  // show "From Quotation QUO-000123" instead of relying on it being buried
  // in notes.
  convertedFromQuotationId?: string;
  convertedFromQuoteNumber?: string;
}

const generateInvoiceNo = async (tenant: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: SaleInvoiceModel, field: "invoiceNumber", prefix: "INV-", pad: 6, scope: tenant });
};

interface StockLineRef {
  variantId: unknown;
  qty: number;
  batchId?: unknown;
}

const resolveRefId = (value: unknown): string => {
  if (value == null) return "";
  if (typeof value === "object" && value !== null && "_id" in value) {
    return String((value as { _id: unknown })._id);
  }
  return String(value);
};

const toStockLines = (products: unknown[]): StockLineRef[] =>
  (products || []).map((raw) => {
    const line = raw as StockLineRef;
    return {
      variantId: resolveRefId(line.variantId),
      qty: Number(line.qty) || 0,
      batchId: line.batchId ? resolveRefId(line.batchId) : undefined,
    };
  });

// The one place that moves physical stock for a sale — Delivered subtracts,
// Cancel/delete (when stockApplied) adds back. Batch remainingQty and the
// warehouse StockLevel total always move together, using the batch's own
// variant/warehouse when a line is pinned to one.
const applyStockForProducts = async (
  scope: TenantScope,
  warehouseId: string,
  products: StockLineRef[],
  direction: "subtract" | "add",
  reason: string,
  actor: string
): Promise<void> => {
  for (const line of toStockLines(products)) {
    const qty = Number(line.qty) || 0;
    let variantId = String(line.variantId || "");
    let targetWarehouseId = warehouseId;
    const batchId = line.batchId ? String(line.batchId) : "";

    if (batchId) {
      const batch = await StockBatchModel.findById(batchId).lean();
      if (batch) {
        variantId = String(batch.variantId);
        targetWarehouseId = String(batch.warehouseId);
      }
    }

    await adjustStock(scope, variantId, targetWarehouseId, direction, qty, reason, actor);
    if (batchId) {
      if (direction === "subtract") await consumeBatch(batchId, qty);
      else await releaseBatch(batchId, qty);
    } else if (direction === "subtract") {
      await consumeFefoBatches(scope, variantId, targetWarehouseId, qty, { skipExpired: true });
    }
  }
};

// Snapshots each line's current Variant cost/sale price at creation time
// (never re-reads it later) so an invoice's own numbers never drift if the
// catalog price changes afterwards. When a line pins a specific batch, its
// exact unitCost/expiryDate are snapshotted instead of the variant's blended
// weighted-average cost — two lines of the same variant sold from different
// batches then correctly carry two different costs, same idea as Purchase's
// per-line unitCost. Also stamps each line's own computed taxAmount (its
// effective rate applied to its own subtotal) — same "same for all"/
// "different per product" flow as Purchase Invoice.
const buildProducts = async (products: SaleLineInput[], invoiceTaxPercent = 0) => {
  const variantIds = products.map((l) => l.variantId);
  const variants = await VariantModel.find({ _id: { $in: variantIds } }).lean();
  const byId = new Map(variants.map((v) => [String(v._id), v]));

  const batchIds = products.map((l) => l.batchId).filter((id): id is string => Boolean(id));
  const batches = batchIds.length ? await StockBatchModel.find({ _id: { $in: batchIds } }).lean() : [];
  const batchById = new Map(batches.map((b) => [String(b._id), b]));

  return products.map((line) => {
    const variant = byId.get(line.variantId);
    const batch = line.batchId ? batchById.get(line.batchId) : undefined;
    const lineSubtotal = line.qty * line.price;
    const rate = effectiveLineTaxPercent(line, invoiceTaxPercent);
    const taxAmount = Math.round(lineSubtotal * (rate / 100) * 100) / 100;
    return {
      variantId: line.variantId,
      productName: line.productName || null,
      qty: line.qty,
      price: line.price,
      costPrice: batch ? batch.unitCost || 0 : variant?.costPrice || 0,
      unit: line.unit || "pcs",
      batchId: line.batchId || null,
      expiryDate: batch?.expiryDate ? toDateOnly(batch.expiryDate) : null,
      taxPercent: line.taxPercent ?? null,
      taxAmount,
    };
  });
};

const computeTotals = (products: { qty: number; price: number; taxAmount?: number | null }[]) => {
  const subtotal = products.reduce((sum, l) => sum + l.qty * l.price, 0);
  const taxAmount = Math.round(products.reduce((sum, l) => sum + (l.taxAmount || 0), 0) * 100) / 100;
  return { subtotal, taxAmount, total: subtotal + taxAmount };
};

// Landed cost of the goods leaving inventory — qty × the snapshotted
// per-line costPrice (batch unitCost, else variant weighted average).
const goodsCost = (products: { qty?: number | null; costPrice?: number | null }[]) =>
  Math.round(products.reduce((sum, l) => sum + (Number(l.qty) || 0) * (Number(l.costPrice) || 0), 0) * 100) / 100;

// Stock leaves the warehouse at save time now (see create()/update()), so
// this has to catch an oversell before that write happens, not after —
// aggregating quantities per variant across all lines (the same variant can
// legitimately appear on more than one line).
// "Available" is on-hand minus what other open (Pending / In Transit) sale
// invoices have reserved — see stock-reservation.ts. excludeInvoiceId is the
// invoice being edited or delivered, whose own reservation doesn't count
// against itself.
const findStockShortages = async (
  scope: TenantScope,
  warehouseId: string,
  products: SaleLineInput[],
  excludeInvoiceId?: string | null
): Promise<StockShortage[]> => {
  const requestedByVariant = new Map<string, number>();
  for (const line of products) {
    const variantId = String(line.variantId);
    requestedByVariant.set(variantId, (requestedByVariant.get(variantId) || 0) + (Number(line.qty) || 0));
  }

  await lockStockRows(scope, warehouseId, Array.from(requestedByVariant.keys()));
  const availableMap = await getAvailableMapForWarehouse(scope, warehouseId, excludeInvoiceId);
  const variantIds = Array.from(requestedByVariant.keys());
  const variants = await VariantModel.find({ _id: { $in: variantIds } }).select("variantName sku").lean();
  const variantById = new Map(variants.map((v) => [String(v._id), v]));

  // Expired stock stays on the shelf until it is written off or returned, but
  // none of it can be sold — with or without a batch picked on the line.
  const today = toDateOnly(new Date());
  const expiredBatches = await StockBatchModel.find({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    warehouseId,
    variantId: { $in: variantIds },
    remainingQty: { $gt: 0 },
    expiryDate: { $ne: null, $lt: today },
  } as any).lean();
  const expiredFree = await getAvailableByBatch(scope, expiredBatches, excludeInvoiceId);
  const expiredByVariant = new Map<string, number>();
  for (const b of expiredBatches) {
    const key = String(b.variantId);
    expiredByVariant.set(key, (expiredByVariant.get(key) || 0) + (expiredFree.get(String(b._id)) || 0));
  }

  const shortages: StockShortage[] = [];
  for (const [variantId, requested] of requestedByVariant) {
    const available = Math.max(0, Math.round(((availableMap.get(variantId) || 0) - (expiredByVariant.get(variantId) || 0)) * 1000) / 1000);
    if (requested > available) {
      const variant = variantById.get(variantId);
      shortages.push({
        variantId,
        variantName: variant?.variantName || null,
        sku: variant?.sku || null,
        available,
        requested,
      });
    }
  }

  // Per-batch check, on top of the aggregate warehouse-level one above — a
  // line that pins a specific batch must not ask for more than that batch
  // itself has left, even if the variant's total warehouse stock is enough
  // (that total might be sitting in a different batch).
  const requestedByBatch = new Map<string, number>();
  for (const line of products) {
    if (!line.batchId) continue;
    const batchId = String(line.batchId);
    requestedByBatch.set(batchId, (requestedByBatch.get(batchId) || 0) + (Number(line.qty) || 0));
  }
  if (requestedByBatch.size) {
    const batches = await StockBatchModel.find({ _id: { $in: Array.from(requestedByBatch.keys()) } }).lean();
    const batchById = new Map(batches.map((b) => [String(b._id), b]));
    const batchAvailable = await getAvailableByBatch(scope, batches, excludeInvoiceId);
    for (const [batchId, requested] of requestedByBatch) {
      const batch = batchById.get(batchId);
      // Missing / wrong-warehouse batch is the same as 0 left — otherwise a
      // stale or mistyped batchId would skip the check and oversell.
      const sameWarehouse = batch && String(batch.warehouseId) === String(warehouseId);
      // A batch can expire between the invoice and its delivery.
      const expired = Boolean(batch?.expiryDate && new Date(batch.expiryDate) < today);
      const available = batch && sameWarehouse && !expired ? batchAvailable.get(batchId) || 0 : 0;
      if (requested > available) {
        const variantId = batch?.variantId ? String(batch.variantId) : "";
        const variant = variantById.get(variantId);
        shortages.push({
          variantId,
          variantName: variant?.variantName || null,
          sku: variant?.sku || null,
          available,
          requested,
          batchId,
        });
      }
    }
  }

  return shortages;
};

/** Lines, tax and every referenced id must be valid and belong to this tenant (QA C1/H3). */
const validateSaleInput = async (data: Partial<CreateSaleInvoiceInput>, scope: TenantScope, isCreate: boolean) => {
  if (isCreate || data.products !== undefined) validateLines(data.products, { moneyPrice: true });
  percent(data.taxPercent, "Tax %");
  // A business set up as NOT VAT-registered can't charge VAT on its sales.
  const chargesTax =
    Number(data.taxPercent || 0) > 0 || (data.products || []).some((l) => Number(l.taxPercent || 0) > 0);
  if (chargesTax && (await isExplicitlyNotVatRegistered(scope))) {
    invalid("This business is set up as not VAT-registered, so sale invoices can't carry tax. Update the VAT settings first.");
  }
  await assertInTenant(CustomerModel, data.customerId, scope, "Customer");
  await assertInTenant(WarehouseModel, data.warehouseId, scope, "Warehouse");
  await assertActiveWarehouses(scope, [data.warehouseId]);
  if (data.products) {
    await assertAllInTenant(VariantModel, data.products.map((l) => l.variantId), scope, "Product variant");
    await assertAllInTenant(StockBatchModel, data.products.map((l) => l.batchId), scope, "Stock batch");
    await assertActiveVariants(scope, data.products.map((l) => l.variantId));
    // An expired batch can't be sold — it can only be written off (Stock Issue).
    const pickedBatchIds = data.products.map((l) => l.batchId).filter(Boolean);
    if (pickedBatchIds.length) {
      const today = toDateOnly(new Date());
      const expired = await StockBatchModel.find({ _id: { $in: pickedBatchIds }, expiryDate: { $ne: null, $lt: today } } as any)
        .select("batchNo expiryDate")
        .lean();
      if (expired.length) {
        const names = expired
          .map((b) => `${b.batchNo || "batch"} (expired ${String(b.expiryDate?.toISOString?.() || b.expiryDate).slice(0, 10)})`)
          .join(", ");
        invalid(`Expired stock can't be sold: ${names}. Pick another batch.`);
      }
    }
    const missing = data.products.filter((l) => !l.unit);
    if (missing.length) {
      const vs = await VariantModel.find({ _id: { $in: missing.map((l) => l.variantId) } }).select("unit").lean();
      const unitOf = new Map(vs.map((v) => [String(v._id), v.unit]));
      for (const l of missing) l.unit = unitOf.get(String(l.variantId)) || undefined;
    }
    await fillProductNames(data.products);
  }
};

const create = async (
  data: CreateSaleInvoiceInput,
  scope: TenantScope,
  createdBy: string
): Promise<SaleInvoiceResult> => {
  await validateSaleInput(data, scope, true);
  await assertActiveParty(CustomerModel, data.customerId, scope, "Customer");
  // A quotation converts once: claim it atomically before the invoice is
  // created, so a second conversion of the same quotation is refused (QA M10).
  let claimedQuotation: string | null = null;
  let previousQuotationStatus = "Accepted";
  if (data.convertedFromQuotationId) {
    // A quote past its validUntil date can't be converted at the quoted rates.
    const today = new Date().toISOString().slice(0, 10);
    const claimed = await QuotationModel.findOneAndUpdate(
      {
        _id: data.convertedFromQuotationId,
        adminId: scope.adminId,
        merchantId: scope.merchantId,
        status: { $nin: ["Converted", "Rejected", "Expired"] },
        $or: [{ validUntil: null }, { validUntil: "" }, { validUntil: { $gte: today } }],
      },
      { $set: { status: "Converted" } },
      { returnDocument: "before" }
    ).lean();
    if (!claimed) invalid("This quotation was already converted, is rejected/expired, or is past its valid-until date.");
    claimedQuotation = String(data.convertedFromQuotationId);
    // Restored if the invoice fails (it used to become "Accepted" whatever it was).
    previousQuotationStatus = String(claimed?.status || "Accepted");
  }
  try {
    const out = await createSaleInvoice(data, scope, createdBy);
    if (claimedQuotation) {
      if (out.errorCode === "success" && out.result?.id) {
        await QuotationModel.updateOne({ _id: claimedQuotation }, { $set: { convertedInvoiceId: out.result.id } });
      } else {
        await QuotationModel.updateOne({ _id: claimedQuotation }, { $set: { status: previousQuotationStatus } });
      }
    }
    return out;
  } catch (err) {
    // Inside a transaction the rollback already restores the quotation (and a
    // write after a failed one would itself fail and hide the real error).
    if (claimedQuotation && !inTransaction()) await QuotationModel.updateOne({ _id: claimedQuotation }, { $set: { status: previousQuotationStatus } });
    throw err;
  }
};

const createSaleInvoice = async (
  data: CreateSaleInvoiceInput,
  scope: TenantScope,
  createdBy: string
): Promise<SaleInvoiceResult> => {
  const shortages = await findStockShortages(scope, data.warehouseId, data.products);
  if (shortages.length) {
    return { errorCode: "insufficient_stock", result: null, shortages };
  }

  if (data.invoiceDate) notInFuture(data.invoiceDate, "Invoice date");
  const invoiceDate = toDateOnly(data.invoiceDate || new Date());
  const invoiceNumber = await generateInvoiceNo(scope);
  const products = await buildProducts(data.products, data.taxPercent || 0);
  const { subtotal, taxAmount, total } = computeTotals(products);

  const invoice = await SaleInvoiceModel.create({
    invoiceNumber,
    invoiceDate,
    customerId: data.customerId,
    warehouseId: data.warehouseId,
    receiverName: data.receiverName || null,
    products,
    subtotal,
    taxPercent: data.taxPercent || 0,
    taxAmount,
    taxRecoverable: data.taxRecoverable !== false,
    total,
    shippingAddress: data.shippingAddress || null,
    deliveryDate: toDateOnly(data.deliveryDate),
    deliveryStatus: "Pending",
    stockApplied: false,
    paymentStatus: "Pending",
    paymentHistory: [],
    notes: data.notes || null,
    // The ledger is single-currency: every document is in the business currency.
    currency: await getTenantCurrency(scope),
    convertedFromQuotationId: data.convertedFromQuotationId || null,
    convertedFromQuoteNumber: data.convertedFromQuoteNumber || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  // Invoice create is the billing event (AR / Revenue / VAT). Stock and
  // COGS wait until Delivered — In Transit is tracking only. Cancel while
  // still Pending/InTransit reverses this journal; stock was never taken.
  const accountsReceivable = await ensureAccountsReceivable(scope, createdBy);
  const revenueAccount = await getRevenueAccount(scope);
  const vatLines = [];
  if (taxAmount) {
    const vatPayable = await ensureVatPayable(scope, createdBy);
    vatLines.push({ accountId: String(vatPayable._id), debit: 0, credit: taxAmount });
  }
  await createJournalEntry({
    tenant: scope,
    createdBy,
    // Booked on the invoice date, so VAT and revenue land in its period.
    date: invoiceDate,
    memo: `Sale Invoice ${invoiceNumber}`,
    lines: [
      { accountId: String(accountsReceivable._id), debit: total, credit: 0 },
      { accountId: String(revenueAccount._id), debit: 0, credit: subtotal },
      ...vatLines,
    ],
  });

  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: SaleInvoiceListOptions = {}
): Promise<{ totalCount: number; result: saleInvoiceDto[] }> => {
  const startIndex = (page - 1) * limit;
  const start = options.fromDate ? toDateOnly(options.fromDate) : null;
  let end: Date | null = null;
  if (options.toDate) {
    end = toDateOnly(options.toDate);
    end.setUTCHours(23, 59, 59, 999);
  }
  const search = await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"], kind: "customer" }], "sale_invoice");
  const dateMatch = saleDateMatch(start, end);
  const query: Record<string, unknown> = {
    ...filter,
    ...buildExactFilters(options as Record<string, unknown>, {
      customerId: "customerId",
      deliveryStatus: "deliveryStatus",
      paymentStatus: "paymentStatus",
    }),
    // $and so the search's own $or and the date's $or don't overwrite each other.
    ...([search, dateMatch].some((c) => Object.keys(c).length)
      ? { $and: [search, dateMatch].filter((c) => Object.keys(c).length) }
      : {}),
  };

  const { data, count } = await pageWithCount(SaleInvoiceModel, query, { createdAt: -1 }, startIndex, limit, (c) => {
    for (const [field, select] of POPULATE) c = c.populate(field, select);
    return c;
  });

  const result = mapDbListToDtoList(data);
  const creditedByInvoice = await getCreditedAmounts(result.map((r) => r.id));
  for (const dto of result) applyReturnFigures(dto, creditedByInvoice.get(dto.id) || 0);

  return { totalCount: count, result };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<saleInvoiceDto | null> => {
  let cursor = SaleInvoiceModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
  const data = await cursor.lean();
  if (!data) return null;

  const dto = mapDbToDto(data);
  const creditNotes = await CreditNoteModel.find({ originalInvoiceId: id, status: { $ne: "Voided" } }).populate("products.variantId", "variantName").lean();
  applyReturnFigures(dto, creditNotes.filter((cn) => cn.status === "Applied").reduce((sum, cn) => sum + (cn.total || 0), 0));
  dto.returnedItems = creditNotes.flatMap((cn) =>
    (cn.products || []).map((line) => {
      const qty = Number(line.qty) || 0;
      const price = Number(line.price) || 0;
      const subtotal = round2(qty * price);
      const taxPercent =
        line.taxPercent !== undefined && line.taxPercent !== null ? line.taxPercent : cn.taxPercent ?? null;
      const taxAmount =
        line.taxAmount != null ? Number(line.taxAmount) || 0 : round2(subtotal * ((Number(taxPercent) || 0) / 100));
      return {
        cnId: String(cn._id),
        cnNumber: cn.cnNumber || null,
        cnStatus: cn.status || null,
        date: formatDateOnly(cn.date),
        reason: cn.reason || null,
        variantId: String(line.variantId?._id || line.variantId),
        productName: line.productName || null,
        qty,
        price,
        unit: line.unit || null,
        costPrice: line.costPrice ?? 0,
        taxPercent,
        taxAmount,
        subtotal,
        lineTotal: round2(subtotal + taxAmount),
      };
    })
  );
  return dto;
};

// Used by Customer's derived-balance calc — every invoice for a customer,
// unpaginated, raw totals only.
const getRawByCustomer = async (customerId: string, filter: Record<string, unknown>) => {
  return SaleInvoiceModel.find({ customerId, ...filter });
};

const sumAmounts = (rows: { amount?: number | null }[] | null | undefined): number =>
  (rows || []).reduce((sum, p) => sum + (p.amount || 0), 0);

// Cash the customer has handed over and not been given back.
const netCashReceived = (invoice: { paymentHistory?: any; refundHistory?: any }): number =>
  round2(sumAmounts(invoice.paymentHistory) - sumAmounts(invoice.refundHistory));

/**
 * Exact reverse of the billing entry posted at create (AR / Revenue / VAT),
 * plus COGS when stock had already left. Used by Cancel and by Delete of an
 * invoice that was never cancelled, so neither leaves revenue or a
 * receivable behind in the ledger.
 */
const postBillingReversal = async (
  invoice: { invoiceNumber?: string | null; subtotal?: number | null; taxAmount?: number | null; total?: number | null; products?: any },
  scope: TenantScope,
  actor: string,
  hadStockApplied: boolean,
  label: string,
  reason?: string | null
): Promise<void> => {
  const accountsReceivable = await ensureAccountsReceivable(scope, actor);
  const revenueAccount = await getRevenueAccount(scope);
  const vatLines = [];
  if (invoice.taxAmount) {
    const vatPayable = await ensureVatPayable(scope, actor);
    vatLines.push({ accountId: String(vatPayable._id), debit: invoice.taxAmount, credit: 0 });
  }
  // Reverse COGS only when stock had already left (legacy invoices that
  // posted COGS at create, or any path that set stockApplied). New
  // invoices cancelled from Pending/InTransit never posted COGS.
  const cogsLines = [];
  if (hadStockApplied) {
    const cogs = goodsCost((invoice.products || []) as { qty?: number | null; costPrice?: number | null }[]);
    if (cogs > 0) {
      const inventoryAccount = await ensureInventory(scope, actor);
      const cogsAccount = await ensureCostOfGoodsSold(scope, actor);
      cogsLines.push(
        { accountId: String(inventoryAccount._id), debit: cogs, credit: 0 },
        { accountId: String(cogsAccount._id), debit: 0, credit: cogs }
      );
    }
  }
  await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: new Date(),
    memo: withReason(`Sale Invoice ${invoice.invoiceNumber} — ${label}`, reason),
    reversalReason: reason || null,
    lines: [
      { accountId: String(revenueAccount._id), debit: invoice.subtotal || 0, credit: 0 },
      ...vatLines,
      { accountId: String(accountsReceivable._id), debit: 0, credit: invoice.total || 0 },
      ...cogsLines,
    ],
  });
};

/**
 * Editing the lines of an open invoice changes what was billed, so the
 * AR / Revenue / VAT entry posted at create must move by the difference —
 * otherwise the ledger keeps the old figures and a later Cancel reverses
 * the new ones, leaving the books off.
 */
const postBillingAdjustment = async (
  invoiceNumber: string | null | undefined,
  before: { subtotal: number; taxAmount: number; total: number },
  after: { subtotal: number; taxAmount: number; total: number },
  scope: TenantScope,
  actor: string
): Promise<void> => {
  const dSubtotal = round2(after.subtotal - before.subtotal);
  const dTax = round2(after.taxAmount - before.taxAmount);
  const dTotal = round2(dSubtotal + dTax);
  if (!dSubtotal && !dTax) return;

  const lines: { accountId: string; debit: number; credit: number }[] = [];
  const side = (accountId: string, amount: number, debitWhenPositive: boolean) => {
    if (!amount) return;
    const abs = Math.abs(amount);
    const debit = amount > 0 === debitWhenPositive;
    lines.push({ accountId, debit: debit ? abs : 0, credit: debit ? 0 : abs });
  };
  const accountsReceivable = await ensureAccountsReceivable(scope, actor);
  side(String(accountsReceivable._id), dTotal, true);
  const revenueAccount = await getRevenueAccount(scope);
  side(String(revenueAccount._id), dSubtotal, false);
  if (dTax) {
    const vatPayable = await ensureVatPayable(scope, actor);
    side(String(vatPayable._id), dTax, false);
  }
  if (lines.length < 2) return;
  await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: new Date(),
    memo: `Sale Invoice ${invoiceNumber} — amended`,
    lines,
  });
};

const update = async (
  id: string,
  data: Partial<CreateSaleInvoiceInput>,
  filter: Record<string, unknown>,
  actor: string
): Promise<SaleInvoiceResult> => {
  const invoice = await SaleInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }
  // A tax % change without new lines re-prices the current lines (it used
  // to be ignored unless the products were sent too).
  if (
    data.taxPercent !== undefined &&
    data.products === undefined &&
    Number(data.taxPercent || 0) !== Number(invoice.taxPercent || 0)
  ) {
    data.products = (invoice.products || []).map((l) => ({
      variantId: String(l.variantId),
      productName: l.productName || undefined,
      qty: Number(l.qty) || 0,
      price: Number(l.price) || 0,
      unit: l.unit || undefined,
      batchId: l.batchId ? String(l.batchId) : undefined,
      taxPercent: l.taxPercent ?? null,
    }));
  }
  // deliveryStatus itself is deliberately never touched here — it only ever
  // changes through updateDeliveryStatus (the dedicated PATCH). Non-stock
  // fields stay editable at any status. Products are frozen once Delivered
  // (stock/COGS already posted) or Cancelled.
  if (
    data.products !== undefined &&
    (invoice.deliveryStatus === "Delivered" || invoice.deliveryStatus === "Cancelled")
  ) {
    return { errorCode: "invalid_status", result: null };
  }

  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };
  await validateSaleInput(data, scope, false);
  if (data.customerId !== undefined && String(data.customerId) !== String(invoice.customerId)) {
    await assertActiveParty(CustomerModel, data.customerId, scope, "Customer");
  }

  // Moving the invoice to another customer moves the debt with it — only
  // allowed while nothing has been delivered, paid or credited against it.
  if (data.customerId !== undefined && String(data.customerId) !== String(invoice.customerId)) {
    const credited = await CreditNoteModel.exists({ originalInvoiceId: invoice._id, status: { $ne: "Voided" } });
    if (invoice.stockApplied || (invoice.paymentHistory || []).length || (invoice.refundHistory || []).length || credited) {
      invalid("The customer can't be changed once the invoice is delivered, paid or has a credit note.");
    }
  }

  // New lines, or the same lines moved to another warehouse, must fit in what
  // that warehouse has free (an open invoice holds its stock there).
  const movesWarehouse =
    data.warehouseId !== undefined && String(data.warehouseId) !== String(invoice.warehouseId);
  const isOpen = !invoice.stockApplied && (invoice.deliveryStatus === "Pending" || invoice.deliveryStatus === "InTransit");
  if (data.products !== undefined || (movesWarehouse && isOpen)) {
    const newWarehouseId = data.warehouseId !== undefined ? data.warehouseId : String(invoice.warehouseId);
    const lines =
      data.products !== undefined
        ? data.products
        : toStockLines(invoice.products || []).map((l) => ({
            variantId: String(l.variantId),
            qty: l.qty,
            price: 0,
            batchId: l.batchId ? String(l.batchId) : undefined,
          }));
    const shortages = await findStockShortages(scope, newWarehouseId, lines as SaleLineInput[], id);
    if (shortages.length) {
      return { errorCode: "insufficient_stock", result: null, shortages };
    }
  }

  if (data.customerId !== undefined) invoice.customerId = data.customerId as any;
  if (data.warehouseId !== undefined) invoice.warehouseId = data.warehouseId as any;
  if (data.receiverName !== undefined) invoice.receiverName = data.receiverName;
  if (data.shippingAddress !== undefined) invoice.shippingAddress = data.shippingAddress;
  if (data.deliveryDate !== undefined) invoice.deliveryDate = data.deliveryDate ? toDateOnly(data.deliveryDate) : null;
  if (data.notes !== undefined) invoice.notes = data.notes;
  if (data.taxRecoverable !== undefined) invoice.taxRecoverable = data.taxRecoverable !== false;
  if (data.products !== undefined) {
    const effectiveTaxPercent = data.taxPercent ?? invoice.taxPercent ?? 0;
    const products = await buildProducts(data.products, effectiveTaxPercent);
    const { subtotal, taxAmount, total } = computeTotals(products);
    // The invoice can't be cut below what the customer has already paid.
    const received = netCashReceived(invoice);
    if (round2(total) < received - 0.005) {
      invalid(`The new total (${round2(total)}) is less than the ${received} already received on this invoice. Refund the difference first.`);
    }
    await postBillingAdjustment(
      invoice.invoiceNumber,
      { subtotal: invoice.subtotal || 0, taxAmount: invoice.taxAmount || 0, total: invoice.total || 0 },
      { subtotal, taxAmount, total },
      scope,
      actor
    );
    invoice.products = products as any;
    invoice.taxPercent = effectiveTaxPercent;
    invoice.subtotal = subtotal;
    invoice.taxAmount = taxAmount;
    invoice.total = total;
    if (received > 0) invoice.paymentStatus = received >= round2(total) - 0.005 ? "Paid" : "Partial";
  }

  await invoice.save();
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

// Pending ↔ InTransit is tracking only. Delivered is the moment stock
// leaves and COGS/Inventory post — locked afterwards, same as Purchase
// Invoice's Received. Cancel is allowed from Pending or InTransit and
// reverses the create() AR/Revenue/VAT journal. After Delivered, returns
// go through a Credit Note.
const updateDeliveryStatus = async (
  id: string,
  status: string,
  filter: Record<string, unknown>,
  actor: string,
  reason?: string | null
): Promise<SaleInvoiceResult> => {
  const invoice = await SaleInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }
  if (invoice.deliveryStatus === "Delivered" && status !== "Delivered") {
    return { errorCode: "invalid_status", result: null };
  }
  if (invoice.deliveryStatus === "Cancelled" && status !== "Cancelled") {
    return { errorCode: "invalid_status", result: null };
  }
  if (status === "Cancelled" && invoice.deliveryStatus !== "Pending" && invoice.deliveryStatus !== "InTransit") {
    return { errorCode: "invalid_status", result: null };
  }

  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };

  if (status === "Delivered" && !invoice.stockApplied) {
    const lines = toStockLines(invoice.products || []).map((l) => ({
      variantId: String(l.variantId),
      qty: l.qty,
      price: 0,
      batchId: l.batchId ? String(l.batchId) : undefined,
    }));
    const shortages = await findStockShortages(scope, String(invoice.warehouseId), lines, String(invoice._id));
    if (shortages.length) {
      return { errorCode: "insufficient_stock", result: null, shortages };
    }
    await applyStockForProducts(
      scope,
      String(invoice.warehouseId),
      lines,
      "subtract",
      `Sale Invoice ${invoice.invoiceNumber} — delivered`,
      actor
    );
    const cogs = goodsCost((invoice.products || []) as { qty?: number | null; costPrice?: number | null }[]);
    if (cogs > 0) {
      const inventoryAccount = await ensureInventory(scope, actor);
      const cogsAccount = await ensureCostOfGoodsSold(scope, actor);
      await createJournalEntry({
        tenant: scope,
        createdBy: actor,
        date: new Date(),
        memo: `Sale Invoice ${invoice.invoiceNumber} — delivered`,
        lines: [
          { accountId: String(cogsAccount._id), debit: cogs, credit: 0 },
          { accountId: String(inventoryAccount._id), debit: 0, credit: cogs },
        ],
      });
    }
    invoice.stockApplied = true;
  }

  if (status === "Cancelled") {
    // Cancelling reverses the billing journal — the reason goes with it.
    const cancelReason = requireReason(reason);
    invoice.cancellationReason = cancelReason;
    invoice.cancelledAt = new Date();
    const hadStockApplied = Boolean(invoice.stockApplied);
    if (hadStockApplied) {
      await applyStockForProducts(
        scope,
        String(invoice.warehouseId),
        toStockLines(invoice.products || []),
        "add",
        `Sale Invoice ${invoice.invoiceNumber} — cancelled`,
        actor
      );
      invoice.stockApplied = false;
    }

    // Any cash already received stays as a credit on the customer's
    // receivable; it is paid back through addRefund (allowed in full once
    // the invoice is cancelled).
    await postBillingReversal(invoice, scope, actor, hadStockApplied, "cancelled", cancelReason);
  }

  invoice.deliveryStatus = status as any;
  await invoice.save();
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

// Delete is allowed before stock leaves (Pending/InTransit) or after a
// Cancel. Delivered invoices stay — corrections go through a Credit Note.
// Legacy rows that already decremented stock at create still hand it back.
const deleteByID = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string,
  reason?: string | null
): Promise<SaleInvoiceResult> => {
  const invoice = await SaleInvoiceModel.findOne({ _id: id, ...filter }).lean();
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }
  if (
    invoice.deliveryStatus !== "Pending" &&
    invoice.deliveryStatus !== "InTransit" &&
    invoice.deliveryStatus !== "Cancelled"
  ) {
    return { errorCode: "invalid_status", result: null };
  }
  // Payments/refunds are posted to the ledger against this invoice — deleting
  // it would leave that cash with no document behind it.
  if ((invoice.paymentHistory || []).length || (invoice.refundHistory || []).length) {
    invalid("This invoice has payments or refunds recorded. Cancel it (and refund the customer) instead of deleting it.");
  }
  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };
  // A cancelled invoice already had its billing reversed at cancel; any other
  // one still has the AR / Revenue / VAT entry from create in the ledger.
  if (invoice.deliveryStatus !== "Cancelled") {
    await postBillingReversal(invoice, scope, actor, Boolean(invoice.stockApplied), "deleted", requireReason(reason));
  }
  if (invoice.stockApplied) {
    await applyStockForProducts(
      scope,
      String(invoice.warehouseId),
      toStockLines(invoice.products || []),
      "add",
      `Sale Invoice ${invoice.invoiceNumber} — deleted`,
      actor
    );
  }
  await SaleInvoiceModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

// Every write path is one all-or-nothing transaction: the invoice, its stock
// movements/batches and its journal commit together, or none of them do.
// A non-"success" result (e.g. insufficient_stock) also rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const updateDeliveryStatusTx = transactional(updateDeliveryStatus);
const addPaymentTx = transactional(addPayment);
const addRefundTx = transactional(addRefund);
const deleteByIDTx = transactional(deleteByID);

export {
  createTx as create,
  getAll,
  get,
  getReceivables,
  getCollectedTaxReport,
  getRawByCustomer,
  updateTx as update,
  updateDeliveryStatusTx as updateDeliveryStatus,
  addPaymentTx as addPayment,
  addRefundTx as addRefund,
  deleteByIDTx as deleteByID,
  getCreditedAmounts,
  applyReturnFigures,
};

// Lets the start-up warm-up build the open-invoice summary of every tenant.
registerOpenKind(
  { invoiceModel: SaleInvoiceModel, noteModel: CreditNoteModel, sortDate: { $ifNull: ["$invoiceDate", "$createdAt"] } },
  { kind: "sale", baseMatch: { deliveryStatus: { $ne: "Cancelled" } } }
);
