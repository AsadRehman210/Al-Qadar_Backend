import { splitOpenInvoices, registerOpenKind } from "../../utility/helper/open-balances";

import { BusinessExpenseModel } from "../../model/finance/business-expense-model";
import { assertActiveWarehouses, assertActiveVariants, assertActiveParty } from "../warehouse/active-guard";
import { isExplicitlyNotVatRegistered } from "../finance/vat-config-service";
import { getTenantCurrency } from "../account/account-service";
import { transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { invalid, assertInTenant, assertAllInTenant, validateLines, notInFuture, percent, positiveMoney, validateReportDate } from "../../utility/helper/input-guard";
import { fillProductNames } from "../../utility/helper/line-names";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { PurchaseInvoiceModel } from "../../model/purchase/purchase-invoice-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { AssetPurchaseModel } from "../../model/asset/asset-purchase-model";
import { JournalEntryModel } from "../../model/finance/journal-entry-model";
import { SupplierModel } from "../../model/purchase/supplier-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { purchaseInvoiceDto } from "../../utility/dtos/purchase/purchase-invoice-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/purchase/purchase-invoice-mapper";
import { pageWithCount, buildSearchCondition, buildExactFilters, buildRefSearch } from "../../utility/helper/list-query";
import { sumOpeningPayments } from "../../utility/helper/supplier-balance";
import { adjustStock, getStockByVariant } from "../warehouse/stock-level-service";
import { updateCostWeightedAverage } from "../inventory/variant-service";
import { addStockBatch, updateBatchExpiryBySource } from "../inventory/stock-batch-service";
import { createJournalEntry } from "../finance/journal-service";
import { ensureAccountsPayable, getActiveAccountByCode } from "../../utility/helper/finance-accounts";
import { toDateOnly, formatDateOnly } from "../../utility/helper/date-only";
import { asOfEnd, upTo } from "../../utility/helper/as-of";
import { listOpenPayables as listAssetPurchasePayables } from "../asset/asset-purchase-service";

// most open invoices ever loaded for one request
const OPEN_ROWS_CAP = 50000;

const POPULATE: [string, string][] = [
  ["supplierId", "name"],
  ["warehouseId", "name"],
  ["products.variantId", "variantName sku"],
];

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

const getCashOrBankAccount = async (scope: TenantScope, method: string | undefined, bankAccountId?: string | null) => {
  // A named bank account pays from its own ledger account instead of 1010.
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

// Only an Applied debit note is a real, financially-recognized debit —
// Draft/Approved haven't posted their journal entry yet, and Voided never
// will. Bulk version powers getAll (one query for a whole page).
const getDebitedAmounts = async (invoiceIds: string[], asOf: Date | null = null): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  if (!invoiceIds.length) return map;
  const notes = await DebitNoteModel.find({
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

// Attaches debitedAmount/refundDue/refundedAmount onto an already-mapped
// dto — paymentHistory only ever holds real cash paid to the supplier (see
// debit-note-service.ts's updateStatus), so paidAmount here is pure cash.
// Floating-point subtraction across several payment/debit amounts can land
// a hair off zero — rounded to cents so a fully settled invoice never shows
// a phantom balance/refund due to binary float imprecision.
const round2 = (n: number): number => Math.round(n * 100) / 100;

const applyReturnFigures = (dto: purchaseInvoiceDto, debitedAmount: number): purchaseInvoiceDto => {
  const paidAmount = (dto.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const refundedAmount = (dto.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  // A cancelled order bills nothing, so anything paid on it is refundable.
  const netTotal = dto.status === "Cancelled" ? 0 : (dto.total || 0) - debitedAmount;
  dto.debitedAmount = round2(debitedAmount);
  dto.balanceDue = round2(Math.max(0, netTotal - paidAmount));
  dto.refundDue = round2(Math.max(0, paidAmount - netTotal - refundedAmount));
  dto.refundedAmount = round2(refundedAmount);
  dto.paidAmount = round2(paidAmount);
  // paymentStatus recomputed here rather than trusted from the stored field
  // — see Sale Invoice's identical fix for the full reasoning. "Cleared" is
  // reserved for genuinely settled; a pending refund from the supplier keeps
  // it "Partial".
  if (paidAmount === 0) dto.paymentStatus = "Pending";
  else if (dto.balanceDue > 0 || dto.refundDue > 0) dto.paymentStatus = "Partial";
  else dto.paymentStatus = "Cleared";
  return dto;
};

export interface PurchaseInvoiceListOptions {
  paymentStatus?: string;
  search?: string;
  supplierId?: string;
  status?: string;
  fromDate?: string;
  toDate?: string;
}

interface PurchaseLineInput {
  variantId: string;
  productName?: string;
  qty: number;
  price: number;
  unit?: string;
  expiryDate?: string;
  // undefined/null = use the invoice's own taxPercent; set = this line's
  // own override. See the model's IPurchaseLine comment for the same note.
  taxPercent?: number | null;
}

// Every line's own effective rate — its own override if set, otherwise the
// invoice-level rate. The single formula both "same for all" and "different
// per product" modes reduce to, so nothing downstream needs to know which
// mode the user was in.
const effectiveLineTaxPercent = (line: PurchaseLineInput, invoiceTaxPercent: number): number =>
  line.taxPercent !== undefined && line.taxPercent !== null ? line.taxPercent : invoiceTaxPercent;

interface CreatePurchaseInvoiceInput {
  supplierId: string;
  date: string;
  expectedDelivery?: string;
  warehouseId: string;
  receiverName?: string;
  productType?: string;
  products: PurchaseLineInput[];
  taxPercent?: number;
  // true (default) = a real recoverable input-VAT credit — landed unit cost
  // stays net-of-tax, tax posts to VAT Receivable at Received. false = a
  // blocked/non-recoverable cost — tax folds into the landed unit cost /
  // Inventory instead, no VAT Receivable line. Invoice-wide, set at creation, locked
  // once Received (see updateStatus).
  taxRecoverable?: boolean;
  notes?: string;
  currency?: string;
  status?: string;
}

interface PurchaseInvoiceResult {
  errorCode: "success" | "not_found" | "invalid_status" | "exceeds_balance" | "exceeds_refund" | "missing_coa";
  result: purchaseInvoiceDto | null;
}

const generateInvoiceNo = async (tenant: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: PurchaseInvoiceModel, field: "invoiceNumber", prefix: "PO-", pad: 6, scope: tenant });
};

const computeTotals = (products: PurchaseLineInput[], invoiceTaxPercent = 0) => {
  let subtotal = 0;
  let taxAmount = 0;
  for (const line of products) {
    const lineSubtotal = line.qty * line.price;
    subtotal += lineSubtotal;
    taxAmount += lineSubtotal * (effectiveLineTaxPercent(line, invoiceTaxPercent) / 100);
  }
  taxAmount = Math.round(taxAmount * 100) / 100;
  return { subtotal, taxAmount, total: subtotal + taxAmount };
};

// Stamps each product's own computed taxAmount and landed unitCost (its
// effective rate applied to its own price/subtotal) directly onto the saved
// record — so every product is self-describing in the DB regardless of
// whether the invoice was entered in "same for all" or "different per
// product" mode, and regardless of whether it's been Received yet. The
// receive step (updateStatus) reuses this same unitCost for the stock batch
// instead of recomputing it, so two lines of the same variant at different
// prices always land as two distinct batch costs — never collapsed to one.
//
// unitCost only folds the tax in when it's NOT recoverable — a recoverable
// tax is going to VAT Receivable, not staying with the goods, so Stock's own
// landed cost should be net-of-tax; a non-recoverable tax is a real cost, so
// it stays part of the goods' cost exactly like before this field existed.
const withLineTaxAmounts = (products: PurchaseLineInput[], invoiceTaxPercent: number, taxRecoverable: boolean) =>
  products.map((line) => {
    const lineSubtotal = line.qty * line.price;
    const rate = effectiveLineTaxPercent(line, invoiceTaxPercent);
    const taxAmount = Math.round(lineSubtotal * (rate / 100) * 100) / 100;
    const unitCost = taxRecoverable
      ? Math.round(line.price * 100) / 100
      : Math.round(line.price * (1 + rate / 100) * 100) / 100;
    return { ...line, taxAmount, unitCost };
  });

// Draft/Ordered/Transit carry no liability yet — created freely, no ledger
// entry until Received (see updateStatus).
/** Lines, dates, tax and every referenced id must be valid and in this tenant. */
const validatePurchaseInput = async (data: Partial<CreatePurchaseInvoiceInput>, scope: TenantScope, isCreate: boolean) => {
  if (isCreate || data.products !== undefined) validateLines(data.products as any, { moneyPrice: true });
  if (data.date !== undefined) notInFuture(data.date, "Invoice date");
  percent(data.taxPercent, "Tax %");
  await assertInTenant(SupplierModel, data.supplierId, scope, "Supplier");
  await assertInTenant(WarehouseModel, data.warehouseId, scope, "Warehouse");
  await assertActiveWarehouses(scope, [data.warehouseId]);
  if (data.products) {
    await assertAllInTenant(VariantModel, data.products.map((l) => l.variantId), scope, "Product variant");
    await assertActiveVariants(scope, data.products.map((l) => l.variantId));
    await fillUnitsFromVariant(data.products);
    await fillProductNames(data.products);
  }
};

/** A line with no unit takes its variant's unit (was hard-defaulting to "pcs"). */
const fillUnitsFromVariant = async (lines: { variantId?: unknown; unit?: string }[]) => {
  const missing = lines.filter((l) => !l.unit);
  if (!missing.length) return;
  const vs = await VariantModel.find({ _id: { $in: missing.map((l) => l.variantId) } } as any).select("unit").lean();
  const unitOf = new Map(vs.map((v: any) => [String(v._id), v.unit]));
  for (const l of missing) l.unit = unitOf.get(String(l.variantId)) || undefined;
};

const lineSig = (lines: { variantId?: unknown; qty?: unknown; price?: unknown; taxPercent?: unknown }[] | undefined) =>
  JSON.stringify(
    (lines || []).map((l) => [String((l.variantId as { _id?: unknown })?._id ?? l.variantId), Number(l.qty), Number(l.price), Number(l.taxPercent ?? 0)])
  );

const create = async (
  data: CreatePurchaseInvoiceInput,
  scope: TenantScope,
  createdBy: string
): Promise<PurchaseInvoiceResult> => {
  await validatePurchaseInput(data, scope, true);
  await assertActiveParty(SupplierModel, data.supplierId, scope, "Supplier");
  // A new invoice may start at any pre-receipt stage. "Received" is the event
  // that brings in stock and posts the payable, so it is applied through
  // updateStatus below instead of being stored as a bare label.
  const requestedStatus = data.status || "Draft";
  if (!["Draft", "Ordered", "Transit", "Received"].includes(requestedStatus)) {
    invalid("A new purchase invoice must start as Draft, Ordered, Transit or Received.");
  }
  const invoiceNumber = await generateInvoiceNo(scope);
  // A business that isn't VAT-registered can't reclaim input VAT: the tax
  // is part of the goods' cost.
  const taxRecoverable = data.taxRecoverable !== false && !(await isExplicitlyNotVatRegistered(scope));
  const { subtotal, taxAmount, total } = computeTotals(data.products, data.taxPercent || 0);

  const invoice = await PurchaseInvoiceModel.create({
    invoiceNumber,
    supplierId: data.supplierId,
    date: toDateOnly(data.date),
    expectedDelivery: data.expectedDelivery ? toDateOnly(data.expectedDelivery) : null,
    warehouseId: data.warehouseId,
    receiverName: data.receiverName || null,
    productType: data.productType || null,
    products: withLineTaxAmounts(data.products, data.taxPercent || 0, taxRecoverable),
    subtotal,
    taxPercent: data.taxPercent || 0,
    taxAmount,
    taxRecoverable,
    total,
    status: requestedStatus === "Received" ? "Ordered" : requestedStatus,
    stockApplied: false,
    paymentStatus: "Pending",
    paymentHistory: [],
    notes: data.notes || null,
    // The ledger is single-currency: every document is in the business currency.
    currency: await getTenantCurrency(scope),
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);
  if (requestedStatus === "Received") {
    return updateStatus(String(invoice._id), "Received", { adminId: scope.adminId, merchantId: scope.merchantId }, createdBy);
  }
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: PurchaseInvoiceListOptions = {}
): Promise<{ totalCount: number; result: purchaseInvoiceDto[] }> => {
  const startIndex = (page - 1) * limit;
  const dateFilter: Record<string, unknown> = {};
  if (options.fromDate) dateFilter.$gte = new Date(options.fromDate);
  if (options.toDate) dateFilter.$lte = new Date(options.toDate);

  const query = {
    ...filter,
    ...(await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "SupplierModel", path: "../../model/purchase/supplier-model", fields: ["name", "phone"], on: ["supplierId"], kind: "supplier" }], "purchase_invoice")),
    ...buildExactFilters(options as Record<string, unknown>, { supplierId: "supplierId", status: "status", paymentStatus: "paymentStatus" }),
    ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
  };

  const { data, count } = await pageWithCount(PurchaseInvoiceModel, query, { createdAt: -1 }, startIndex, limit, (c) => {
    for (const [field, select] of POPULATE) c = c.populate(field, select);
    return c;
  });

  const result = mapDbListToDtoList(data);
  const debitedByInvoice = await getDebitedAmounts(result.map((r) => r.id));
  for (const dto of result) {
    applyReturnFigures(dto, debitedByInvoice.get(dto.id) || 0);
  }

  return { totalCount: count, result };
};


// Input VAT by period, the way the ledger books it: a purchase invoice counts
// on the day it was received (when VAT Receivable is debited), a debit note
// counts as a minus on its own date, business expenses on their date and
// asset purchases on their posting date. A later return never rewrites an
// earlier period, and the total matches VAT Receivable in the VAT Summary.
const getRecoverableTaxReport = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; supplierId?: string; fromDate?: string; toDate?: string } = {}
): Promise<{ totalCount: number; totalTaxAmount: number; result: purchaseInvoiceDto[] }> => {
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
  const supplierFilter = buildExactFilters(options as Record<string, unknown>, { supplierId: "supplierId" });
  const supplierRef = [{ model: "SupplierModel", path: "../../model/purchase/supplier-model", fields: ["name", "phone"], on: ["supplierId"], kind: "supplier" as const }];

  const invoiceSearch = await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, supplierRef, "purchase_invoice");
  const invoices = await PurchaseInvoiceModel.find({
    ...filter,
    ...supplierFilter,
    status: "Received",
    taxRecoverable: { $ne: false },
    taxAmount: { $gt: 0 },
    $and: [
      hasRange ? { $or: [{ receivedDate: range }, { receivedDate: null, date: range }] } : {},
      invoiceSearch,
    ],
  })
    .populate("supplierId", "name")
    .lean();

  const noteSearch = await buildRefSearch(options.search, ["dnNumber"], filter, supplierRef);
  const notes = await DebitNoteModel.find({
    ...filter,
    ...supplierFilter,
    ...noteSearch,
    status: "Applied",
    taxAmount: { $gt: 0 },
    ...(hasRange ? { date: range } : {}),
  })
    .populate("supplierId", "name")
    .populate("originalInvoiceId", "invoiceNumber taxRecoverable")
    .lean();

  const partyName = (p: any) => (p && typeof p === "object" ? p.name || null : null);
  const partyId = (p: any) => (p && typeof p === "object" ? String(p._id) : p ? String(p) : null);

  const rows: purchaseInvoiceDto[] = [
    ...invoices.map((inv) => {
      const dto = mapDbToDto(inv as any);
      dto.date = formatDateOnly(inv.receivedDate || inv.date);
      dto.source = "invoice";
      return dto;
    }),
    // Only returns of recoverable-tax purchases credited VAT Receivable.
    ...notes
      .filter((n: any) => n.originalInvoiceId?.taxRecoverable !== false)
      .map(
        (n: any) =>
          ({
            id: `dn-${n._id}`,
            invoiceNumber: n.dnNumber || null,
            originalInvoiceNumber: n.originalInvoiceId?.invoiceNumber || null,
            supplierId: partyId(n.supplierId),
            supplierName: partyName(n.supplierId),
            date: formatDateOnly(n.date),
            subtotal: -round2(n.subtotal || 0),
            taxAmount: -round2(n.taxAmount || 0),
            total: -round2(n.total || 0),
            currency: n.currency || null,
            source: "debit_note",
          }) as purchaseInvoiceDto
      ),
  ];

  // Input VAT on business expenses and asset purchases goes to the same VAT
  // Receivable account, so it belongs here too. Neither has a supplier filter.
  if (!options.supplierId) {
    const expenseQuery: Record<string, unknown> = {
      ...filter,
      taxAmount: { $gt: 0 },
      status: { $ne: "Voided" },
      ...(hasRange ? { date: range } : {}),
      ...buildSearchCondition(options.search, ["category", "description"]),
    };
    for (const e of await BusinessExpenseModel.find(expenseQuery).lean()) {
      rows.push({
        id: `expense-${e._id}`,
        invoiceNumber: e.category || "Business expense",
        supplierName: e.description || null,
        date: formatDateOnly(e.date),
        subtotal: round2((e.amount || 0) - (e.taxAmount || 0)),
        taxAmount: round2(e.taxAmount || 0),
        total: round2(e.amount || 0),
        currency: e.currency || null,
        source: "expense",
      } as purchaseInvoiceDto);
    }

    const assetSearch = await buildRefSearch(options.search, ["purchaseNumber"], filter, supplierRef);
    const assets = await AssetPurchaseModel.find({
      ...filter,
      ...assetSearch,
      posted: true,
      taxRecoverable: { $ne: false },
      taxAmount: { $gt: 0 },
      journalEntryId: { $ne: null },
    })
      .populate("supplierId", "name")
      .lean();
    if (assets.length) {
      // Dated by their posting journal — that is when VAT Receivable moved.
      const journals = await JournalEntryModel.find({ _id: { $in: assets.map((a) => a.journalEntryId) } } as any)
        .select("date")
        .lean();
      const journalDate = new Map(journals.map((j) => [String(j._id), j.date]));
      for (const a of assets as any[]) {
        const posted = journalDate.get(String(a.journalEntryId)) || a.date;
        if (start && posted < start) continue;
        if (end && posted > end) continue;
        rows.push({
          id: `asset-${a._id}`,
          invoiceNumber: a.purchaseNumber || "Asset purchase",
          supplierId: partyId(a.supplierId),
          supplierName: partyName(a.supplierId),
          date: formatDateOnly(posted),
          subtotal: round2(a.subtotal || 0),
          taxAmount: round2(a.taxAmount || 0),
          total: round2(a.total || 0),
          currency: a.currency || null,
          source: "asset_purchase",
        } as purchaseInvoiceDto);
      }
    }
  }

  rows.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  const startIndex = (page - 1) * limit;
  return {
    totalCount: rows.length,
    totalTaxAmount: round2(rows.reduce((sum, r) => sum + (Number(r.taxAmount) || 0), 0)),
    result: rows.slice(startIndex, startIndex + limit),
  };
};

// The real Accounts Payable view — every Purchase Invoice actually still
// owed to the supplier (balanceDue > 0) or owing a refund back from them
// (refundDue > 0), plus any unpaid supplier opening balance, computed fresh
// — not a separate manually-entered "Vendor Bill" record type. Mirrors Sale
// Invoice's own getReceivables exactly.
const getPayables = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; supplierId?: string; asOf?: string } = {}
): Promise<{ totalCount: number; totalBalanceDue: number; totalRefundDue: number; result: purchaseInvoiceDto[] }> => {
  // "As of": what was owed at the end of that day — goods received later are
  // left out, and payments, refunds and debit notes dated later are not yet
  // counted. (Cancelled orders stay out: their cancellation date is not kept.)
  const cutoff = asOfEnd(validateReportDate(options.asOf, "As of date"));
  const asOfView = (dto: purchaseInvoiceDto) => {
    if (!cutoff) return dto;
    dto.paymentHistory = upTo(dto.paymentHistory, cutoff);
    dto.refundHistory = upTo(dto.refundHistory, cutoff);
    return dto;
  };
  const query = {
    ...filter,
    // A payable exists once goods are received. Unreceived orders owe nothing
    // yet; a cancelled one only shows while the supplier owes a refund.
    // ($and, so a search's own $or doesn't overwrite it)
    $and: [
      cutoff
        ? { stockApplied: true, status: { $ne: "Cancelled" } }
        : { $or: [{ stockApplied: true }, { status: "Cancelled" }] },
    ],
    ...(await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "SupplierModel", path: "../../model/purchase/supplier-model", fields: ["name", "phone"], on: ["supplierId"], kind: "supplier" }], "purchase_invoice")),
    ...buildExactFilters(options as Record<string, unknown>, { supplierId: "supplierId" }),
  };

  // No populate here: only the rows of the requested page are populated
  // (below) — populating every invoice of the tenant made this slow.
  // Line items aren't needed to work out what's owed — leaving them out
  // keeps this all-invoices read light.
  const startIndexForSplit = (page - 1) * limit;
  const PURCHASE_OPEN_SUMMARY = {
    kind: "purchase" as const,
    baseMatch: { $or: [{ stockApplied: true }, { status: "Cancelled" }] },
  };
  registerOpenKind(
    { invoiceModel: PurchaseInvoiceModel as any, noteModel: DebitNoteModel as any, sortDate: "$date", cancelledOwesNothing: true },
    PURCHASE_OPEN_SUMMARY
  );
  const split = cutoff
    ? null
    : await splitOpenInvoices({
        invoiceModel: PurchaseInvoiceModel as any,
        noteModel: DebitNoteModel as any,
        scope: filter,
        query,
        sortDate: "$date",
        cancelledOwesNothing: true,
        topN: Math.min(OPEN_ROWS_CAP, startIndexForSplit + limit),
        summary: options.search || options.supplierId ? undefined : PURCHASE_OPEN_SUMMARY,
      });
  const data = split
    ? await PurchaseInvoiceModel.find({
        $or: [
          { ...query, _id: { $in: split.creditedIds } },
          { _id: { $in: split.aTopIds } },
        ],
      } as any)
        .select("-products")
        .lean()
    : await PurchaseInvoiceModel.find(query as any).select("-products").sort({ date: -1 }).lean();
  const aIds = new Set(split ? split.aTopIds : []);

  const mapped = mapDbListToDtoList(data);
  const debitedByInvoice = await getDebitedAmounts(mapped.map((r) => r.id), cutoff);
  for (const dto of mapped) {
    applyReturnFigures(asOfView(dto), debitedByInvoice.get(dto.id) || 0);
    dto.source = "invoice";
    // The payable starts when the goods are received, not on the order date.
    dto.agingDate = dto.receivedDate || dto.date || null;
  }

  const open = mapped.filter((d) => !cutoff || !d.agingDate || new Date(d.agingDate).getTime() <= cutoff.getTime()).filter((d) => (d.balanceDue || 0) > 0 || (d.refundDue || 0) > 0);

  // Opening-balance AP that has no purchase invoice to hang on.
  const supplierQuery: Record<string, unknown> = {
    ...filter,
    openingBalance: { $gt: 0 },
    ...buildExactFilters(options as Record<string, unknown>, { supplierId: "_id" }),
  };
  if (options.search) {
    Object.assign(supplierQuery, buildSearchCondition(options.search, ["name", "phone"]));
  }
  // When search looks like an invoice number only, skip opening rows unless
  // the term also matches a supplier (handled by name/phone search above).
  // If search was only for invoiceNumber on PIs, still include opening when
  // supplier name matches OR when there is no search / supplierId filter.
  const suppliers = await SupplierModel.find(supplierQuery)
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

  const openingRows: purchaseInvoiceDto[] = [];
  for (const s of suppliers) {
    const openedOn = (s as any).openingBalanceDate || s.createdAt;
    if (cutoff && openedOn && new Date(openedOn).getTime() > cutoff.getTime()) continue;
    const remaining = round2((Number(s.openingBalance) || 0) - sumOpeningPayments(upTo(s.openingPaymentHistory as any, cutoff)));
    if (remaining <= 0) continue;
    if (options.supplierId && String(s._id) !== String(options.supplierId)) continue;
    openingRows.push({
      id: `opening-${s._id}`,
      invoiceNumber: "Opening balance",
      supplierId: String(s._id),
      supplierName: s.name || null,
      date: formatDateOnly((s as any).openingBalanceDate || s.createdAt),
      agingDate: formatDateOnly((s as any).openingBalanceDate || s.createdAt),
      balanceDue: remaining,
      refundDue: 0,
      currency: await currencyFor(s.adminId, s.merchantId),
      source: "opening",
      total: remaining,
      paymentStatus: "Pending",
    });
  }

  const assetRows = await listAssetPurchasePayables(filter, options);

  // Newest first — latest payable (invoice, asset purchase or opening) on top.
  const merged = [...openingRows, ...open, ...assetRows].sort((a, b) => {
    const ad = a.date || "";
    const bd = b.date || "";
    return String(bd).localeCompare(String(ad));
  });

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
    let cursor = PurchaseInvoiceModel.find({ _id: { $in: pageInvoiceIds } });
    for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
    for (const doc of await cursor.lean()) {
      const dto = mapDbToDto(doc);
      applyReturnFigures(asOfView(dto), debitedByInvoice.get(dto.id) || 0);
      dto.source = "invoice";
      dto.agingDate = dto.receivedDate || dto.date || null;
      populatedById.set(dto.id, dto);
    }
  }
  const result = pageRows.map((r) => (r.source === "invoice" && r.id ? populatedById.get(r.id) || r : r));

  return { totalCount: split ? totalCountAll : merged.length, totalBalanceDue, totalRefundDue, result };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<purchaseInvoiceDto | null> => {
  let cursor = PurchaseInvoiceModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  if (!data) return null;

  const dto = mapDbToDto(data);
  const debitNotes = await DebitNoteModel.find({ originalInvoiceId: id, status: { $ne: "Voided" } }).populate("products.variantId", "variantName").lean();
  applyReturnFigures(dto, debitNotes.filter((dn) => dn.status === "Applied").reduce((sum, dn) => sum + (dn.total || 0), 0));
  dto.returnedItems = debitNotes.flatMap((dn) =>
    (dn.products || []).map((line: any) => ({
      dnId: String(dn._id),
      dnNumber: dn.dnNumber || null,
      dnStatus: dn.status || null,
      date: formatDateOnly(dn.date),
      reason: dn.reason || null,
      variantId: String(line.variantId?._id || line.variantId),
      productName: line.productName || null,
      qty: line.qty,
      price: line.price,
      taxPercent:
        line.taxPercent !== undefined && line.taxPercent !== null ? line.taxPercent : dn.taxPercent ?? null,
      taxAmount: line.taxAmount ?? 0,
      lineTotal: round2((line.qty || 0) * (line.price || 0) + (line.taxAmount || 0)),
    }))
  );
  return dto;
};

const getRawBySupplier = async (supplierId: string, filter: Record<string, unknown>) => {
  return PurchaseInvoiceModel.find({ supplierId, ...filter });
};

const update = async (
  id: string,
  data: Partial<CreatePurchaseInvoiceInput>,
  filter: Record<string, unknown>
): Promise<PurchaseInvoiceResult> => {
  const invoice = await PurchaseInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }
  // Status itself is deliberately never touched here — it only ever changes
  // through updateStatus (the dedicated PATCH), which is what carries the
  // one-time stock/cost/journal side effects on -> Received. Everything
  // else on the invoice (supplier, dates, products, notes, ...) stays
  // editable even after Received; only the status transition is locked.

  // Captured before any field is touched — if this invoice was already
  // Received, its StockBatch rows were written against these values, and
  // that's what's needed below to find them again after products change.
  const wasReceived = invoice.stockApplied;
  const batchWarehouseId = String(invoice.warehouseId);
  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };
  await validatePurchaseInput(data, scope, false);
  if (data.supplierId !== undefined && String(data.supplierId) !== String(invoice.supplierId)) {
    await assertActiveParty(SupplierModel, data.supplierId, scope, "Supplier");
  }
  if (invoice.status === "Cancelled" && data.products !== undefined) {
    invalid("This purchase invoice is cancelled — its items can't change.");
  }
  // Once received, the goods are in stock and AP is posted against these
  // exact items — changing them here would leave stock/AP out of step with
  // the document (QA H1). Returns go through a debit note instead.
  if (wasReceived) {
    const changes =
      (data.products !== undefined && lineSig(data.products) !== lineSig(invoice.products as any)) ||
      (data.supplierId !== undefined && String(data.supplierId) !== String(invoice.supplierId)) ||
      (data.warehouseId !== undefined && String(data.warehouseId) !== String(invoice.warehouseId)) ||
      (data.taxPercent !== undefined && Number(data.taxPercent) !== Number(invoice.taxPercent || 0)) ||
      (data.taxRecoverable !== undefined && Boolean(data.taxRecoverable) !== Boolean(invoice.taxRecoverable));
    if (changes) {
      invalid("This invoice is already received — its items, supplier, warehouse and tax can't change. Use a debit note to return goods.");
    }
  }

  if (data.supplierId !== undefined) invoice.supplierId = data.supplierId as any;
  if (data.date !== undefined) invoice.date = toDateOnly(data.date);
  if (data.expectedDelivery !== undefined) invoice.expectedDelivery = data.expectedDelivery ? toDateOnly(data.expectedDelivery) : null;
  if (data.warehouseId !== undefined) invoice.warehouseId = data.warehouseId as any;
  if (data.receiverName !== undefined) invoice.receiverName = data.receiverName;
  if (data.productType !== undefined) invoice.productType = data.productType;
  if (data.notes !== undefined) invoice.notes = data.notes;
  if (data.taxRecoverable !== undefined) {
    invoice.taxRecoverable =
      data.taxRecoverable !== false &&
      !(await isExplicitlyNotVatRegistered({ adminId: invoice.adminId, merchantId: invoice.merchantId }));
  }
  if (data.products !== undefined) {
    const effectiveTaxPercent = data.taxPercent ?? invoice.taxPercent ?? 0;
    const effectiveTaxRecoverable = invoice.taxRecoverable !== false;
    const { subtotal, taxAmount, total } = computeTotals(data.products, effectiveTaxPercent);
    // Can't cut the invoice below what has already been paid to the supplier.
    const paidNet = round2(
      (invoice.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0) -
        (invoice.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0)
    );
    if (round2(total) < paidNet - 0.005) {
      invalid(`The new total (${round2(total)}) is less than the ${paidNet} already paid on this invoice.`);
    }
    invoice.products = withLineTaxAmounts(data.products, effectiveTaxPercent, effectiveTaxRecoverable) as any;
    invoice.taxPercent = effectiveTaxPercent;
    invoice.subtotal = subtotal;
    invoice.taxAmount = taxAmount;
    invoice.total = total;
  }

  await invoice.save();

  // A line's expiryDate can still be edited after Received (see the comment
  // above), but the StockBatch row that Received already wrote never picks
  // that up on its own — sync it here so what Stock shows always matches
  // what the invoice now says. Matched by (variant, warehouse, sourceRef),
  // same key addStockBatch stamped the row with originally.
  if (wasReceived && data.products !== undefined) {
    for (const line of data.products) {
      await updateBatchExpiryBySource(
        scope,
        String(line.variantId),
        batchWarehouseId,
        "Purchase Invoice",
        invoice.invoiceNumber || "",
        line.expiryDate
      );
    }
  }

  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

// Draft -> Ordered -> Transit -> Received. Received is the single moment
// stock increases, the output variant's weighted-average cost updates, a
// batch record is written, and the AP/Inventory journal entry posts — guarded by
// stockApplied so it can only ever fire once.
const updateStatus = async (
  id: string,
  status: string,
  filter: Record<string, unknown>,
  actor: string
): Promise<PurchaseInvoiceResult> => {
  const invoice = await PurchaseInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }
  // Once Received, the stock/cost/journal effects below have already fired —
  // moving back to any earlier stage would leave them stranded (stock added,
  // no way to reverse it here), so the status itself is locked at that point.
  if (invoice.status === "Received" && status !== "Received") {
    return { errorCode: "invalid_status", result: null };
  }
  // Cancelled is final; money paid on it comes back through addRefund.
  if (invoice.status === "Cancelled" && status !== "Cancelled") {
    return { errorCode: "invalid_status", result: null };
  }
  if (status === "Draft" && (invoice.paymentHistory || []).length) {
    invalid("This purchase invoice already has a payment, so it can't go back to draft.");
  }

  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };

  if (status === "Received" && !invoice.stockApplied) {
    // Resolve posting accounts BEFORE touching stock — if Inventory/AP (or VAT)
    // COA is missing/inactive/hidden, fail cleanly with no stock and no JE.
    const accountsPayable = await getActiveAccountByCode(scope, "2000");
    const inventoryAccount = await getActiveAccountByCode(scope, "1300");
    if (!accountsPayable || !inventoryAccount) {
      return { errorCode: "missing_coa", result: null };
    }

    const taxRecoverable = invoice.taxRecoverable !== false;
    const vatLines: { accountId: string; debit: number; credit: number }[] = [];
    let inventoryDebit = invoice.subtotal || 0;
    if (invoice.taxAmount) {
      if (taxRecoverable) {
        const vatReceivable = await getActiveAccountByCode(scope, "1150");
        if (!vatReceivable) {
          return { errorCode: "missing_coa", result: null };
        }
        vatLines.push({ accountId: String(vatReceivable._id), debit: invoice.taxAmount, credit: 0 });
      } else {
        inventoryDebit += invoice.taxAmount;
      }
    }

    // Each line's landed per-unit cost was already computed and saved on
    // create/update (see withLineTaxAmounts) — reused as-is here rather than
    // recomputed, so what gets weighted-averaged into Variant.costPrice and
    // stamped on the batch always matches what was shown/saved earlier.
    // Falls back to computing it fresh only for legacy lines saved before
    // unitCost existed.
    for (const line of invoice.products || []) {
      const rate = effectiveLineTaxPercent(line as unknown as PurchaseLineInput, invoice.taxPercent || 0);
      const landedUnitCost = line.unitCost ?? Math.round(line.price * (1 + rate / 100) * 100) / 100;
      const existingQty = await getStockByVariant(scope, String(line.variantId));
      await updateCostWeightedAverage(String(line.variantId), existingQty, line.qty, landedUnitCost);

      await adjustStock(
        scope,
        String(line.variantId),
        String(invoice.warehouseId),
        "add",
        line.qty,
        `Purchase Invoice ${invoice.invoiceNumber} — received`,
        actor
      );

      await addStockBatch(
        {
          variantId: String(line.variantId),
          warehouseId: String(invoice.warehouseId),
          qty: line.qty,
          unitCost: landedUnitCost,
          expiryDate: line.expiryDate ? new Date(line.expiryDate).toISOString() : undefined,
          sourceType: "Purchase Invoice",
          sourceRef: invoice.invoiceNumber || undefined,
        },
        scope
      );
    }

    // Recoverable (default): tax is a real input-VAT credit — debited to
    // VAT Receivable, separate from Inventory. Non-recoverable: the tax is a
    // real cost with nowhere else to go, so it stays folded into Inventory
    // instead — no VAT Receivable line at all. Either way Inventory + VAT
    // debit == AP credit, so the entry always balances. COGS is recognized
    // later, when the goods are actually sold.
    await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: new Date(),
      memo: `Purchase Invoice ${invoice.invoiceNumber}`,
      lines: [
        { accountId: String(inventoryAccount._id), debit: inventoryDebit, credit: 0 },
        ...vatLines,
        { accountId: String(accountsPayable._id), debit: 0, credit: invoice.total || 0 },
      ],
    });

    invoice.stockApplied = true;
    invoice.receivedDate = toDateOnly(new Date());
  }

  invoice.status = status as any;
  await invoice.save();
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

/** A payment or refund can't be dated before the invoice it belongs to. */
const assertNotBeforeInvoice = (date: unknown, invoice: { date?: unknown }, label: string): void => {
  const d = String(date || "").slice(0, 10);
  const ref: any = invoice.date;
  const inv = String(ref?.toISOString?.() || ref || "").slice(0, 10);
  if (inv && d && d < inv) invalid(`${label} can't be before the invoice date (${inv}).`);
};

const addPayment = async (
  id: string,
  data: { date: string; amount: number; method?: string; reference?: string; bankAccountId?: string | null },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<PurchaseInvoiceResult> => {
  positiveMoney((data as { amount?: unknown }).amount, "Amount");
  notInFuture(data.date, "Date");
  const invoice = await PurchaseInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }

  if (invoice.status === "Cancelled") {
    invalid("This purchase invoice is cancelled — no payment can be recorded against it.");
  }
  if ((invoice.status || "Draft") === "Draft") {
    invalid("This purchase invoice is still a draft. Move it to Ordered or later before recording a payment.");
  }
  assertNotBeforeInvoice(data.date, invoice, "Payment date");
  const paidToDate = (invoice.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const debitedAmount = (await getDebitedAmounts([id])).get(id) || 0;
  const balanceDue = (invoice.total || 0) - debitedAmount - paidToDate;
  if (data.amount > balanceDue) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };

  const accountsPayable = await ensureAccountsPayable(scope, createdBy);
  const cashOrBank = await getCashOrBankAccount(scope, data.method, data.bankAccountId);
  await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: `Payment sent — Purchase Invoice ${invoice.invoiceNumber}`,
    lines: [
      { accountId: String(accountsPayable._id), debit: data.amount, credit: 0 },
      { accountId: String(cashOrBank._id), debit: 0, credit: data.amount },
    ],
  });

  invoice.paymentHistory = [
    ...(invoice.paymentHistory || []),
    { date: toDateOnly(data.date), amount: data.amount, method: data.method || null, reference: data.reference || null },
  ] as any;
  const newPaid = paidToDate + data.amount;
  invoice.paymentStatus = newPaid >= (invoice.total || 0) - debitedAmount ? "Cleared" : "Partial";

  await invoice.save();
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

// Records cash actually received back from the supplier — the other half of
// the return story addPayment doesn't cover. Only ever allowed up to
// whatever's really owed right now (paid so far, net of debits already
// applied and any refund already received), recomputed fresh every call.
const addRefund = async (
  id: string,
  data: { date: string; amount: number; method?: string; reference?: string; bankAccountId?: string | null },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<PurchaseInvoiceResult> => {
  positiveMoney((data as { amount?: unknown }).amount, "Amount");
  notInFuture(data.date, "Date");
  const invoice = await PurchaseInvoiceModel.findOne({ _id: id, ...filter });
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }

  assertNotBeforeInvoice(data.date, invoice, "Refund date");
  const paidToDate = (invoice.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const refundedToDate = (invoice.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const debitedAmount = (await getDebitedAmounts([id])).get(id) || 0;
  const netTotal = invoice.status === "Cancelled" ? 0 : (invoice.total || 0) - debitedAmount;
  const refundDue = paidToDate - netTotal - refundedToDate;
  if (data.amount > refundDue) {
    return { errorCode: "exceeds_refund", result: null };
  }

  const scope: TenantScope = {
    adminId: invoice.adminId ? String(invoice.adminId) : null,
    merchantId: invoice.merchantId ? String(invoice.merchantId) : null,
  };

  const accountsPayable = await ensureAccountsPayable(scope, createdBy);
  const cashOrBank = await getCashOrBankAccount(scope, data.method, data.bankAccountId);
  await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: `Refund received — Purchase Invoice ${invoice.invoiceNumber}`,
    lines: [
      { accountId: String(cashOrBank._id), debit: data.amount, credit: 0 },
      { accountId: String(accountsPayable._id), debit: 0, credit: data.amount },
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

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<PurchaseInvoiceResult> => {
  const invoice = await PurchaseInvoiceModel.findOne({ _id: id, ...filter }).lean();
  if (!invoice) {
    return { errorCode: "not_found", result: null };
  }
  if (invoice.stockApplied) {
    return { errorCode: "invalid_status", result: null };
  }
  // A payment (or refund) on this invoice is already posted to AP and the
  // bank — deleting the invoice would leave that money with no document.
  if ((invoice.paymentHistory || []).length || (invoice.refundHistory || []).length) {
    invalid("This purchase invoice has payments or refunds recorded and can't be deleted.");
  }
  await PurchaseInvoiceModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(invoice) };
};

// Every write path is one all-or-nothing transaction (document + stock +
// journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const updateStatusTx = transactional(updateStatus);
const addPaymentTx = transactional(addPayment);
const addRefundTx = transactional(addRefund);
const deleteByIDTx = transactional(deleteByID);

export {
  createTx as create,
  getAll,
  get,
  getPayables,
  getRecoverableTaxReport,
  getRawBySupplier,
  updateTx as update,
  updateStatusTx as updateStatus,
  addPaymentTx as addPayment,
  addRefundTx as addRefund,
  deleteByIDTx as deleteByID,
  getDebitedAmounts,
  applyReturnFigures,
};

// Lets the start-up warm-up build the open-invoice summary of every tenant.
registerOpenKind(
  { invoiceModel: PurchaseInvoiceModel as any, noteModel: DebitNoteModel as any, sortDate: "$date", cancelledOwesNothing: true },
  { kind: "purchase", baseMatch: { $or: [{ stockApplied: true }, { status: "Cancelled" }] } }
);
