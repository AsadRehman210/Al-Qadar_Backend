import { AssetPurchaseModel } from "../../model/asset/asset-purchase-model";
import { assetPaidTotal, assetPurchaseHistory, assetPurchaseOwedBySupplier } from "../asset/asset-purchase-payable";
import { transactional } from "../../utility/helper/transaction";
import { positiveMoney, nonNegativeMoney, validEmail, invalid, optionalPastDate, notInFuture, checkPartyText } from "../../utility/helper/input-guard";
import { stripProtected } from "../../utility/helper/pick";
import { SupplierModel } from "../../model/purchase/supplier-model";
import { PurchaseInvoiceModel, NOT_OPENING_STOCK } from "../../model/purchase/purchase-invoice-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { supplierDto } from "../../utility/dtos/purchase/supplier-dto";
import { mapDbToDto } from "../../utility/mapper/purchase/supplier-mapper";
import { mapDbListToDtoList as mapInvoiceList } from "../../utility/mapper/purchase/purchase-invoice-mapper";
import { pageWithCount, buildSearchCondition, buildSearchConditionFast, buildExactFilters } from "../../utility/helper/list-query";
import { toDateOnly, formatDateOnly } from "../../utility/helper/date-only";
import { money, computeSupplierBalance, sumOpeningPayments } from "../../utility/helper/supplier-balance";
import {
  postSupplierOpeningRecognition,
  postSupplierOpeningPayment,
} from "../../utility/helper/opening-balance-journals";
import { getDebitedAmounts, applyReturnFigures } from "./purchase-invoice-service";

export interface SupplierListOptions {
  search?: string;
  supplierType?: string;
  status?: string;
}

interface CreateSupplierInput {
  name: string;
  email?: string;
  phone: string;
  emergencyPhone?: string;
  address?: string;
  country?: string;
  city?: string;
  supplierType?: string;
  taxNumber?: string;
  registrationNumber?: string;
  licenseNumber?: string;
  licenseExpiryDate?: string;
  contactPersonName?: string;
  contactPersonPhone?: string;
  contactPersonEmail?: string;
  contactPersonDesignation?: string;
  bankName?: string;
  accountTitle?: string;
  accountNumber?: string;
  iban?: string;
  branchCode?: string;
  swift?: string;
  openingBalance?: number;
  status?: string;
}

interface SupplierResult {
  errorCode:
    | "success"
    | "not_found"
    | "duplicate_phone"
    | "opening_balance_locked"
    | "opening_balance_below_paid"
    | "exceeds_balance";
  result: supplierDto | null;
}

const hasPurchaseInvoice = async (supplierId: string): Promise<boolean> => {
  const found = await PurchaseInvoiceModel.exists({ supplierId });
  return Boolean(found);
};

const findDuplicatePhone = async (phone: string, scope: TenantScope, excludeId?: string) => {
  return SupplierModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    phone,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).lean();
};

// Fields the client may never write: tenant/ownership keys and the opening
// payment record (it is only ever appended by addOpeningPayment, together
// with its journal entry — overwriting it let a paid balance be collected
// again, and setting adminId moved the supplier to another tenant).
const clientFields = <T extends object>(data: T): T => {
  const out = stripProtected(data as Record<string, unknown>);
  delete out.openingPaymentHistory;
  return out as T;
};

const create = async (
  data: CreateSupplierInput,
  scope: TenantScope,
  createdBy: string
): Promise<SupplierResult> => {
  data = clientFields(data);
  checkPartyText(data, false);
  validEmail(data.email);
  nonNegativeMoney((data as { openingBalance?: unknown }).openingBalance, "Opening balance");
  const existing = await findDuplicatePhone(data.phone, scope);
  if (existing) {
    return { errorCode: "duplicate_phone", result: null };
  }

  const openingBalance = money(data.openingBalance);
  const openingBalanceDate = openingBalance > 0 ? optionalPastDate((data as any).openingBalanceDate, "Opening balance date") : null;
  const supplier = await SupplierModel.create({
    ...data,
    openingBalance,
    openingBalanceDate,
    openingPaymentHistory: [],
    licenseExpiryDate: data.licenseExpiryDate ? toDateOnly(data.licenseExpiryDate) : null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  if (openingBalance > 0) {
    await postSupplierOpeningRecognition({
      scope,
      createdBy,
      partyName: supplier.name || "",
      delta: openingBalance,
    });
  }

  return { errorCode: "success", result: mapDbToDto(supplier, openingBalance, false) };
};

const loadAppliedDebits = async (invoices: { _id?: unknown }[]) =>
  getDebitedAmounts(invoices.map((inv) => String(inv._id)).filter((id) => id && id !== "undefined"));

const balanceFor = (
  openingBalance: number,
  invoices: Parameters<typeof computeSupplierBalance>[1],
  debitedByInvoice: Map<string, number>,
  openingPaymentHistory?: { amount?: number | null }[] | null
) =>
  computeSupplierBalance(
    openingBalance,
    invoices,
    debitedByInvoice,
    sumOpeningPayments(openingPaymentHistory)
  );

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: SupplierListOptions = {}
): Promise<{ totalCount: number; result: supplierDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...(await buildSearchConditionFast(options.search, ["name", "email", "phone"], filter, "supplier")),
    ...buildExactFilters(options as Record<string, unknown>, {
      supplierType: "supplierType",
      status: "status",
    }),
  };

  const { data, count } = await pageWithCount(SupplierModel, query, { createdAt: -1 }, startIndex, limit);

  const supplierIds = data.map((s) => s._id);
  const invoices = await PurchaseInvoiceModel.find({ supplierId: { $in: supplierIds } })
    .select("supplierId total paymentHistory refundHistory stockApplied")
    .lean();
  const invoicesBySupplier = new Map<string, typeof invoices>();
  for (const inv of invoices) {
    const key = String(inv.supplierId);
    if (!invoicesBySupplier.has(key)) invoicesBySupplier.set(key, []);
    invoicesBySupplier.get(key)!.push(inv);
  }
  const debitedByInvoice = await loadAppliedDebits(invoices);
  const assetOwed = await assetPurchaseOwedBySupplier(supplierIds.map(String));

  const result = data.map((s) => {
    const supplierInvoices = invoicesBySupplier.get(String(s._id)) || [];
    return mapDbToDto(
      s,
      balanceFor(s.openingBalance || 0, supplierInvoices, debitedByInvoice, s.openingPaymentHistory) + (assetOwed.get(String(s._id)) || 0),
      supplierInvoices.length > 0
    );
  });

  return { totalCount: count, result };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<supplierDto | null> => {
  const data = await SupplierModel.findOne({ _id: id, ...filter }).lean();
  if (!data) return null;
  const invoices = await PurchaseInvoiceModel.find({ supplierId: id }).select("total paymentHistory refundHistory stockApplied").lean();
  const debitedByInvoice = await loadAppliedDebits(invoices);
  return mapDbToDto(
    data,
    balanceFor(data.openingBalance || 0, invoices, debitedByInvoice, data.openingPaymentHistory) +
      ((await assetPurchaseOwedBySupplier([id])).get(id) || 0),
    invoices.length > 0
  );
};

export interface InvoiceListOptions {
  fromDate?: string;
  toDate?: string;
  amount?: number;
  invoiceNumber?: string;
}

const buildInvoiceDateFilter = (options: InvoiceListOptions) => {
  const dateFilter: Record<string, unknown> = {};
  if (options.fromDate) dateFilter.$gte = new Date(options.fromDate);
  if (options.toDate) dateFilter.$lte = new Date(options.toDate);
  return Object.keys(dateFilter).length ? { date: dateFilter } : {};
};

const getInvoices = async (
  supplierId: string,
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: InvoiceListOptions = {}
): Promise<{ totalCount: number; result: ReturnType<typeof mapInvoiceList> }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    supplierId,
    ...filter,
    ...buildInvoiceDateFilter(options),
    ...(options.invoiceNumber ? buildSearchCondition(options.invoiceNumber, ["invoiceNumber"]) : {}),
    ...(options.amount !== undefined && !Number.isNaN(options.amount) ? { total: options.amount } : {}),
  };
  const data = await PurchaseInvoiceModel.find(query)
    .populate("supplierId", "name")
    .populate("warehouseId", "name")
    .skip(startIndex)
    .limit(limit)
    .sort({ createdAt: -1 })
    .lean();
  const count = await PurchaseInvoiceModel.countDocuments(query);
  const mapped = mapInvoiceList(data);
  const debitedByInvoice = await getDebitedAmounts(mapped.map((d) => d.id));
  return {
    totalCount: count,
    result: mapped.map((dto) => applyReturnFigures(dto, debitedByInvoice.get(dto.id) || 0)),
  };
};

export type PaymentListOptions = InvoiceListOptions;

const getPayments = async (
  supplierId: string,
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: PaymentListOptions = {}
) => {
  const supplier = await SupplierModel.findOne({ _id: supplierId, ...filter })
    .select("openingPaymentHistory")
    .lean();
  if (!supplier) {
    return { totalCount: 0, result: [] };
  }

  const invoiceQuery: Record<string, unknown> = {
    supplierId,
    ...filter,
    ...(options.invoiceNumber ? buildSearchCondition(options.invoiceNumber, ["invoiceNumber"]) : {}),
  };
  const invoices = await PurchaseInvoiceModel.find(invoiceQuery).select("invoiceNumber paymentHistory").lean();
  const fromDate = options.fromDate ? new Date(options.fromDate) : null;
  const toDate = options.toDate ? new Date(options.toDate) : null;

  const needle = (options.invoiceNumber || "").trim().toLowerCase();
  const assetPayments = (await assetPurchaseHistory([supplierId]))
    .filter((p) => !needle || p.label.toLowerCase().includes(needle))
    .flatMap((p) =>
      p.payments.map((pay) => ({
        ...pay,
        invoiceId: p.id as string | null,
        invoiceNumber: p.label,
        source: "asset" as const,
      }))
    );

  let allPayments = [
    ...assetPayments,
    ...invoices.flatMap((inv) =>
      (inv.paymentHistory || []).map((p) => ({
        invoiceId: String(inv._id),
        invoiceNumber: inv.invoiceNumber,
        source: "invoice" as const,
        date: p.date,
        amount: p.amount,
        method: p.method,
        reference: p.reference,
      }))
    ),
    ...(options.invoiceNumber
      ? []
      : (supplier.openingPaymentHistory || []).map((p) => ({
          invoiceId: null as string | null,
          invoiceNumber: "Opening balance",
          source: "opening" as const,
          date: p.date,
          amount: p.amount,
          method: p.method,
          reference: p.reference || null,
        }))),
  ];

  if (fromDate) allPayments = allPayments.filter((p) => p.date && new Date(p.date) >= fromDate);
  if (toDate) allPayments = allPayments.filter((p) => p.date && new Date(p.date) <= toDate);
  if (options.amount !== undefined && !Number.isNaN(options.amount)) {
    allPayments = allPayments.filter((p) => Number(p.amount) === options.amount);
  }

  allPayments.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
  const startIndex = (page - 1) * limit;
  return {
    totalCount: allPayments.length,
    result: allPayments.slice(startIndex, startIndex + limit).map((p) => ({ ...p, date: formatDateOnly(p.date) })),
  };
};

export interface LedgerEntry {
  id: string;
  date: string | null;
  type: "Invoice" | "Payment" | "DebitNote" | "Refund";
  reference: string | null;
  debit: number;
  credit: number;
  runningBalance: number;
}

const LEDGER_TYPE_ORDER: Record<LedgerEntry["type"], number> = {
  Invoice: 0,
  Payment: 1,
  DebitNote: 2,
  Refund: 3,
};

const ledgerCalendarKey = (value: Date | string | null | undefined): string =>
  formatDateOnly(value) || "";

const compareLedgerEntries = (
  a: { date: Date | string | null; type: LedgerEntry["type"] },
  b: { date: Date | string | null; type: LedgerEntry["type"] }
): number => {
  const day = ledgerCalendarKey(a.date).localeCompare(ledgerCalendarKey(b.date));
  if (day !== 0) return day;
  const type = LEDGER_TYPE_ORDER[a.type] - LEDGER_TYPE_ORDER[b.type];
  if (type !== 0) return type;
  const at = a.date ? new Date(a.date).getTime() : 0;
  const bt = b.date ? new Date(b.date).getTime() : 0;
  return at - bt;
};

const getLedger = async (
  supplierId: string,
  filter: Record<string, unknown>,
  page: number,
  limit: number
): Promise<{ totalCount: number; openingBalance: number; result: LedgerEntry[] }> => {
  const supplier = await SupplierModel.findOne({ _id: supplierId, ...filter }).lean();
  if (!supplier) {
    return { totalCount: 0, openingBalance: 0, result: [] };
  }

  // Opening stock isn't a purchase from this supplier (and nets to zero).
  const invoices = await PurchaseInvoiceModel.find({ supplierId, ...NOT_OPENING_STOCK })
    .select("invoiceNumber date receivedDate total paymentHistory refundHistory stockApplied")
    .lean();
  const debitNotes = await DebitNoteModel.find({
    supplierId,
    status: "Applied",
  })
    .select("dnNumber date total originalInvoiceId")
    .lean();

  // An invoice becomes a debt when its goods are received, not before.
  const invoiceEntries = invoices.filter((inv) => inv.stockApplied !== false).map((inv) => ({
    id: `inv-${inv._id}`,
    date: inv.date || null,
    type: "Invoice" as const,
    reference: inv.invoiceNumber || null,
    debit: Number(inv.total) || 0,
    credit: 0,
  }));

  const paymentEntries = invoices.flatMap((inv) =>
    (inv.paymentHistory || []).map((pay, idx) => ({
      id: `pay-${inv._id}-${idx}`,
      date: pay.date || null,
      type: "Payment" as const,
      reference: pay.reference || inv.invoiceNumber || null,
      debit: 0,
      credit: Number(pay.amount) || 0,
    }))
  );

  const openingPaymentEntries = (supplier.openingPaymentHistory || []).map((pay, idx) => ({
    id: `ob-pay-${idx}`,
    date: pay.date || null,
    type: "Payment" as const,
    reference: pay.reference || "Opening balance",
    debit: 0,
    credit: Number(pay.amount) || 0,
  }));

  const debitNoteEntries = debitNotes.map((dn) => ({
    id: `dn-${dn._id}`,
    date: dn.date || null,
    type: "DebitNote" as const,
    reference: dn.dnNumber || null,
    debit: 0,
    credit: Number(dn.total) || 0,
  }));

  const refundEntries = invoices.flatMap((inv) =>
    (inv.refundHistory || []).map((ref, idx) => ({
      id: `ref-${inv._id}-${idx}`,
      date: ref.date || null,
      type: "Refund" as const,
      reference: ref.reference || inv.invoiceNumber || null,
      debit: Number(ref.amount) || 0,
      credit: 0,
    }))
  );

  // Assets bought from this supplier on credit are part of what is owed.
  const assetEntries = (await assetPurchaseHistory([supplierId])).flatMap((p) => [
    { id: `asset-${p.id}`, date: p.date, type: "Invoice" as const, reference: p.label, debit: p.total, credit: 0 },
    ...p.payments.map((pay, idx) => ({
      id: `asset-pay-${p.id}-${idx}`,
      date: pay.date,
      type: "Payment" as const,
      reference: pay.reference || p.label,
      debit: 0,
      credit: pay.amount,
    })),
  ]);

  const openingBalance = Number(supplier.openingBalance) || 0;
  let runningBalance = openingBalance;
  const entries: LedgerEntry[] = [
    ...invoiceEntries,
    ...paymentEntries,
    ...openingPaymentEntries,
    ...debitNoteEntries,
    ...refundEntries,
    ...assetEntries,
  ]
    .sort(compareLedgerEntries)
    .map((e) => {
      runningBalance += e.debit - e.credit;
      return { ...e, date: formatDateOnly(e.date), runningBalance };
    });

  const startIndex = (page - 1) * limit;
  return {
    totalCount: entries.length,
    openingBalance,
    result: entries.slice(startIndex, startIndex + limit),
  };
};

const getBalance = async (supplierId: string, filter: Record<string, unknown>): Promise<number | null> => {
  const supplier = await SupplierModel.findOne({ _id: supplierId, ...filter }).lean();
  if (!supplier) return null;
  const invoices = await PurchaseInvoiceModel.find({ supplierId }).select("total paymentHistory refundHistory stockApplied").lean();
  const debitedByInvoice = await loadAppliedDebits(invoices);
  return (
    balanceFor(supplier.openingBalance || 0, invoices, debitedByInvoice, supplier.openingPaymentHistory) +
    ((await assetPurchaseOwedBySupplier([supplierId])).get(supplierId) || 0)
  );
};

export interface DebitCreditSummary {
  openingBalance: number;
  openingBalancePaid: number;
  remainingOpeningBalance: number;
  totalPaid: number;
  balanceDue: number;
}

const getDebitCreditSummary = async (
  supplierId: string,
  filter: Record<string, unknown>
): Promise<DebitCreditSummary | null> => {
  const supplier = await SupplierModel.findOne({ _id: supplierId, ...filter }).lean();
  if (!supplier) return null;
  const invoices = await PurchaseInvoiceModel.find({ supplierId }).select("total paymentHistory refundHistory stockApplied").lean();
  const openingBalance = supplier.openingBalance || 0;
  const openingBalancePaid = sumOpeningPayments(supplier.openingPaymentHistory);
  const invoicePaid = invoices.reduce(
    (sum, inv) => sum + (inv.paymentHistory || []).reduce((s, p) => s + (p.amount || 0), 0),
    0
  );
  const debitedByInvoice = await loadAppliedDebits(invoices);
  return {
    openingBalance,
    openingBalancePaid,
    remainingOpeningBalance: Math.max(0, openingBalance - openingBalancePaid),
    totalPaid: invoicePaid + openingBalancePaid + assetPaidTotal(await assetPurchaseHistory([supplierId])),
    balanceDue:
      balanceFor(openingBalance, invoices, debitedByInvoice, supplier.openingPaymentHistory) +
      ((await assetPurchaseOwedBySupplier([supplierId])).get(supplierId) || 0),
  };
};

const getRaw = async (id: string, filter: Record<string, unknown>) => {
  return SupplierModel.findOne({ _id: id, ...filter });
};

const update = async (
  id: string,
  data: Partial<CreateSupplierInput>,
  filter: Record<string, unknown>,
  updatedBy?: string
): Promise<SupplierResult> => {
  data = clientFields(data);
  validEmail(data.email);
  checkPartyText(data, true);
  const supplier = await SupplierModel.findOne({ _id: id, ...filter }).lean();
  if (!supplier) {
    return { errorCode: "not_found", result: null };
  }
  if (data.phone !== undefined && data.phone !== supplier.phone) {
    const scope: TenantScope = {
      adminId: supplier.adminId ? String(supplier.adminId) : null,
      merchantId: supplier.merchantId ? String(supplier.merchantId) : null,
    };
    const existing = await findDuplicatePhone(data.phone, scope, id);
    if (existing) {
      return { errorCode: "duplicate_phone", result: null };
    }
  }

  let patch: Partial<CreateSupplierInput> = { ...data };
  let openingDelta = 0;
  if (data.openingBalance !== undefined) {
    nonNegativeMoney(data.openingBalance, "Opening balance");
    const next = money(data.openingBalance);
    const current = money(supplier.openingBalance);
    const paid = sumOpeningPayments(supplier.openingPaymentHistory);
    if (next < paid) {
      return { errorCode: "opening_balance_below_paid", result: null };
    }
    if (next !== current) {
      const locked = await hasPurchaseInvoice(id);
      if (locked) {
        return { errorCode: "opening_balance_locked", result: null };
      }
      openingDelta = next - current;
    }
    patch = { ...patch, openingBalance: next };
  }
  if ((data as any).openingBalanceDate !== undefined) {
    patch = { ...patch, openingBalanceDate: optionalPastDate((data as any).openingBalanceDate, "Opening balance date") } as typeof patch;
  }

  const updateData = {
    ...patch,
    ...(data.licenseExpiryDate !== undefined
      ? { licenseExpiryDate: data.licenseExpiryDate ? toDateOnly(data.licenseExpiryDate) : null }
      : {}),
    updatedAt: new Date(),
  };
  const updated = await SupplierModel.findOneAndUpdate({ _id: id, ...filter }, { $set: updateData }, { returnDocument: "after" }).lean();
  if (!updated) {
    return { errorCode: "not_found", result: null };
  }

  if (openingDelta !== 0 && updatedBy) {
    const scope: TenantScope = {
      adminId: updated.adminId ? String(updated.adminId) : null,
      merchantId: updated.merchantId ? String(updated.merchantId) : null,
    };
    await postSupplierOpeningRecognition({
      scope,
      createdBy: updatedBy,
      partyName: updated.name || "",
      delta: openingDelta,
    });
  }

  const locked = await hasPurchaseInvoice(id);
  return { errorCode: "success", result: mapDbToDto(updated, null, locked) };
};

const addOpeningPayment = async (
  id: string,
  data: { date: string; amount: number; method?: string; reference?: string; bankAccountId?: string | null },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<SupplierResult> => {
  positiveMoney(data.amount, "Amount");
  notInFuture(data.date, "Date");
  const supplier = await SupplierModel.findOne({ _id: id, ...filter });
  if (!supplier) {
    return { errorCode: "not_found", result: null };
  }

  const amount = money(data.amount);
  if (!amount || !data.date) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const paid = sumOpeningPayments(supplier.openingPaymentHistory);
  const remaining = money(supplier.openingBalance) - paid;
  if (amount > remaining) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const scope: TenantScope = {
    adminId: supplier.adminId ? String(supplier.adminId) : null,
    merchantId: supplier.merchantId ? String(supplier.merchantId) : null,
  };

  await postSupplierOpeningPayment({
    scope,
    createdBy,
    partyName: supplier.name || "",
    amount,
    method: data.method,
    bankAccountId: data.bankAccountId || null,
    date: new Date(data.date),
  });

  supplier.openingPaymentHistory = [
    ...(supplier.openingPaymentHistory || []),
    {
      date: toDateOnly(data.date),
      amount,
      method: data.method || null,
      reference: data.reference || null,
      bankAccountId: data.method !== "Cash" && data.bankAccountId ? data.bankAccountId : null,
    },
  ];
  supplier.updatedAt = new Date();
  await supplier.save();

  const invoices = await PurchaseInvoiceModel.find({ supplierId: id }).select("total paymentHistory refundHistory stockApplied").lean();
  const debitedByInvoice = await loadAppliedDebits(invoices);
  const locked = invoices.length > 0;
  return {
    errorCode: "success",
    result: mapDbToDto(
      supplier,
      balanceFor(supplier.openingBalance || 0, invoices, debitedByInvoice, supplier.openingPaymentHistory),
      locked
    ),
  };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<SupplierResult> => {
  const deleted = await SupplierModel.findOne({ _id: id, ...filter }).lean();
  if (!deleted) {
    return { errorCode: "not_found", result: null };
  }
  // Its invoices, notes and opening balance are on the ledger — deleting the
  // supplier would orphan them and leave the balance with no owner.
  const inUse =
    (await PurchaseInvoiceModel.exists({ supplierId: id })) ||
    (await DebitNoteModel.exists({ supplierId: id })) ||
    (await AssetPurchaseModel.exists({ supplierId: id })) ||
    Number(deleted.openingBalance) > 0 ||
    (deleted.openingPaymentHistory || []).length > 0;
  if (inUse) {
    invalid("This supplier has invoices, notes, asset purchases or an opening balance and can't be deleted.");
  }
  await SupplierModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(deleted) };
};

// Every write path is one all-or-nothing transaction (document + stock +
// journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const addOpeningPaymentTx = transactional(addOpeningPayment);
const deleteByIDTx = transactional(deleteByID);

export {
  createTx as create,
  getAll,
  get,
  getRaw,
  getInvoices,
  getPayments,
  getLedger,
  getBalance,
  getDebitCreditSummary,
  updateTx as update,
  addOpeningPaymentTx as addOpeningPayment,
  deleteByIDTx as deleteByID,
};
