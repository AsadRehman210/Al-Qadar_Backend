import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { createJournalEntry } from "../../service/finance/journal-service";
import { ensureAccountsPayable, ensureAccountsReceivable } from "./finance-accounts";
import { TenantScope } from "./tenant-scope";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { invalid } from "./input-guard";

const getCashOrBankAccount = async (scope: TenantScope, method: string | undefined, bankAccountId?: string | null) => {
  // A chosen bank account posts to its own ledger account (same rule as
  // invoice payments); otherwise Cash -> 1000, anything else -> 1010.
  if (bankAccountId && method !== "Cash") {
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
  const account = await ChartOfAccountModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    code,
  }).lean();
  if (!account) {
    throw new Error(`Chart of Accounts is missing code ${code} for this tenant.`);
  }
  return account;
};

const getRetainedEarnings = async (scope: TenantScope) => {
  return ChartOfAccountModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    code: "3000",
  }).lean();
};

/** Recognize (or adjust) supplier opening balance on Accounts Payable. */
export const postSupplierOpeningRecognition = async (params: {
  scope: TenantScope;
  createdBy: string;
  partyName: string;
  delta: number;
  date?: Date;
}) => {
  if (!params.delta) return;
  const retained = await getRetainedEarnings(params.scope);
  if (!retained) {
    throw new Error("Chart of Accounts is missing code 3000 (Retained Earnings) for this tenant.");
  }
  const payable = await ensureAccountsPayable(params.scope, params.createdBy);
  const abs = Math.abs(params.delta);
  // Increase opening owed: Dr Retained Earnings / Cr Accounts Payable
  // Decrease: reverse
  const lines =
    params.delta > 0
      ? [
          { accountId: String(retained._id), debit: abs, credit: 0 },
          { accountId: String(payable._id), debit: 0, credit: abs },
        ]
      : [
          { accountId: String(payable._id), debit: abs, credit: 0 },
          { accountId: String(retained._id), debit: 0, credit: abs },
        ];
  await createJournalEntry({
    tenant: params.scope,
    createdBy: params.createdBy,
    date: params.date || new Date(),
    memo: `Opening balance — Supplier ${params.partyName}`,
    lines,
  });
};

/** Recognize (or adjust) customer opening balance on Accounts Receivable. */
export const postCustomerOpeningRecognition = async (params: {
  scope: TenantScope;
  createdBy: string;
  partyName: string;
  delta: number;
  date?: Date;
}) => {
  if (!params.delta) return;
  const retained = await getRetainedEarnings(params.scope);
  if (!retained) {
    throw new Error("Chart of Accounts is missing code 3000 (Retained Earnings) for this tenant.");
  }
  const receivable = await ensureAccountsReceivable(params.scope, params.createdBy);
  const abs = Math.abs(params.delta);
  // Increase opening owed by customer: Dr Accounts Receivable / Cr Retained Earnings
  const lines =
    params.delta > 0
      ? [
          { accountId: String(receivable._id), debit: abs, credit: 0 },
          { accountId: String(retained._id), debit: 0, credit: abs },
        ]
      : [
          { accountId: String(retained._id), debit: abs, credit: 0 },
          { accountId: String(receivable._id), debit: 0, credit: abs },
        ];
  await createJournalEntry({
    tenant: params.scope,
    createdBy: params.createdBy,
    date: params.date || new Date(),
    memo: `Opening balance — Customer ${params.partyName}`,
    lines,
  });
};

/** Pay supplier opening balance: Dr Accounts Payable / Cr Cash or Bank. */
export const postSupplierOpeningPayment = async (params: {
  scope: TenantScope;
  createdBy: string;
  partyName: string;
  amount: number;
  method?: string;
  bankAccountId?: string | null;
  date: Date;
}) => {
  const payable = await ensureAccountsPayable(params.scope, params.createdBy);
  const cashOrBank = await getCashOrBankAccount(params.scope, params.method, params.bankAccountId);
  await createJournalEntry({
    tenant: params.scope,
    createdBy: params.createdBy,
    date: params.date,
    memo: `Opening balance payment — Supplier ${params.partyName}`,
    lines: [
      { accountId: String(payable._id), debit: params.amount, credit: 0 },
      { accountId: String(cashOrBank._id), debit: 0, credit: params.amount },
    ],
  });
};

/** Collect customer opening balance: Dr Cash or Bank / Cr Accounts Receivable. */
export const postCustomerOpeningPayment = async (params: {
  scope: TenantScope;
  createdBy: string;
  partyName: string;
  amount: number;
  method?: string;
  bankAccountId?: string | null;
  date: Date;
}) => {
  const receivable = await ensureAccountsReceivable(params.scope, params.createdBy);
  const cashOrBank = await getCashOrBankAccount(params.scope, params.method, params.bankAccountId);
  await createJournalEntry({
    tenant: params.scope,
    createdBy: params.createdBy,
    date: params.date,
    memo: `Opening balance receipt — Customer ${params.partyName}`,
    lines: [
      { accountId: String(cashOrBank._id), debit: params.amount, credit: 0 },
      { accountId: String(receivable._id), debit: 0, credit: params.amount },
    ],
  });
};
