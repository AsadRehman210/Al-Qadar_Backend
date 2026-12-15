import { nextCode } from "../../utility/helper/sequence";
import { assertBankFunds } from "./bank-funds";
import { transactional } from "../../utility/helper/transaction";
import { positive, nonNegative, notInFuture, assertInTenant, invalid } from "../../utility/helper/input-guard";
import { getTenantCurrency } from "../account/account-service";
import mongoose from "mongoose";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { TenantScope, toAggregateFilter } from "../../utility/helper/tenant-scope";
import { bankAccountDto } from "../../utility/dtos/finance/bank-account-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/bank-account-mapper";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { createJournalEntry } from "./journal-service";
import { assertPostableAccounts } from "../../utility/helper/control-accounts";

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
  nonNegative(data.openingBalance, "Opening balance");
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
    currency: data.currency || (await getTenantCurrency(scope)),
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
  const grouped = await LedgerLineModel.aggregate([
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
    { new: true }
  ).populate("chartAccountId", "code").lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  const balances = await balancesByChartAccountIds(filter, [rawChartAccountId(updated)]);
  return { errorCode: "success", result: mapDbToDto(updated, balances.get(rawChartAccountId(updated)) || 0) };
};

interface PostEntryInput {
  date: Date;
  type: "deposit" | "withdrawal" | "bank_charge" | "transfer";
  amount: number;
  /** Required for deposit / withdrawal / bank charge. */
  contraAccountId?: string;
  /** Required for transfer: the bank/cash account the money moves to. */
  targetBankAccountId?: string;
  description?: string;
  reference?: string;
}

interface PostEntryResult {
  errorCode: "success" | "not_found";
}

// A deposit debits the bank/cash account (asset increases) and credits
// whatever the money came from; a withdrawal or bank charge is the mirror —
// both are just a 2-line manual entry through the same createJournalEntry
// engine every other Finance/HR posting shares.
const postEntry = async (
  id: string,
  input: PostEntryInput,
  scope: TenantScope,
  createdBy: string
): Promise<PostEntryResult> => {
  positive(input.amount, "Amount");
  notInFuture(input.date, "Date");
  const bankAccount = await BankAccountModel.findOne({ _id: id, adminId: scope.adminId, merchantId: scope.merchantId }).lean();
  if (!bankAccount) {
    return { errorCode: "not_found" };
  }
  if (bankAccount.status && bankAccount.status !== "Active") {
    invalid(`${bankAccount.name || "This account"} is inactive.`);
  }
  const bankChartAccountId = String(bankAccount.chartAccountId);

  // Transfer: money moves from this account to another bank/cash account.
  let contraAccountId = input.contraAccountId;
  let memo = input.description || undefined;
  if (input.type === "transfer") {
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
    memo = input.description || `Transfer — ${bankAccount.name} → ${target!.name}`;
  } else {
    await assertInTenant(ChartOfAccountModel, contraAccountId, scope, "Contra account");
    if (String(contraAccountId) === bankChartAccountId) invalid("The contra account can't be this same account.");
    // No deposits/withdrawals straight into a sub-ledger account (AR, AP,
    // stock, loans, assets, PF) — those move only through their module.
    await assertPostableAccounts([contraAccountId], scope);
  }

  const isInflow = input.type === "deposit";
  // Money going out may not take the account below zero (no overdraft).
  if (!isInflow) await assertBankFunds(bankAccount, Number(input.amount), scope);

  await createJournalEntry({
    tenant: scope,
    createdBy,
    date: input.date,
    memo,
    lines: [
      {
        accountId: isInflow ? bankChartAccountId : (contraAccountId as string),
        debit: input.amount,
        credit: 0,
      },
      {
        accountId: isInflow ? (contraAccountId as string) : bankChartAccountId,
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
  nonNegative(input.amount, "Opening balance");
  if (input.amount === undefined || input.amount === null || isNaN(Number(input.amount))) invalid("Opening balance is required.");
  if (!input.date || isNaN(new Date(input.date).getTime())) invalid("Opening balance date is required.");
  notInFuture(input.date, "Opening balance date");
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
