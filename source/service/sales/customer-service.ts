import { transactional } from "../../utility/helper/transaction";
import { AssetModel } from "../../model/asset/asset-model";
import { assetSaleHistory, assetSaleOwedByCustomer } from "../asset/asset-sale-receivable";
import { positiveMoney, nonNegativeMoney, validEmail, nonNegative, invalid, optionalPastDate, notInFuture, checkPartyText } from "../../utility/helper/input-guard";
import { stripProtected } from "../../utility/helper/pick";
import { CustomerModel } from "../../model/sales/customer-model";
import { SaleInvoiceModel, saleDateMatch } from "../../model/sales/sale-invoice-model";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { customerDto } from "../../utility/dtos/sales/customer-dto";
import { mapDbToDto } from "../../utility/mapper/sales/customer-mapper";
import { mapDbListToDtoList as mapInvoiceList } from "../../utility/mapper/sales/sale-invoice-mapper";
import { pageWithCount, buildSearchCondition, buildSearchConditionFast, buildExactFilters } from "../../utility/helper/list-query";
import { formatDateOnly, toDateOnly } from "../../utility/helper/date-only";
import { money, computeCustomerBalance, sumOpeningPayments } from "../../utility/helper/customer-balance";
import {
  postCustomerOpeningRecognition,
  postCustomerOpeningPayment,
} from "../../utility/helper/opening-balance-journals";
import { getCreditedAmounts, applyReturnFigures } from "./sale-invoice-service";

export interface CustomerListOptions {
  search?: string;
  customerType?: string;
  status?: string;
}

interface CreateCustomerInput {
  name: string;
  email?: string;
  phone: string;
  emergencyPhone?: string;
  address?: string;
  city?: string;
  country?: string;
  customerType?: string;
  companyName?: string;
  customerSegment?: string;
  taxNumber?: string;
  registrationNumber?: string;
  openingBalance?: number;
  creditLimit?: number;
  creditDays?: number;
  status?: string;
}

interface CustomerResult {
  errorCode:
    | "success"
    | "not_found"
    | "duplicate_phone"
    | "opening_balance_locked"
    | "opening_balance_below_paid"
    | "exceeds_balance";
  result: customerDto | null;
}

// Phone is the customer's real identity now (customerCode is gone) — unique
// per tenant, checked on both create and update (excluding self on update).
const findDuplicatePhone = async (phone: string, scope: TenantScope, excludeId?: string) => {
  return CustomerModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    phone,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).lean();
};

// Fields the client may never write: tenant/ownership keys and the opening
// payment record (it is only ever appended by addOpeningPayment, together
// with its journal entry — overwriting it let a paid balance be collected
// again, and setting adminId moved the customer to another tenant).
const clientFields = <T extends object>(data: T): T => {
  const out = stripProtected(data as Record<string, unknown>);
  delete out.openingPaymentHistory;
  return out as T;
};

const create = async (
  data: CreateCustomerInput,
  scope: TenantScope,
  createdBy: string
): Promise<CustomerResult> => {
  data = clientFields(data);
  checkPartyText(data, false);
  validEmail(data.email);
  nonNegativeMoney((data as { openingBalance?: unknown }).openingBalance, "Opening balance");
  nonNegativeMoney((data as { creditLimit?: unknown }).creditLimit, "Credit limit");
  nonNegative((data as { creditDays?: unknown }).creditDays, "Credit days");
  const existing = await findDuplicatePhone(data.phone, scope);
  if (existing) {
    return { errorCode: "duplicate_phone", result: null };
  }

  const openingBalance = money(data.openingBalance);
  const openingBalanceDate = openingBalance > 0 ? optionalPastDate((data as any).openingBalanceDate, "Opening balance date") : null;
  const customer = await CustomerModel.create({
    ...data,
    openingBalance,
    openingBalanceDate,
    openingPaymentHistory: [],
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  if (openingBalance > 0) {
    await postCustomerOpeningRecognition({
      scope,
      createdBy,
      partyName: customer.name || "",
      delta: openingBalance,
    });
  }

  return { errorCode: "success", result: mapDbToDto(customer, openingBalance, false) };
};

// Cancelled invoices are reversed on the ledger — they never happened
// financially, so they must not lock opening balance or appear in derived
// balances. Lock is per this customer only, never tenant-wide.
const notCancelled = { deliveryStatus: { $ne: "Cancelled" } };

const hasNonCancelledSaleInvoice = async (customerId: string): Promise<boolean> => {
  const found = await SaleInvoiceModel.exists({ customerId, ...notCancelled } as any);
  return Boolean(found);
};

const loadAppliedCredits = async (invoices: { _id?: unknown }[]) =>
  getCreditedAmounts(invoices.map((inv) => String(inv._id)).filter((id) => id && id !== "undefined"));

const balanceFor = (
  openingBalance: number,
  invoices: Parameters<typeof computeCustomerBalance>[1],
  creditedByInvoice: Map<string, number>,
  openingPaymentHistory?: { amount?: number | null }[] | null
) =>
  computeCustomerBalance(
    openingBalance,
    invoices,
    creditedByInvoice,
    sumOpeningPayments(openingPaymentHistory)
  );
const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: CustomerListOptions = {}
): Promise<{ totalCount: number; result: customerDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...(await buildSearchConditionFast(options.search, ["name", "email", "phone"], filter, "customer")),
    ...buildExactFilters(options as Record<string, unknown>, {
      customerType: "customerType",
      status: "status",
    }),
  };

  // Newest first — matches Sale/Purchase Invoice's own list ordering, so a
  // just-added customer shows up on page 1 immediately instead of wherever
  // its name happens to fall alphabetically.
  const { data, count } = await pageWithCount(CustomerModel, query, { createdAt: -1 }, startIndex, limit);

  const customerIds = data.map((c) => c._id);
  const invoices = await SaleInvoiceModel.find({ customerId: { $in: customerIds }, ...notCancelled } as any)
    .select("customerId total paymentHistory refundHistory")
    .lean();
  const invoicesByCustomer = new Map<string, typeof invoices>();
  for (const inv of invoices) {
    const key = String(inv.customerId);
    if (!invoicesByCustomer.has(key)) invoicesByCustomer.set(key, []);
    invoicesByCustomer.get(key)!.push(inv);
  }
  const creditedByInvoice = await loadAppliedCredits(invoices);
  const assetOwed = await assetSaleOwedByCustomer(data.map((c) => String(c._id)));

  const result = data.map((c) =>
    mapDbToDto(
      c,
      balanceFor(
        c.openingBalance || 0,
        invoicesByCustomer.get(String(c._id)) || [],
        creditedByInvoice,
        c.openingPaymentHistory
      ) + (assetOwed.get(String(c._id)) || 0),
      (invoicesByCustomer.get(String(c._id)) || []).length > 0
    )
  );

  return { totalCount: count, result };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<customerDto | null> => {
  const data = await CustomerModel.findOne({ _id: id, ...filter }).lean();
  if (!data) return null;
  const invoices = await SaleInvoiceModel.find({ customerId: id, ...notCancelled } as any).select("total paymentHistory refundHistory").lean();
  const creditedByInvoice = await loadAppliedCredits(invoices);
  const assetOwed = (await assetSaleOwedByCustomer([id])).get(id) || 0;
  return mapDbToDto(
    data,
    balanceFor(data.openingBalance || 0, invoices, creditedByInvoice, data.openingPaymentHistory) + assetOwed,
    invoices.length > 0
  );
};

export interface InvoiceListOptions {
  fromDate?: string;
  toDate?: string;
  amount?: number;
  invoiceNumber?: string;
  deliveryStatus?: string;
  paymentStatus?: string;
}

// Filters on the invoice date (createdAt for older invoices); the end date
// covers that whole day.
const buildInvoiceDateFilter = (options: InvoiceListOptions) => {
  const start = options.fromDate ? toDateOnly(options.fromDate) : null;
  let end: Date | null = null;
  if (options.toDate) {
    end = toDateOnly(options.toDate);
    end.setUTCHours(23, 59, 59, 999);
  }
  return saleDateMatch(start, end);
};

// GET /:id/invoices — every Sale Invoice for this customer (including
// Cancelled — history stays visible), paginated, with date/amount/
// invoice-number/delivery/payment filters applied server-side.
const getInvoices = async (
  customerId: string,
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: InvoiceListOptions = {}
): Promise<{ totalCount: number; result: ReturnType<typeof mapInvoiceList> }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    customerId,
    ...filter,
    ...buildExactFilters(options as Record<string, unknown>, {
      deliveryStatus: "deliveryStatus",
      paymentStatus: "paymentStatus",
    }),
    // $and: the date filter and the search each use $or.
    $and: [
      buildInvoiceDateFilter(options),
      options.invoiceNumber ? buildSearchCondition(options.invoiceNumber, ["invoiceNumber"]) : {},
    ],
    ...(options.amount !== undefined && !Number.isNaN(options.amount) ? { total: options.amount } : {}),
  };
  const data = await SaleInvoiceModel.find(query)
    .populate("customerId", "name")
    .populate("warehouseId", "name")
    .skip(startIndex)
    .limit(limit)
    .sort({ createdAt: -1 })
    .lean();
  const count = await SaleInvoiceModel.countDocuments(query);
  const mapped = mapInvoiceList(data);
  const creditedByInvoice = await getCreditedAmounts(mapped.map((d) => d.id));
  return {
    totalCount: count,
    result: mapped.map((dto) => applyReturnFigures(dto, creditedByInvoice.get(dto.id) || 0)),
  };
};

export type PaymentListOptions = InvoiceListOptions;

// GET /:id/payments — every payment entry across this customer's invoices,
// flattened, filtered (date/amount/invoice number) and sorted newest-first.
// Paginated in-memory since these are embedded sub-documents, not their own
// collection — the filters are applied before pagination so the page counts
// stay correct.
const getPayments = async (
  customerId: string,
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: PaymentListOptions = {}
) => {
  const customer = await CustomerModel.findOne({ _id: customerId, ...filter })
    .select("openingPaymentHistory")
    .lean();
  if (!customer) {
    return { totalCount: 0, result: [] };
  }

  const invoiceQuery: Record<string, unknown> = {
    customerId,
    ...filter,
    ...notCancelled,
    ...(options.invoiceNumber ? buildSearchCondition(options.invoiceNumber, ["invoiceNumber"]) : {}),
  };
  const invoices = await SaleInvoiceModel.find(invoiceQuery).select("invoiceNumber paymentHistory").lean();
  const fromDate = options.fromDate ? new Date(options.fromDate) : null;
  const toDate = options.toDate ? new Date(options.toDate) : null;
  const needle = (options.invoiceNumber || "").trim().toLowerCase();
  const assetReceipts = (await assetSaleHistory(customerId))
    .filter((sale) => !needle || sale.label.toLowerCase().includes(needle))
    .flatMap((sale) =>
      sale.receipts.map((r: { date: Date | null; amount: number; method: string | null; reference: string | null }) => ({
        ...r,
        invoiceId: sale.id as string | null,
        invoiceNumber: sale.label,
        source: "asset" as const,
      }))
    );

  let allPayments = [
    ...assetReceipts,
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
      : (customer.openingPaymentHistory || []).map((p) => ({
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
  type: "Invoice" | "Payment" | "CreditNote" | "Refund";
  reference: string | null;
  debit: number;
  credit: number;
  runningBalance: number;
}

const LEDGER_TYPE_ORDER: Record<LedgerEntry["type"], number> = {
  Invoice: 0,
  Payment: 1,
  CreditNote: 2,
  Refund: 3,
};

// Invoice rows use createdAt (a real timestamp). Payments / credit notes /
// refunds use a date-only field stored at midnight UTC. Comparing those
// raw instants puts a same-day payment or CN *before* the invoice, which
// breaks the statement. Sort by calendar day first, then type so the
// running balance always goes Invoice → Payment → CreditNote → Refund.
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

// GET /:id/ledger — a single, dedicated, paginated statement of every debit
// (invoice) and credit (payment) for this customer, oldest first, with a
// running balance — its own endpoint rather than the frontend re-deriving
// this off the Invoices tab's own API response, so the running balance is
// always computed once, server-side, off the complete history (pagination
// only slices the already-fully-computed, already-ordered result).
const getLedger = async (
  customerId: string,
  filter: Record<string, unknown>,
  page: number,
  limit: number
): Promise<{ totalCount: number; openingBalance: number; result: LedgerEntry[] }> => {
  const customer = await CustomerModel.findOne({ _id: customerId, ...filter }).lean();
  if (!customer) {
    return { totalCount: 0, openingBalance: 0, result: [] };
  }

  const invoices = await SaleInvoiceModel.find({ customerId, ...notCancelled } as any).select("invoiceNumber invoiceDate createdAt total paymentHistory refundHistory").lean();
  const creditNotes = await CreditNoteModel.find({
    customerId,
    status: "Applied",
  }).select("cnNumber date total originalInvoiceId").lean();

  const invoiceEntries = invoices.map((inv) => ({
    id: `inv-${inv._id}`,
    date: inv.invoiceDate || inv.createdAt || null,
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

  const openingPaymentEntries = (customer.openingPaymentHistory || []).map((pay, idx) => ({
    id: `ob-pay-${idx}`,
    date: pay.date || null,
    type: "Payment" as const,
    reference: pay.reference || "Opening balance",
    debit: 0,
    credit: Number(pay.amount) || 0,
  }));

  const creditNoteEntries = creditNotes.map((cn) => ({
    id: `cn-${cn._id}`,
    date: cn.date || null,
    type: "CreditNote" as const,
    reference: cn.cnNumber || null,
    debit: 0,
    credit: Number(cn.total) || 0,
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

  // Assets sold to this customer on credit are part of what they owe.
  const assetSales = await assetSaleHistory(customerId);
  const assetEntries = assetSales.flatMap((sale) => [
    { id: `asset-${sale.id}`, date: sale.date, type: "Invoice" as const, reference: sale.label, debit: sale.total, credit: 0 },
    ...sale.receipts.map((r: { date: Date | null; amount: number; reference: string | null }, idx: number) => ({
      id: `asset-pay-${sale.id}-${idx}`,
      date: r.date,
      type: "Payment" as const,
      reference: r.reference || sale.label,
      debit: 0,
      credit: r.amount,
    })),
  ]);

  const openingBalance = Number(customer.openingBalance) || 0;
  let runningBalance = openingBalance;
  const entries: LedgerEntry[] = [
    ...invoiceEntries,
    ...paymentEntries,
    ...openingPaymentEntries,
    ...creditNoteEntries,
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

// GET /:id/balance
const getBalance = async (customerId: string, filter: Record<string, unknown>): Promise<number | null> => {
  const customer = await CustomerModel.findOne({ _id: customerId, ...filter }).lean();
  if (!customer) return null;
  const invoices = await SaleInvoiceModel.find({ customerId, ...notCancelled } as any).select("total paymentHistory refundHistory").lean();
  const creditedByInvoice = await loadAppliedCredits(invoices);
  const assetOwed = (await assetSaleOwedByCustomer([customerId])).get(customerId) || 0;
  return balanceFor(customer.openingBalance || 0, invoices, creditedByInvoice, customer.openingPaymentHistory) + assetOwed;
};

export interface DebitCreditSummary {
  openingBalance: number;
  openingBalancePaid: number;
  remainingOpeningBalance: number;
  totalPaid: number;
  totalCredited: number;
  balanceDue: number;
}

// GET /:id/debit-credit-balance — the Debit/Credit Balance tab's only real
// data need (opening balance, total paid, balance due), computed here in
// one pass over just `total`/`paymentHistory` instead of the tab pulling
// every full invoice (lines, dates, statuses, ...) through the invoices
// list endpoint just to sum three numbers client-side.
const getDebitCreditSummary = async (
  customerId: string,
  filter: Record<string, unknown>
): Promise<DebitCreditSummary | null> => {
  const customer = await CustomerModel.findOne({ _id: customerId, ...filter }).lean();
  if (!customer) return null;
  const invoices = await SaleInvoiceModel.find({ customerId, ...notCancelled } as any).select("total paymentHistory refundHistory").lean();
  const openingBalance = customer.openingBalance || 0;
  const openingBalancePaid = sumOpeningPayments(customer.openingPaymentHistory);
  const invoicePaid = invoices.reduce(
    (sum, inv) => sum + (inv.paymentHistory || []).reduce((s, p) => s + (p.amount || 0), 0),
    0
  );
  const creditedByInvoice = await loadAppliedCredits(invoices);
  const totalCredited = [...creditedByInvoice.values()].reduce((sum, n) => sum + n, 0);
  const assetPaid = (await assetSaleHistory(customerId)).reduce(
    (sum, sale) => sum + sale.receipts.reduce((s: number, r: { amount: number }) => s + r.amount, 0),
    0
  );
  return {
    openingBalance,
    openingBalancePaid,
    remainingOpeningBalance: Math.max(0, openingBalance - openingBalancePaid),
    totalPaid: invoicePaid + openingBalancePaid + assetPaid,
    totalCredited,
    balanceDue:
      balanceFor(openingBalance, invoices, creditedByInvoice, customer.openingPaymentHistory) +
      ((await assetSaleOwedByCustomer([customerId])).get(customerId) || 0),
  };
};

const getRaw = async (id: string, filter: Record<string, unknown>) => {
  return CustomerModel.findOne({ _id: id, ...filter });
};

const update = async (
  id: string,
  data: Partial<CreateCustomerInput>,
  filter: Record<string, unknown>,
  updatedBy?: string
): Promise<CustomerResult> => {
  data = clientFields(data);
  validEmail(data.email);
  nonNegativeMoney((data as { creditLimit?: unknown }).creditLimit, "Credit limit");
  nonNegative((data as { creditDays?: unknown }).creditDays, "Credit days");
  checkPartyText(data, true);
  const customer = await CustomerModel.findOne({ _id: id, ...filter }).lean();
  if (!customer) {
    return { errorCode: "not_found", result: null };
  }
  if (data.phone !== undefined && data.phone !== customer.phone) {
    const scope: TenantScope = {
      adminId: customer.adminId ? String(customer.adminId) : null,
      merchantId: customer.merchantId ? String(customer.merchantId) : null,
    };
    const existing = await findDuplicatePhone(data.phone, scope, id);
    if (existing) {
      return { errorCode: "duplicate_phone", result: null };
    }
  }

  let openingDelta = 0;
  if (data.openingBalance !== undefined) {
    const next = money(data.openingBalance);
    const current = money(customer.openingBalance);
    const paid = sumOpeningPayments(customer.openingPaymentHistory);
    if (next < paid) {
      return { errorCode: "opening_balance_below_paid", result: null };
    }
    if (next !== current) {
      const locked = await hasNonCancelledSaleInvoice(id);
      if (locked) {
        return { errorCode: "opening_balance_locked", result: null };
      }
      openingDelta = next - current;
    }
    data = { ...data, openingBalance: next };
  }
  if ((data as any).openingBalanceDate !== undefined) {
    data = { ...data, openingBalanceDate: optionalPastDate((data as any).openingBalanceDate, "Opening balance date") } as typeof data;
  }

  const updated = await CustomerModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: { ...data, updatedAt: new Date() } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) {
    return { errorCode: "not_found", result: null };
  }

  if (openingDelta !== 0 && updatedBy) {
    const scope: TenantScope = {
      adminId: updated.adminId ? String(updated.adminId) : null,
      merchantId: updated.merchantId ? String(updated.merchantId) : null,
    };
    await postCustomerOpeningRecognition({
      scope,
      createdBy: updatedBy,
      partyName: updated.name || "",
      delta: openingDelta,
    });
  }

  const locked = await hasNonCancelledSaleInvoice(id);
  return { errorCode: "success", result: mapDbToDto(updated, null, locked) };
};

const addOpeningPayment = async (
  id: string,
  data: { date: string; amount: number; method?: string; reference?: string; bankAccountId?: string | null },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<CustomerResult> => {
  positiveMoney(data.amount, "Amount");
  notInFuture(data.date, "Date");
  const customer = await CustomerModel.findOne({ _id: id, ...filter });
  if (!customer) {
    return { errorCode: "not_found", result: null };
  }

  const amount = money(data.amount);
  if (!amount || !data.date) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const paid = sumOpeningPayments(customer.openingPaymentHistory);
  const remaining = money(customer.openingBalance) - paid;
  if (amount > remaining) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const scope: TenantScope = {
    adminId: customer.adminId ? String(customer.adminId) : null,
    merchantId: customer.merchantId ? String(customer.merchantId) : null,
  };

  await postCustomerOpeningPayment({
    scope,
    createdBy,
    partyName: customer.name || "",
    amount,
    method: data.method,
    bankAccountId: data.bankAccountId || null,
    date: new Date(data.date),
  });

  customer.openingPaymentHistory = [
    ...(customer.openingPaymentHistory || []),
    {
      date: toDateOnly(data.date),
      amount,
      method: data.method || null,
      reference: data.reference || null,
      bankAccountId: data.method !== "Cash" && data.bankAccountId ? data.bankAccountId : null,
    },
  ];
  customer.updatedAt = new Date();
  await customer.save();

  const invoices = await SaleInvoiceModel.find({ customerId: id, ...notCancelled } as any)
    .select("total paymentHistory refundHistory")
    .lean();
  const creditedByInvoice = await loadAppliedCredits(invoices);
  return {
    errorCode: "success",
    result: mapDbToDto(
      customer,
      balanceFor(customer.openingBalance || 0, invoices, creditedByInvoice, customer.openingPaymentHistory),
      invoices.length > 0
    ),
  };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<CustomerResult> => {
  const deleted = await CustomerModel.findOne({ _id: id, ...filter }).lean();
  if (!deleted) {
    return { errorCode: "not_found", result: null };
  }
  // Its invoices, notes and opening balance are on the ledger — deleting the
  // customer would orphan them and leave the balance with no owner.
  const inUse =
    (await SaleInvoiceModel.exists({ customerId: id })) ||
    (await CreditNoteModel.exists({ customerId: id })) ||
    Number(deleted.openingBalance) > 0 ||
    (deleted.openingPaymentHistory || []).length > 0 ||
    (await AssetModel.exists({ "disposal.customerId": id }));
  if (inUse) {
    invalid("This customer has invoices, notes or an opening balance and can't be deleted.");
  }
  await CustomerModel.deleteOne({ _id: id });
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
