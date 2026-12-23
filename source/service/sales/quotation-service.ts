import { getTenantCurrency } from "../account/account-service";
import { assertActiveWarehouses, assertActiveVariants, assertActiveParty } from "../warehouse/active-guard";
import { transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { assertInTenant, assertAllInTenant, validateLines, notInPast, percent } from "../../utility/helper/input-guard";
import { fillProductNames } from "../../utility/helper/line-names";
import { CustomerModel } from "../../model/sales/customer-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { QuotationModel } from "../../model/sales/quotation-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { quotationDto } from "../../utility/dtos/sales/quotation-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/sales/quotation-mapper";
import { buildExactFilters, buildRefSearch } from "../../utility/helper/list-query";
import { formatDateOnly } from "../../utility/helper/date-only";

const POPULATE: [string, string][] = [
  ["customerId", "name"],
  ["warehouseId", "name"],
  ["lines.variantId", "variantName sku"],
];

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

export interface QuotationListOptions {
  search?: string;
  customerId?: string;
  status?: string;
}

interface QuoteLineInput {
  variantId: string;
  productName?: string;
  qty: number;
  price: number;
  unit?: string;
  // Which batch this line was quoted against — reference only (costing,
  // expiry). Never reserved/consumed here; a quotation never moves stock.
  batchId?: string;
  // undefined/null = use the quotation's own taxPercent; set = this line's
  // own override. Same "same for all" vs "different per product" flow as
  // Sale/Purchase Invoice.
  taxPercent?: number | null;
}

// Every line's own effective rate — its own override if set, otherwise the
// invoice-level rate. Mirrors Sale/Purchase Invoice's identical helper exactly.
const effectiveLineTaxPercent = (line: { taxPercent?: number | null }, invoiceTaxPercent: number): number =>
  line.taxPercent !== undefined && line.taxPercent !== null ? line.taxPercent : invoiceTaxPercent;

interface CreateQuotationInput {
  customerId: string;
  validUntil?: string;
  warehouseId: string;
  lines: QuoteLineInput[];
  taxPercent?: number;
  // Recoverable (true, default) vs non-recoverable (false) — same flag as
  // Sale Invoice. Copied onto the invoice at conversion time.
  taxRecoverable?: boolean;
  notes?: string;
  currency?: string;
}

interface QuotationResult {
  errorCode: "success" | "not_found" | "invalid_status" | "already_converted";
  result: quotationDto | null;
}

const generateQuoteNo = async (tenant: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: QuotationModel, field: "quoteNumber", prefix: "QUO-", pad: 6, scope: tenant });
};

// Snapshots each line's current Variant/batch cost at build time (never
// re-reads it later) so a quotation's own numbers never drift if the
// catalog price changes afterwards — same reasoning as Sale Invoice's
// buildLines, but this one never touches StockBatch/StockLevel documents:
// a quotation's batch pick is reference-only (costing/expiry) until it's
// actually converted, at which point Sale Invoice's own create() is what
// validates and consumes it for real. Also stamps each line's own computed
// taxAmount — same "same for all"/"different per product" flow as
// Sale/Purchase Invoice.
const buildLines = async (lines: QuoteLineInput[], invoiceTaxPercent = 0) => {
  const variantIds = lines.map((l) => l.variantId);
  const variants = await VariantModel.find({ _id: { $in: variantIds } }).lean();
  const byId = new Map(variants.map((v) => [String(v._id), v]));

  const batchIds = lines.map((l) => l.batchId).filter((id): id is string => Boolean(id));
  const batches = batchIds.length ? await StockBatchModel.find({ _id: { $in: batchIds } }).lean() : [];
  const batchById = new Map(batches.map((b) => [String(b._id), b]));

  return lines.map((line) => {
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
      expiryDate: batch?.expiryDate || null,
      taxPercent: line.taxPercent ?? null,
      taxAmount,
    };
  });
};

const computeTotals = (lines: { qty: number; price: number; taxAmount?: number | null }[]) => {
  const subtotal = lines.reduce((sum, l) => sum + l.qty * l.price, 0);
  const taxAmount = Math.round(lines.reduce((sum, l) => sum + (l.taxAmount || 0), 0) * 100) / 100;
  return { subtotal, taxAmount, total: subtotal + taxAmount };
};

const validateQuoteInput = async (data: Partial<CreateQuotationInput>, scope: TenantScope, isCreate: boolean) => {
  if (isCreate || data.lines !== undefined) validateLines(data.lines as any, { moneyPrice: true });
  if (data.validUntil !== undefined) notInPast(data.validUntil, "Valid until");
  percent(data.taxPercent, "Tax %");
  await assertInTenant(CustomerModel, data.customerId, scope, "Customer");
  await assertInTenant(WarehouseModel, data.warehouseId, scope, "Warehouse");
  await assertActiveWarehouses(scope, [data.warehouseId]);
  if (data.lines) {
    await assertAllInTenant(VariantModel, data.lines.map((l) => l.variantId), scope, "Product variant");
    await assertActiveVariants(scope, data.lines.map((l) => l.variantId));
    await assertAllInTenant(StockBatchModel, data.lines.map((l) => l.batchId), scope, "Stock batch");
    await fillProductNames(data.lines);
  }
};

const create = async (
  data: CreateQuotationInput,
  scope: TenantScope,
  createdBy: string
): Promise<QuotationResult> => {
  await validateQuoteInput(data, scope, true);
  await assertActiveParty(CustomerModel, data.customerId, scope, "Customer");
  const quoteNumber = await generateQuoteNo(scope);
  const lines = await buildLines(data.lines, data.taxPercent || 0);
  const { subtotal, taxAmount, total } = computeTotals(lines);

  const quotation = await QuotationModel.create({
    quoteNumber,
    customerId: data.customerId,
    validUntil: formatDateOnly(data.validUntil),
    warehouseId: data.warehouseId,
    lines,
    subtotal,
    taxPercent: data.taxPercent || 0,
    taxAmount,
    taxRecoverable: data.taxRecoverable !== false,
    total,
    // The ledger is single-currency: every document is in the business currency.
    currency: await getTenantCurrency(scope),
    status: "Draft",
    notes: data.notes || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  await populateAll(quotation);
  return { errorCode: "success", result: mapDbToDto(quotation) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: QuotationListOptions = {}
): Promise<{ totalCount: number; result: quotationDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...(await buildRefSearch(options.search, ["quoteNumber"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"] }])),
    ...buildExactFilters(options as Record<string, unknown>, { customerId: "customerId", status: "status" }),
  };

  let cursor = QuotationModel.find(query).skip(startIndex).limit(limit).sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  const count = await QuotationModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<quotationDto | null> => {
  let cursor = QuotationModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateQuotationInput>,
  filter: Record<string, unknown>
): Promise<QuotationResult> => {
  const quotation = await QuotationModel.findOne({ _id: id, ...filter });
  if (!quotation) {
    return { errorCode: "not_found", result: null };
  }
  if (quotation.status !== "Draft") {
    return { errorCode: "invalid_status", result: null };
  }
  const scope = { adminId: quotation.adminId ? String(quotation.adminId) : null, merchantId: quotation.merchantId ? String(quotation.merchantId) : null } as TenantScope;
  await validateQuoteInput(data, scope, false);
  if (data.customerId !== undefined && String(data.customerId) !== String(quotation.customerId)) {
    await assertActiveParty(CustomerModel, data.customerId, scope, "Customer");
  }

  if (data.customerId !== undefined) quotation.customerId = data.customerId as any;
  if (data.validUntil !== undefined) quotation.validUntil = formatDateOnly(data.validUntil);
  if (data.warehouseId !== undefined) quotation.warehouseId = data.warehouseId as any;
  if (data.notes !== undefined) quotation.notes = data.notes;
  if (data.taxRecoverable !== undefined) quotation.taxRecoverable = data.taxRecoverable !== false;
  if (data.lines !== undefined) {
    const effectiveTaxPercent = data.taxPercent ?? quotation.taxPercent ?? 0;
    const lines = await buildLines(data.lines, effectiveTaxPercent);
    const { subtotal, taxAmount, total } = computeTotals(lines);
    quotation.lines = lines as any;
    quotation.taxPercent = effectiveTaxPercent;
    quotation.subtotal = subtotal;
    quotation.taxAmount = taxAmount;
    quotation.total = total;
  }

  await quotation.save();
  await populateAll(quotation);
  return { errorCode: "success", result: mapDbToDto(quotation) };
};

const updateStatus = async (
  id: string,
  status: string,
  filter: Record<string, unknown>
): Promise<QuotationResult> => {
  const quotation = await QuotationModel.findOne({ _id: id, ...filter });
  if (!quotation) {
    return { errorCode: "not_found", result: null };
  }
  if (quotation.status === "Converted") {
    return { errorCode: "already_converted", result: null };
  }
  // "Converted" is only set by actually creating the sale invoice (it used
  // to be settable by hand, leaving a "converted" quote with no invoice).
  if (!["Draft", "Sent", "Accepted", "Rejected", "Expired"].includes(String(status))) {
    return { errorCode: "invalid_status", result: null };
  }
  quotation.status = status as any;
  await quotation.save();
  await populateAll(quotation);
  return { errorCode: "success", result: mapDbToDto(quotation) };
};

// Conversion is a manual flow — the frontend sends the user to a prefilled
// Add Sale Invoice form where every other field (customer, warehouse,
// product, qty, price, tax) is locked to what was quoted, and only each
// line's batch stays editable, since stock may have moved since the quote
// was made. That form's own create() call is what actually validates and
// consumes the batch/stock for real (rejecting the save if the picked batch
// no longer has enough left) — nothing here ever guesses or reserves
// anything on the quote's behalf. Once that form is submitted and a real
// SaleInvoice exists, this just links the two records together — guarded so
// a quote can only ever be marked Converted once.
const markConverted = async (
  id: string,
  invoiceId: string,
  filter: Record<string, unknown>
): Promise<QuotationResult> => {
  const quotation = await QuotationModel.findOne({ _id: id, ...filter });
  if (!quotation) {
    return { errorCode: "not_found", result: null };
  }
  if (quotation.status === "Converted") {
    // The sale invoice already claimed it — same invoice = idempotent success.
    if (String(quotation.convertedInvoiceId || "") === String(invoiceId)) {
      await populateAll(quotation);
      return { errorCode: "success", result: mapDbToDto(quotation) };
    }
    return { errorCode: "already_converted", result: null };
  }

  quotation.status = "Converted";
  quotation.convertedInvoiceId = invoiceId as any;
  await quotation.save();
  await populateAll(quotation);

  return { errorCode: "success", result: mapDbToDto(quotation) };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<QuotationResult> => {
  const quotation = await QuotationModel.findOne({ _id: id, ...filter }).lean();
  if (!quotation) {
    return { errorCode: "not_found", result: null };
  }
  if (quotation.status === "Converted") {
    return { errorCode: "invalid_status", result: null };
  }
  await QuotationModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(quotation) };
};

// Every write path is one all-or-nothing transaction (document + stock +
// journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const updateStatusTx = transactional(updateStatus);
const markConvertedTx = transactional(markConverted);
const deleteByIDTx = transactional(deleteByID);

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  updateStatusTx as updateStatus,
  markConvertedTx as markConverted,
  deleteByIDTx as deleteByID,
};
