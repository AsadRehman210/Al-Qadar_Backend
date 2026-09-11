import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { createJournalEntry } from "../../service/finance/journal-service";
import { ensureAccountsPayable, ensureAccountsReceivable } from "./finance-accounts";
import { TenantScope } from "./tenant-scope";

const getCashOrBankAccount = async (scope: TenantScope, method: string | undefined) => {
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
  date: Date;
}) => {
  const payable = await ensureAccountsPayable(params.scope, params.createdBy);
  const cashOrBank = await getCashOrBankAccount(params.scope, params.method);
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
  date: Date;
}) => {
  const receivable = await ensureAccountsReceivable(params.scope, params.createdBy);
  const cashOrBank = await getCashOrBankAccount(params.scope, params.method);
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
