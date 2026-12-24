import { registerOpenKind } from "../../utility/helper/open-balances";

import { assertActiveWarehouses,assertActiveVariants,assertActiveParty } from "../warehouse/active-guard";
import { isExplicitlyNotVatRegistered } from "../finance/vat-config-service";
import { getTenantCurrency } from "../account/account-service";
import { transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { invalid,assertInTenant,assertAllInTenant,validateLines,notInFuture,percent } from "../../utility/helper/input-guard";
import { fillProductNames } from "../../utility/helper/line-names";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { PurchaseInvoiceModel } from "../../model/purchase/purchase-invoice-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { SupplierModel } from "../../model/purchase/supplier-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { purchaseInvoiceDto } from "../../utility/dtos/purchase/purchase-invoice-dto";
import { mapDbToDto,mapDbListToDtoList } from "../../utility/mapper/purchase/purchase-invoice-mapper";
import { pageWithCount,buildExactFilters,buildRefSearch } from "../../utility/helper/list-query";
import { adjustStock,getStockByVariant } from "../warehouse/stock-level-service";
import { updateCostWeightedAverage } from "../inventory/variant-service";
import { addStockBatch,updateBatchExpiryBySource } from "../inventory/stock-batch-service";
import { createJournalEntry } from "../finance/journal-service";
import { getActiveAccountByCode } from "../../utility/helper/finance-accounts";
import { toDateOnly,formatDateOnly } from "../../utility/helper/date-only";
import { addPayment,addRefund } from "./purchase-invoice-payments";
import { getPayables,getRecoverableTaxReport } from "./purchase-invoice-reports";
import { POPULATE,PurchaseInvoiceResult,applyReturnFigures,getDebitedAmounts,populateAll,round2 } from "./purchase-invoice-shared";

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
  if (isCreate || data.products !== undefined) validateLines(data.products, { moneyPrice: true });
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
  const unitOf = new Map(vs.map((v) => [String(v._id), v.unit]));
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

const get = async (id: string, filter: Record<string, unknown>): Promise<purchaseInvoiceDto | null> => {
  let cursor = PurchaseInvoiceModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
  const data = await cursor.lean();
  if (!data) return null;

  const dto = mapDbToDto(data);
  const debitNotes = await DebitNoteModel.find({ originalInvoiceId: id, status: { $ne: "Voided" } }).populate("products.variantId", "variantName").lean();
  applyReturnFigures(dto, debitNotes.filter((dn) => dn.status === "Applied").reduce((sum, dn) => sum + (dn.total || 0), 0));
  dto.returnedItems = debitNotes.flatMap((dn) =>
    (dn.products || []).map((line) => ({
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
      (data.products !== undefined && lineSig(data.products) !== lineSig(invoice.products)) ||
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
  { invoiceModel: PurchaseInvoiceModel, noteModel: DebitNoteModel, sortDate: "$date", cancelledOwesNothing: true },
  { kind: "purchase", baseMatch: { $or: [{ stockApplied: true }, { status: "Cancelled" }] } }
);
