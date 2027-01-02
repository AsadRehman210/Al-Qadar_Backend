import { nextCode } from "../../utility/helper/sequence";
import { assertBankFunds } from "./bank-funds";
import { transactional } from "../../utility/helper/transaction";
import { notInFuture, notBeforeYear2000, invalid, positiveMoney, nonNegativeMoney, checkLengths } from "../../utility/helper/input-guard";
import { getTenantCurrency } from "../account/account-service";
import { rollupSums } from "../../utility/helper/ledger-rollup";
import mongoose from "mongoose";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { TenantScope, toAggregateFilter } from "../../utility/helper/tenant-scope";
import { bankAccountDto } from "../../utility/dtos/finance/bank-account-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/bank-account-mapper";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { createJournalEntry, resolveAccountByCode } from "./journal-service";

export interface BankAccountListOptions {
  search?: string;
  status?: string;
}

interface CreateBankAccountInput {
  name: string;
  bankName?: string;
  accountNumber?: string;
  type: "Bank" | "Cash";
  currency?: string;
  openingBalance?: number;
}

interface BankAccountResult {
  errorCode: "success" | "not_found";
  result: bankAccountDto | null;
}

// Every bank/cash account gets its own backing Chart-of-Account entry (Asset,
// current_asset) — deposits/withdrawals post against this code through the
// same journal-service engine every other module uses, so the balance is
// never stored separately from the ledger.
const create = async (
  data: CreateBankAccountInput,
  scope: TenantScope,
  createdBy: string
): Promise<BankAccountResult> => {
  checkLengths(data, { name: ["Account name", 100], bankName: ["Bank name", 100], accountNumber: ["Account number", 24], currency: ["Currency", 3] });
  nonNegativeMoney(data.openingBalance, "Opening balance");
  // An opening balance needs 3000 Retained Earnings as its other side — it
  // used to be saved with no journal at all when that account was missing.
  const retainedEarnings = data.openingBalance
    ? await ChartOfAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, code: "3000" }).lean()
    : null;
  if (data.openingBalance && !retainedEarnings) invalid("Chart of Accounts is missing 3000 Retained Earnings for this tenant.");
  // Sequential per-tenant code under the Bank (1010) series — "BK" + a
  // timestamp could collide and sat outside the 1xxx asset range.
  const code = await nextCode({ model: ChartOfAccountModel, field: "code", prefix: "1010-", pad: 2, scope });
  const chartAccount = await ChartOfAccountModel.create({
    code,
    name: data.name,
    type: "Asset",
    subType: "current_asset",
    parentId: null,
    status: "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  const bankAccount = await BankAccountModel.create({
    name: data.name,
    bankName: data.bankName || null,
    accountNumber: data.accountNumber || null,
    type: data.type,
    // Locked to the books' own currency — whatever the client sends is ignored.
    currency: await getTenantCurrency(scope),
    chartAccountId: chartAccount._id,
    openingBalance: data.openingBalance || 0,
    openingBalanceDate: data.openingBalance ? new Date() : null,
    status: "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  if (data.openingBalance) {
    if (retainedEarnings) {
      await createJournalEntry({
        tenant: scope,
        createdBy,
        date: new Date(),
        memo: `Opening balance — ${data.name}`,
        lines: [
          { accountId: String(chartAccount._id), debit: data.openingBalance, credit: 0 },
          { accountId: String(retainedEarnings._id), debit: 0, credit: data.openingBalance },
        ],
      });
    }
  }

  return { errorCode: "success", result: mapDbToDto(bankAccount, data.openingBalance || 0) };
};

// `chartAccountId` may be a populated ChartOfAccount doc or a raw ObjectId
// depending on whether the caller populated it — always resolve to the
// real id string before using it as a map/query key.
const rawChartAccountId = (doc: { chartAccountId?: unknown }): string => {
  const value = doc.chartAccountId as { _id?: unknown } | null;
  if (value && typeof value === "object" && "_id" in value) return String(value._id);
  return String(value);
};

const balancesByChartAccountIds = async (
  filter: Record<string, unknown>,
  chartAccountIds: string[]
): Promise<Map<string, number>> => {
  if (!chartAccountIds.length) return new Map();
  const match = { ...toAggregateFilter(filter), accountId: { $in: chartAccountIds.map((id) => new mongoose.Types.ObjectId(id)) } };
  const fast = await rollupSums(toAggregateFilter(filter), {
    accountIds: chartAccountIds.map((id) => new mongoose.Types.ObjectId(id)),
    closing: "include",
    groupBy: "account",
  });
  const grouped = fast
    ? fast.map((r) => ({ _id: r.accountId, totalDebit: r.debit, totalCredit: r.credit }))
    : await LedgerLineModel.aggregate([
        { $match: match },
        { $group: { _id: "$accountId", totalDebit: { $sum: "$debit" }, totalCredit: { $sum: "$credit" } } },
      ]);
  const map = new Map<string, number>();
  grouped.forEach((g) => map.set(String(g._id), (g.totalDebit || 0) - (g.totalCredit || 0)));
  return map;
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: BankAccountListOptions = {}
): Promise<{ totalCount: number; result: bankAccountDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["name", "bankName", "accountNumber"]),
    ...(options.status ? { status: options.status } : {}),
  };

  const data = await BankAccountModel.find(query)
    .populate("chartAccountId", "code")
    // The tenant's default Cash / Bank - Main accounts first.
    .sort({ isSystem: -1, _id: -1 })
    .skip(startIndex)
    .limit(limit)
    .lean();
  const count = await BankAccountModel.countDocuments(query);

  const balances = await balancesByChartAccountIds(
    filter,
    data.map((d) => rawChartAccountId(d))
  );

  return { totalCount: count, result: mapDbListToDtoList(data, balances) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<bankAccountDto | null> => {
  const data = await BankAccountModel.findOne({ _id: id, ...filter }).populate("chartAccountId", "code").lean();
  if (!data) return null;
  const balances = await balancesByChartAccountIds(filter, [rawChartAccountId(data)]);
  return mapDbToDto(data, balances.get(rawChartAccountId(data)) || 0);
};

const update = async (
  id: string,
  data: { name?: string; bankName?: string; accountNumber?: string; status?: string },
  filter: Record<string, unknown>
): Promise<BankAccountResult> => {
  checkLengths(data, { name: ["Account name", 100], bankName: ["Bank name", 100], accountNumber: ["Account number", 24], currency: ["Currency", 3] });
  if (data.status && data.status !== "Active") {
    const current = await BankAccountModel.findOne({ _id: id, ...filter }).select("isSystem").lean();
    if (current?.isSystem) {
      invalid("The default Cash on Hand / Bank - Main account can't be deactivated — payroll, supplier payments and loans use it.");
    }
  }
  const updatePayload: Record<string, unknown> = {};
  if (data.name) updatePayload.name = data.name;
  if (data.bankName !== undefined) updatePayload.bankName = data.bankName;
  if (data.accountNumber !== undefined) updatePayload.accountNumber = data.accountNumber;
  if (data.status) updatePayload.status = data.status;

  const updated = await BankAccountModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).populate("chartAccountId", "code").lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  const balances = await balancesByChartAccountIds(filter, [rawChartAccountId(updated)]);
  return { errorCode: "success", result: mapDbToDto(updated, balances.get(rawChartAccountId(updated)) || 0) };
};

// Bank & Cash entries are NOT free-form journals. Every type has a fixed
// other side, so the user never picks a ledger account: money can only move
// between the tenant's own bank/cash accounts, or through one of these named
// events. Revenue and expenses with documents go through Income entries and
// Business expenses; customer/supplier money through invoice payments.
export const BANK_ENTRY_TYPES = {
  bank_charge: { inflow: false, code: "5240", label: "Bank charge" },
  interest_received: { inflow: true, code: "4200", label: "Interest received" },
  capital_in: { inflow: true, code: "3100", label: "Owner capital introduced" },
  owner_drawings: { inflow: false, code: "3200", label: "Owner drawings" },
  loan_received: { inflow: true, code: "2300", label: "Bank loan received" },
  loan_repaid: { inflow: false, code: "2300", label: "Bank loan repaid" },
  loan_interest: { inflow: false, code: "5360", label: "Loan interest paid" },
} as const;

export type BankEntryType = keyof typeof BANK_ENTRY_TYPES | "transfer";
export const isBankEntryType = (t: unknown): t is BankEntryType => t === "transfer" || (typeof t === "string" && t in BANK_ENTRY_TYPES);

interface PostEntryInput {
  date: Date;
  type: BankEntryType;
  amount: number;
  /** Required for transfer: the bank/cash account the money moves to. */
  targetBankAccountId?: string;
  description?: string;
  reference?: string;
}

interface PostEntryResult {
  errorCode: "success" | "not_found";
}

const postEntry = async (
  id: string,
  input: PostEntryInput,
  scope: TenantScope,
  createdBy: string
): Promise<PostEntryResult> => {
  checkLengths(input, { description: ["Description", 500], reference: ["Reference", 100] });
  if (!isBankEntryType(input.type)) invalid("Unsupported entry type.");
  positiveMoney(input.amount, "Amount");
  notInFuture(input.date, "Date");
  const bankAccount = await BankAccountModel.findOne({ _id: id, adminId: scope.adminId, merchantId: scope.merchantId }).lean();
  if (!bankAccount) {
    return { errorCode: "not_found" };
  }
  if (bankAccount.status && bankAccount.status !== "Active") {
    invalid(`${bankAccount.name || "This account"} is inactive.`);
  }
  const bankChartAccountId = String(bankAccount.chartAccountId);

  let contraAccountId: string;
  let isInflow: boolean;
  let memo = input.description || undefined;
  if (input.type === "transfer") {
    // Transfer: money moves from this account to another bank/cash account.
    if (!input.targetBankAccountId || String(input.targetBankAccountId) === String(bankAccount._id)) {
      invalid("Choose a different bank/cash account to transfer to.");
    }
    if (!mongoose.Types.ObjectId.isValid(String(input.targetBankAccountId))) invalid("Choose a valid account to transfer to.");
    const target = await BankAccountModel.findOne({
      _id: input.targetBankAccountId,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      status: "Active",
    }).lean();
    if (!target) invalid("Transfer target account not found or inactive.");
    contraAccountId = String(target!.chartAccountId);
    isInflow = false;
    memo = input.description || `Transfer — ${bankAccount.name} → ${target!.name}`;
  } else {
    const rule = BANK_ENTRY_TYPES[input.type];
    const contra = await resolveAccountByCode(scope, rule.code, createdBy);
    if (!contra) invalid(`Chart of Accounts is missing ${rule.code} for this tenant.`);
    if (contra!.status && contra!.status !== "Active") invalid(`Account ${rule.code} ${contra!.name || ""} is inactive.`);
    contraAccountId = String(contra!._id);
    isInflow = rule.inflow;
    if (input.type === "loan_repaid") {
      // Can't repay more than is owed (2300 is a credit-balance account).
      const owed = -((await balancesByChartAccountIds({ adminId: scope.adminId, merchantId: scope.merchantId }, [contraAccountId])).get(contraAccountId) || 0);
      if (Number(input.amount) > owed + 0.005) {
        invalid(`Loan repayment (${Number(input.amount).toFixed(2)}) is more than the loan outstanding (${Math.max(owed, 0).toFixed(2)}).`);
      }
    }
    memo = input.description ? `${rule.label} — ${input.description}` : rule.label;
  }

  // Money going out may not take the account below zero (no overdraft).
  if (!isInflow) await assertBankFunds(bankAccount, Number(input.amount), scope);

  await createJournalEntry({
    tenant: scope,
    createdBy,
    date: input.date,
    memo,
    lines: [
      {
        accountId: isInflow ? bankChartAccountId : contraAccountId,
        debit: input.amount,
        credit: 0,
      },
      {
        accountId: isInflow ? contraAccountId : bankChartAccountId,
        debit: 0,
        credit: input.amount,
      },
    ],
  });

  return { errorCode: "success" };
};

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Sets (or corrects) an account's opening balance "as of" a date. The ledger
 * gets one entry for the DIFFERENCE against what was already recorded —
 * against 3000 Retained Earnings, like the opening balance given at
 * creation — so the history shows every change and the balance stays right.
 * Lowering it below what has already been spent is refused (no overdraft).
 */
const setOpeningBalance = async (
  id: string,
  input: { amount: number; date: string | Date },
  scope: TenantScope,
  createdBy: string
): Promise<BankAccountResult> => {
  nonNegativeMoney(input.amount, "Opening balance");
  if (input.amount === undefined || input.amount === null || isNaN(Number(input.amount))) invalid("Opening balance is required.");
  if (!input.date || isNaN(new Date(input.date).getTime())) invalid("Opening balance date is required.");
  notInFuture(input.date, "Opening balance date");
  notBeforeYear2000(input.date, "Opening balance date");
  const bank = await BankAccountModel.findOne({ _id: id, adminId: scope.adminId, merchantId: scope.merchantId });
  if (!bank) return { errorCode: "not_found", result: null };

  const before = round2(bank.openingBalance || 0);
  const amount = round2(Number(input.amount));
  const delta = round2(amount - before);
  const date = new Date(input.date);
  if (delta !== 0) {
    const retainedEarnings = await ChartOfAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, code: "3000" }).lean();
    if (!retainedEarnings) invalid("Chart of Accounts is missing 3000 Retained Earnings for this tenant.");
    const bankId = String(bank.chartAccountId);
    const reId = String(retainedEarnings!._id);
    await createJournalEntry({
      tenant: scope,
      createdBy,
      date,
      memo: before === 0 && !bank.openingBalanceDate
        ? `Opening balance — ${bank.name}`
        : `Opening balance adjusted — ${bank.name} (${before.toFixed(2)} → ${amount.toFixed(2)})`,
      lines: delta > 0
        ? [{ accountId: bankId, debit: delta, credit: 0 }, { accountId: reId, debit: 0, credit: delta }]
        : [{ accountId: reId, debit: -delta, credit: 0 }, { accountId: bankId, debit: 0, credit: -delta }],
    });
  }
  bank.openingBalance = amount;
  bank.openingBalanceDate = date;
  await bank.save();

  const fresh = await BankAccountModel.findById(bank._id).populate("chartAccountId", "code").lean();
  const balances = await balancesByChartAccountIds({ adminId: bank.adminId, merchantId: bank.merchantId }, [String(bank.chartAccountId)]);
  return { errorCode: "success", result: mapDbToDto(fresh as any, balances.get(String(bank.chartAccountId)) || 0) };
};

/**
 * Every tenant's default Cash on Hand (1000) and Bank - Main (1010) chart
 * accounts are what payroll, supplier payments, loans and refunds pay from.
 * They get a Bank & Cash record too, so they show up there with their
 * balance and can be given an opening balance, deposits and transfers.
 * Idempotent (upsert by chart account) — safe to call on every start-up.
 */
const DEFAULT_MONEY_ACCOUNTS: { code: string; type: "Bank" | "Cash" }[] = [
  { code: "1000", type: "Cash" },
  { code: "1010", type: "Bank" },
];
const ensureDefaultBankAccounts = async (scope: TenantScope, createdBy?: string | null): Promise<void> => {
  const charts = await ChartOfAccountModel.find({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    code: { $in: DEFAULT_MONEY_ACCOUNTS.map((d) => d.code) },
  }).lean();
  if (!charts.length) return;
  const currency = await getTenantCurrency(scope);
  for (const chart of charts) {
    const def = DEFAULT_MONEY_ACCOUNTS.find((d) => d.code === chart.code)!;
    await BankAccountModel.updateOne(
      { chartAccountId: chart._id },
      {
        $setOnInsert: {
          name: chart.name,
          type: def.type,
          currency,
          chartAccountId: chart._id,
          openingBalance: 0,
          status: "Active",
          isSystem: true,
          adminId: scope.adminId,
          merchantId: scope.merchantId,
          createdBy: createdBy || scope.merchantId || scope.adminId || null,
        },
      },
      { upsert: true }
    );
  }
};

const ensureDefaultBankAccountsForAllTenants = async (): Promise<void> => {
  const tenants = await ChartOfAccountModel.aggregate([
    { $match: { code: "1010" } },
    { $group: { _id: { adminId: "$adminId", merchantId: "$merchantId" } } },
  ]);
  for (const t of tenants) {
    await ensureDefaultBankAccounts({
      adminId: t._id.adminId ? String(t._id.adminId) : null,
      merchantId: t._id.merchantId ? String(t._id.merchantId) : null,
    });
  }
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const setOpeningBalanceTx = transactional(setOpeningBalance);
const updateTx = transactional(update);
const postEntryTx = transactional(postEntry);

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  postEntryTx as postEntry,
  setOpeningBalanceTx as setOpeningBalance,
  ensureDefaultBankAccounts,
  ensureDefaultBankAccountsForAllTenants,
};
