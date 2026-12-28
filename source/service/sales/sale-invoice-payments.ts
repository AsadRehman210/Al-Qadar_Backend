import { invalid,notInFuture,positiveMoney } from "../../utility/helper/input-guard";
import { SaleInvoiceModel } from "../../model/sales/sale-invoice-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/sales/sale-invoice-mapper";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { createJournalEntry } from "../finance/journal-service";
import { ensureAccountsReceivable } from "../../utility/helper/finance-accounts";
import { toDateOnly } from "../../utility/helper/date-only";
import { SaleInvoiceResult,getCreditedAmounts,populateAll,storeReturnStatus } from "./sale-invoice-shared";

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

// Records a payment, recomputes paymentStatus, posts the AR-clearing entry.
/** A payment or refund can't be dated before the invoice it belongs to. */
const assertNotBeforeInvoice = (date: unknown, invoice: { invoiceDate?: unknown; createdAt?: unknown }, label: string): void => {
  const d = String(toDateOnly(date as any) instanceof Date ? (toDateOnly(date as any) as Date).toISOString() : date).slice(0, 10);
  const ref: any = invoice.invoiceDate || invoice.createdAt;
  const inv = String(ref?.toISOString?.() || ref || "").slice(0, 10);
  if (inv && d && d < inv) invalid(`${label} can't be before the invoice date (${inv}).`);
};

export const addPayment = async (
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
  ];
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
export const addRefund = async (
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
  ];

  await invoice.save();
  await storeReturnStatus(id);
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};
