import { invalid,notInFuture,positiveMoney } from "../../utility/helper/input-guard";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { PurchaseInvoiceModel } from "../../model/purchase/purchase-invoice-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/purchase/purchase-invoice-mapper";
import { createJournalEntry } from "../finance/journal-service";
import { ensureAccountsPayable } from "../../utility/helper/finance-accounts";
import { toDateOnly } from "../../utility/helper/date-only";
import { PurchaseInvoiceResult,getDebitedAmounts,populateAll,storeReturnStatus } from "./purchase-invoice-shared";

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

/** A payment or refund can't be dated before the invoice it belongs to. */
const assertNotBeforeInvoice = (date: unknown, invoice: { date?: unknown }, label: string): void => {
  const d = String(date || "").slice(0, 10);
  const ref: any = invoice.date;
  const inv = String(ref?.toISOString?.() || ref || "").slice(0, 10);
  if (inv && d && d < inv) invalid(`${label} can't be before the invoice date (${inv}).`);
};

export const addPayment = async (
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
  ];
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
export const addRefund = async (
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
  ];

  await invoice.save();
  await storeReturnStatus(id);
  await populateAll(invoice);
  return { errorCode: "success", result: mapDbToDto(invoice) };
};
