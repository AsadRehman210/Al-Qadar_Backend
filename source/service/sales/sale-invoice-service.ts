import { splitOpenInvoices, registerOpenKind } from "../../utility/helper/open-balances";

import { isExplicitlyNotVatRegistered } from "../finance/vat-config-service";
import { assertActiveWarehouses, assertActiveVariants, assertActiveParty } from "../warehouse/active-guard";
import { getTenantCurrency } from "../account/account-service";
import { transactional, inTransaction } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { invalid, assertInTenant, assertAllInTenant, validateLines, percent, notInFuture, positiveMoney, validateReportDate } from "../../utility/helper/input-guard";
import { fillProductNames } from "../../utility/helper/line-names";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { QuotationModel } from "../../model/sales/quotation-model";
import { SaleInvoiceModel, saleDateMatch } from "../../model/sales/sale-invoice-model";
import { listOpenAssetSaleReceivables } from "../asset/asset-sale-receivable";
import { asOfEnd, upTo } from "../../utility/helper/as-of";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { CustomerModel } from "../../model/sales/customer-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { saleInvoiceDto } from "../../utility/dtos/sales/sale-invoice-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/sales/sale-invoice-mapper";
import { pageWithCount, buildSearchCondition, buildExactFilters, buildRefSearch } from "../../utility/helper/list-query";
import { sumOpeningPayments } from "../../utility/helper/customer-balance";
import { adjustStock } from "../warehouse/stock-level-service";
import { consumeBatch, releaseBatch, consumeFefoBatches } from "../inventory/stock-batch-service";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { getAvailableByBatch, getAvailableMapForWarehouse, lockStockRows } from "./stock-reservation";
import { createJournalEntry, withReason, requireReason } from "../finance/journal-service";
import { ensureAccountsReceivable, ensureVatPayable, ensureInventory, ensureCostOfGoodsSold } from "../../utility/helper/finance-accounts";
import { toDateOnly, formatDateOnly } from "../../utility/helper/date-only";

// most open invoices ever loaded for one request
const OPEN_ROWS_CAP = 50000;

const POPULATE: [string, string][] = [
  ["customerId", "name"],
  ["warehouseId", "name"],
  ["products.variantId", "variantName sku"],
];

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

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

const getCashOrBankAccount = async (scope: TenantScope, method: string | undefined, bankAccountId?: string | null) => {
  // A named bank account posts to its own ledger account — previously every
  // non-cash receipt landed in 1010 whichever bank the money really went to.
  if (bankAccountId) {
    const bank = await BankAccountModel.findOne({
      _id: bankAccountId,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      status: "Active",
    }).lean();
    const chart = bank?.chartAccountId ? await ChartOfAccountModel.findById(bank.chartAccountId).lean() : null;
    if (!chart) invalid("The selected bank account was not found, is inactive, or has no ledger account.");
    return chart!;
  }
  const code = method === "Cash" ? "1000" : "1010";
  const account = await ChartOfAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, code }).lean();
  if (!account) {
    throw new Error(`Chart of Accounts is missing code ${code} for this tenant.`);
  }
  return account;
};

// Only an Applied credit note is a real, financially-recognized credit —
// Draft/Approved haven't posted their journal entry yet, and Voided never
// will. Bulk version powers getAll (one query for a whole page); the single-
// invoice callers below just read the one entry back out of the same map.
const getCreditedAmounts = async (invoiceIds: string[], asOf: Date | null = null): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  if (!invoiceIds.length) return map;
  const notes = await CreditNoteModel.find({
    originalInvoiceId: { $in: invoiceIds },
    status: "Applied",
    ...(asOf ? { date: { $lte: asOf } } : {}),
  }).lean();
  for (const note of notes) {
    const key = String(note.originalInvoiceId);
    map.set(key, (map.get(key) || 0) + (note.total || 0));
  }
  return map;
};

// Attaches creditedAmount/refundDue/refundedAmount onto an already-mapped
// dto — paymentHistory only ever holds real cash now (see credit-note-
// service.ts's updateStatus), so paidAmount here is pure cash received.
// Floating-point subtraction across several payment/credit amounts can land
// a hair off zero (e.g. 0.049999999999998934) — rounded to cents so a fully
// settled invoice never shows a phantom balance/refund due to binary
// float imprecision.
const round2 = (n: number): number => Math.round(n * 100) / 100;

const applyReturnFigures = (dto: saleInvoiceDto, creditedAmount: number): saleInvoiceDto => {
  const paidAmount = (dto.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const refundedAmount = (dto.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  // A cancelled invoice bills nothing: no balance is due, and whatever was paid is refundable.
  const netTotal = dto.deliveryStatus === "Cancelled" ? 0 : (dto.total || 0) - creditedAmount;
  dto.creditedAmount = round2(creditedAmount);
  dto.balanceDue = round2(Math.max(0, netTotal - paidAmount));
  dto.refundDue = round2(Math.max(0, paidAmount - netTotal - refundedAmount));
  dto.refundedAmount = round2(refundedAmount);
  dto.paidAmount = round2(paidAmount);
  // paymentStatus is recomputed here rather than trusted from the stored
  // field — the stored value only ever updates inside addPayment, so it goes
  // stale the moment a credit note changes what's actually owed. "Paid" is
  // reserved for genuinely settled (nothing owed either direction); an
  // invoice sitting on an unpaid refund is still "Partial", never "Paid" —
  // showing Paid there would read as "nothing left to resolve" when the
  // business still owes the customer money back.
  if (paidAmount === 0) dto.paymentStatus = "Pending";
  else if (dto.balanceDue > 0 || dto.refundDue > 0) dto.paymentStatus = "Partial";
  else dto.paymentStatus = "Paid";
  return dto;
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

export interface StockShortage {
  variantId: string;
  variantName: string | null;
  sku: string | null;
  available: number;
  requested: number;
  // Present only for a batch-level shortage (a line's chosen batch doesn't
  // have enough remainingQty) — absent for the aggregate warehouse-level check.
  batchId?: string;
}

interface SaleInvoiceResult {
  errorCode: "success" | "not_found" | "invalid_status" | "exceeds_balance" | "exceeds_refund" | "insufficient_stock";
  result: saleInvoiceDto | null;
  shortages?: StockShortage[];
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

  const shortages: StockShortage[] = [];
  for (const [variantId, requested] of requestedByVariant) {
    const available = availableMap.get(variantId) || 0;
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
      const available = batch && sameWarehouse ? batchAvailable.get(batchId) || 0 : 0;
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
  if (isCreate || data.products !== undefined) validateLines(data.products as any, { moneyPrice: true });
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
          .map((b: any) => `${b.batchNo || "batch"} (expired ${String(b.expiryDate?.toISOString?.() || b.expiryDate).slice(0, 10)})`)
          .join(", ");
        invalid(`Expired stock can't be sold: ${names}. Pick another batch.`);
      }
    }
    const missing = data.products.filter((l) => !l.unit);
    if (missing.length) {
      const vs = await VariantModel.find({ _id: { $in: missing.map((l) => l.variantId) } }).select("unit").lean();
      const unitOf = new Map(vs.map((v: any) => [String(v._id), v.unit]));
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

// The "Collected Tax" module's own view — every Sale Invoice's output VAT
// (tax is recognized at creation, not a later status — see create() above),
// with the total across every matching invoice, not just the current page.
const getCollectedTaxReport = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; customerId?: string; fromDate?: string; toDate?: string } = {}
): Promise<{ totalCount: number; totalTaxAmount: number; result: saleInvoiceDto[] }> => {
  // Output VAT by period, the same way the ledger books it: an invoice counts
  // on its invoice date; a cancellation and a credit note each count (as a
  // minus) on their own date — a later return never rewrites an earlier,
  // possibly already filed, period. The total therefore matches VAT Payable
  // movements in the VAT Summary for the same range.
  const start = options.fromDate ? toDateOnly(options.fromDate) : null;
  let end: Date | null = null;
  if (options.toDate) {
    end = toDateOnly(options.toDate);
    end.setUTCHours(23, 59, 59, 999);
  }
  const range: Record<string, unknown> = {};
  if (start) range.$gte = start;
  if (end) range.$lte = end;
  const hasRange = Object.keys(range).length > 0;

  const invoiceSearch = await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"], kind: "customer" }], "sale_invoice");
  const customerFilter = buildExactFilters(options as Record<string, unknown>, { customerId: "customerId" });

  // Invoices billed in the period. Old invoices cancelled before cancelledAt
  // existed never had a dated reversal row, so they stay out (as before).
  const billed = await SaleInvoiceModel.find({
    ...filter,
    ...customerFilter,
    taxAmount: { $gt: 0 },
    $and: [
      saleDateMatch(start, end),
      { $or: [{ deliveryStatus: { $ne: "Cancelled" } }, { cancelledAt: { $ne: null } }] },
      invoiceSearch,
    ].filter((c) => Object.keys(c).length),
  })
    .populate("customerId", "name")
    .lean();

  const cancelled = await SaleInvoiceModel.find({
    ...filter,
    ...customerFilter,
    ...invoiceSearch,
    taxAmount: { $gt: 0 },
    deliveryStatus: "Cancelled",
    cancelledAt: hasRange ? range : { $ne: null },
  })
    .populate("customerId", "name")
    .lean();

  const noteSearch = await buildRefSearch(options.search, ["cnNumber"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"] }]);
  const notes = await CreditNoteModel.find({
    ...filter,
    ...customerFilter,
    ...noteSearch,
    status: "Applied",
    taxAmount: { $gt: 0 },
    ...(hasRange ? { date: range } : {}),
  })
    .populate("customerId", "name")
    .populate("originalInvoiceId", "invoiceNumber")
    .lean();

  const customerName = (c: any) => (c && typeof c === "object" ? c.name || null : null);
  const customerIdOf = (c: any) => (c && typeof c === "object" ? String(c._id) : c ? String(c) : null);
  const rows: saleInvoiceDto[] = [
    ...billed.map((inv) => {
      const dto = mapDbToDto(inv as any);
      dto.source = "invoice";
      return dto;
    }),
    ...cancelled.map(
      (inv: any) =>
        ({
          id: `cancel-${inv._id}`,
          invoiceNumber: inv.invoiceNumber || null,
          customerId: customerIdOf(inv.customerId),
          customerName: customerName(inv.customerId),
          date: formatDateOnly(inv.cancelledAt),
          subtotal: -round2(inv.subtotal || 0),
          taxAmount: -round2(inv.taxAmount || 0),
          total: -round2(inv.total || 0),
          currency: inv.currency || null,
          source: "cancellation",
        }) as saleInvoiceDto
    ),
    ...notes.map(
      (n: any) =>
        ({
          id: `cn-${n._id}`,
          invoiceNumber: n.cnNumber || null,
          originalInvoiceNumber: n.originalInvoiceId?.invoiceNumber || null,
          customerId: customerIdOf(n.customerId),
          customerName: customerName(n.customerId),
          date: formatDateOnly(n.date),
          subtotal: -round2(n.subtotal || 0),
          taxAmount: -round2(n.taxAmount || 0),
          total: -round2(n.total || 0),
          currency: n.currency || null,
          source: "credit_note",
        }) as saleInvoiceDto
    ),
  ].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  const startIndex = (page - 1) * limit;
  return {
    totalCount: rows.length,
    totalTaxAmount: round2(rows.reduce((sum, r) => sum + (Number(r.taxAmount) || 0), 0)),
    result: rows.slice(startIndex, startIndex + limit),
  };
};

// The real Accounts Receivable view — every Sale Invoice actually still
// owed on (balanceDue > 0) or owing a refund back (refundDue > 0), plus any
// uncollected customer opening balance — not a separate manually-entered
// "Customer Invoice" record type. Filtering happens after the return-figures
// pass since balanceDue/refundDue only exist once credits are factored in.
const getReceivables = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; customerId?: string; asOf?: string } = {}
): Promise<{ totalCount: number; totalBalanceDue: number; totalRefundDue: number; result: saleInvoiceDto[] }> => {
  // "As of": what was owed at the end of that day — invoices dated later are
  // left out, and payments, refunds and credit notes dated later are not yet
  // counted. (A cancelled invoice stays out: its cancellation date is not kept.)
  const cutoff = asOfEnd(validateReportDate(options.asOf, "As of date"));
  const asOfView = (dto: saleInvoiceDto) => {
    if (!cutoff) return dto;
    dto.paymentHistory = upTo(dto.paymentHistory, cutoff);
    dto.refundHistory = upTo(dto.refundHistory, cutoff);
    return dto;
  };
  const query = {
    ...filter,
    deliveryStatus: { $ne: "Cancelled" },
    ...(cutoff ? { $and: [saleDateMatch(null, cutoff)] } : {}),
    ...(await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"], kind: "customer" }], "sale_invoice")),
    ...buildExactFilters(options as Record<string, unknown>, { customerId: "customerId" }),
  };

  // No populate here: only the rows of the requested page are populated
  // (below) — populating every invoice of the tenant made this slow.
  // Line items aren't needed to work out what's owed — leaving them out
  // keeps this all-invoices read light.
  // Without an "as of" date the database does the heavy lifting (see
  // open-balances.ts): only credited invoices + the newest open page rows are
  // loaded, the rest is totalled in the database.
  const startIndexForSplit = (page - 1) * limit;
  const SALE_OPEN_SUMMARY = { kind: "sale" as const, baseMatch: { deliveryStatus: { $ne: "Cancelled" } } };
  registerOpenKind(
    { invoiceModel: SaleInvoiceModel as any, noteModel: CreditNoteModel as any, sortDate: { $ifNull: ["$invoiceDate", "$createdAt"] } },
    SALE_OPEN_SUMMARY
  );
  const split = cutoff
    ? null
    : await splitOpenInvoices({
        invoiceModel: SaleInvoiceModel as any,
        noteModel: CreditNoteModel as any,
        scope: filter,
        query,
        sortDate: { $ifNull: ["$invoiceDate", "$createdAt"] },
        topN: Math.min(OPEN_ROWS_CAP, startIndexForSplit + limit),
        summary: options.search || options.customerId ? undefined : SALE_OPEN_SUMMARY,
      });
  const data = split
    ? await SaleInvoiceModel.find({
        $or: [
          { ...query, _id: { $in: split.creditedIds } },
          { _id: { $in: split.aTopIds } },
        ],
      } as any)
        .select("-products")
        .sort({ createdAt: -1 })
        .lean()
    : await SaleInvoiceModel.find(query as any).select("-products").sort({ createdAt: -1 }).lean();
  const aIds = new Set(split ? split.aTopIds : []);

  const mapped = mapDbListToDtoList(data);
  const creditedByInvoice = await getCreditedAmounts(mapped.map((r) => r.id), cutoff);
  for (const dto of mapped) {
    applyReturnFigures(asOfView(dto), creditedByInvoice.get(dto.id) || 0);
    dto.source = "invoice";
  }

  const open = mapped.filter((d) => (d.balanceDue || 0) > 0 || (d.refundDue || 0) > 0);

  const customerQuery: Record<string, unknown> = {
    ...filter,
    openingBalance: { $gt: 0 },
    ...buildExactFilters(options as Record<string, unknown>, { customerId: "_id" }),
  };
  if (options.search) {
    Object.assign(customerQuery, buildSearchCondition(options.search, ["name", "phone"]));
  }
  const customers = await CustomerModel.find(customerQuery)
    .select("name openingBalance openingBalanceDate openingPaymentHistory createdAt adminId merchantId")
    .lean();

  // One lookup per tenant, not one per opening-balance row.
  const currencyCache = new Map<string, string>();
  const currencyFor = async (adminId: unknown, merchantId: unknown): Promise<string> => {
    const key = `${adminId || ""}|${merchantId || ""}`;
    if (!currencyCache.has(key)) {
      currencyCache.set(key, await getTenantCurrency({ adminId: adminId ? String(adminId) : null, merchantId: merchantId ? String(merchantId) : null }));
    }
    return currencyCache.get(key) as string;
  };

  const openingRows: saleInvoiceDto[] = [];
  for (const c of customers) {
    const openedOn = (c as any).openingBalanceDate || c.createdAt;
    if (cutoff && openedOn && new Date(openedOn).getTime() > cutoff.getTime()) continue;
    const remaining = round2((Number(c.openingBalance) || 0) - sumOpeningPayments(upTo(c.openingPaymentHistory as any, cutoff)));
    if (remaining <= 0) continue;
    if (options.customerId && String(c._id) !== String(options.customerId)) continue;
    openingRows.push({
      id: `opening-${c._id}`,
      invoiceNumber: "Opening balance",
      customerId: String(c._id),
      customerName: c.name || null,
      date: formatDateOnly((c as any).openingBalanceDate || c.createdAt),
      balanceDue: remaining,
      refundDue: 0,
      currency: await currencyFor(c.adminId, c.merchantId),
      source: "opening",
      total: remaining,
      paymentStatus: "Pending",
    });
  }

  // Assets sold on credit are receivables too (cleared from the asset's page).
  const assetSaleRows = (await listOpenAssetSaleReceivables(filter, options, cutoff)) as saleInvoiceDto[];

  // Newest first — latest receivable (invoice, asset sale or opening balance) on top.
  const merged = [...openingRows, ...open, ...assetSaleRows].sort((a, b) => {
    const ad = a.date || "";
    const bd = b.date || "";
    return String(bd).localeCompare(String(ad));
  });

  // Rows the database already totalled (aIds) are not summed twice.
  const counted = merged.filter((d) => !aIds.has(d.id as string));
  const totalBalanceDue = round2(counted.reduce((sum, d) => sum + (d.balanceDue || 0), 0) + (split?.aBalanceDue || 0));
  const totalRefundDue = round2(counted.reduce((sum, d) => sum + (d.refundDue || 0), 0) + (split?.aRefundDue || 0));
  const totalCountAll = counted.length + (split?.aCount || 0);

  const startIndex = (page - 1) * limit;
  const pageRows = merged.slice(startIndex, startIndex + limit);
  // Populate (party / warehouse names…) just this page's invoices.
  const pageInvoiceIds = pageRows.filter((r) => r.source === "invoice").map((r) => r.id);
  const populatedById = new Map<string, ReturnType<typeof mapDbToDto>>();
  if (pageInvoiceIds.length) {
    let cursor = SaleInvoiceModel.find({ _id: { $in: pageInvoiceIds } });
    for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
    for (const doc of await cursor.lean()) {
      const dto = mapDbToDto(doc);
      applyReturnFigures(asOfView(dto), creditedByInvoice.get(dto.id) || 0);
      dto.source = "invoice";
      populatedById.set(dto.id, dto);
    }
  }
  const result = pageRows.map((r) => (r.source === "invoice" && r.id ? populatedById.get(r.id) || r : r));

  return { totalCount: split ? totalCountAll : merged.length, totalBalanceDue, totalRefundDue, result };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<saleInvoiceDto | null> => {
  let cursor = SaleInvoiceModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  if (!data) return null;

  const dto = mapDbToDto(data);
  const creditNotes = await CreditNoteModel.find({ originalInvoiceId: id, status: { $ne: "Voided" } }).populate("products.variantId", "variantName").lean();
  applyReturnFigures(dto, creditNotes.filter((cn) => cn.status === "Applied").reduce((sum, cn) => sum + (cn.total || 0), 0));
  dto.returnedItems = creditNotes.flatMap((cn) =>
    (cn.products || []).map((line: any) => {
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

// Records a payment, recomputes paymentStatus, posts the AR-clearing entry.
/** A payment or refund can't be dated before the invoice it belongs to. */
const assertNotBeforeInvoice = (date: unknown, invoice: { invoiceDate?: unknown; createdAt?: unknown }, label: string): void => {
  const d = String(toDateOnly(date as any) instanceof Date ? (toDateOnly(date as any) as Date).toISOString() : date).slice(0, 10);
  const ref: any = invoice.invoiceDate || invoice.createdAt;
  const inv = String(ref?.toISOString?.() || ref || "").slice(0, 10);
  if (inv && d && d < inv) invalid(`${label} can't be before the invoice date (${inv}).`);
};

const addPayment = async (
  id: string,
  data: { date: string; amount: number; method?: string; reference?: string; bankAccountId?: string | null },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<SaleInvoiceResult> => {
  positiveMoney((data as { amount?: unknown }).amount, "Amount");
  notInFuture(data.date, "Date");
  const invoice = await SaleInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }
  if (invoice.deliveryStatus === "Cancelled") {
    invalid("This invoice is cancelled — no payment can be recorded against it.");
  }
  assertNotBeforeInvoice(data.date, invoice, "Payment date");

  const paidToDate = (invoice.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const creditedAmount = (await getCreditedAmounts([id])).get(id) || 0;
  const balanceDue = (invoice.total || 0) - creditedAmount - paidToDate;
  if (data.amount > balanceDue) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };

  const accountsReceivable = await ensureAccountsReceivable(scope, createdBy);
  const cashOrBank = await getCashOrBankAccount(scope, data.method, data.bankAccountId);
  await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: `Payment received — Invoice ${invoice.invoiceNumber}`,
    lines: [
      { accountId: String(cashOrBank._id), debit: data.amount, credit: 0 },
      { accountId: String(accountsReceivable._id), debit: 0, credit: data.amount },
    ],
  });

  invoice.paymentHistory = [
    ...(invoice.paymentHistory || []),
    { date: toDateOnly(data.date), amount: data.amount, method: data.method || null, reference: data.reference || null },
  ] as any;
  const newPaid = paidToDate + data.amount;
  invoice.paymentStatus = newPaid >= (invoice.total || 0) - creditedAmount ? "Paid" : "Partial";

  await invoice.save();
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

// Records cash actually handed back to the customer — the other half of the
// return story addPayment doesn't cover. Only ever allowed up to whatever
// they're really owed right now (paid so far, net of credits already
// applied and any refund already paid out), recomputed fresh every call so
// two refunds in a row can never together exceed what's actually due.
const addRefund = async (
  id: string,
  data: { date: string; amount: number; method?: string; reference?: string; bankAccountId?: string | null },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<SaleInvoiceResult> => {
  positiveMoney((data as { amount?: unknown }).amount, "Amount");
  notInFuture(data.date, "Date");
  const invoice = await SaleInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }

  assertNotBeforeInvoice(data.date, invoice, "Refund date");
  const paidToDate = (invoice.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const refundedToDate = (invoice.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const creditedAmount = (await getCreditedAmounts([id])).get(id) || 0;
  // A cancelled invoice bills nothing, so everything paid is refundable.
  const netTotal = invoice.deliveryStatus === "Cancelled" ? 0 : (invoice.total || 0) - creditedAmount;
  const refundDue = paidToDate - netTotal - refundedToDate;
  if (data.amount > refundDue) {
    return { errorCode: "exceeds_refund", result: null };
  }

  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };

  const accountsReceivable = await ensureAccountsReceivable(scope, createdBy);
  const cashOrBank = await getCashOrBankAccount(scope, data.method, data.bankAccountId);
  await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: `Refund paid — Invoice ${invoice.invoiceNumber}`,
    lines: [
      { accountId: String(accountsReceivable._id), debit: data.amount, credit: 0 },
      { accountId: String(cashOrBank._id), debit: 0, credit: data.amount },
    ],
  });

  invoice.refundHistory = [
    ...(invoice.refundHistory || []),
    { date: toDateOnly(data.date), amount: data.amount, method: data.method || null, reference: data.reference || null },
  ] as any;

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
  { invoiceModel: SaleInvoiceModel as any, noteModel: CreditNoteModel as any, sortDate: { $ifNull: ["$invoiceDate", "$createdAt"] } },
  { kind: "sale", baseMatch: { deliveryStatus: { $ne: "Cancelled" } } }
);
