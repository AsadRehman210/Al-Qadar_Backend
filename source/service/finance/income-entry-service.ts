import { assertNotBeforeBooksStart } from "../../utility/helper/tenant-books";
import { getTenantCurrency } from "../account/account-service";
import { transactional } from "../../utility/helper/transaction";
import { notInFuture, assertAccountType, cleanText, positiveMoney } from "../../utility/helper/input-guard";
import { IncomeEntryModel } from "../../model/finance/income-entry-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { incomeEntryDto } from "../../utility/dtos/finance/income-entry-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/income-entry-mapper";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { createJournalEntry, postReversal } from "./journal-service";
import { assertPostableAccounts } from "../../utility/helper/control-accounts";
import { invalid } from "../../utility/helper/input-guard";

export interface IncomeEntryListOptions {
  search?: string;
  fromDate?: string;
  toDate?: string;
}

interface CreateIncomeEntryInput {
  date: string;
  source: string;
  description?: string;
  amount: number;
  currency?: string;
  bankAccountId: string;
  revenueAccountId: string;
}

interface IncomeEntryResult {
  errorCode: "success" | "not_found";
  result: incomeEntryDto | null;
}

// Misc revenue that doesn't need a formal Customer Invoice — Debit Bank,
// Credit Revenue, posted immediately through the same journal-service engine
// every other Finance/HR posting shares.
const create = async (
  data: CreateIncomeEntryInput,
  scope: TenantScope,
  createdBy: string
): Promise<IncomeEntryResult> => {
  positiveMoney(data.amount, "Amount");
  data.source = cleanText(data.source, "Source", { max: 150, required: true });
  data.description = cleanText(data.description, "Description", { max: 500 });
  notInFuture(data.date, "Date");
  await assertNotBeforeBooksStart(data.date, scope, "Date");
  await assertAccountType(data.revenueAccountId, scope, ["Revenue"], "Revenue account");
  await assertPostableAccounts([data.revenueAccountId], scope);
  const bankAccount = await BankAccountModel.findOne({
    _id: data.bankAccountId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
  }).lean();
  if (!bankAccount) {
    return { errorCode: "not_found", result: null };
  }
  if (bankAccount.status && bankAccount.status !== "Active") {
    invalid(`${bankAccount.name || "This bank/cash account"} is inactive. Choose an active account.`);
  }

  const journal = await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: data.description || data.source,
    lines: [
      { accountId: String(bankAccount.chartAccountId), debit: data.amount, credit: 0 },
      { accountId: data.revenueAccountId, debit: 0, credit: data.amount },
    ],
  });

  const entry = await IncomeEntryModel.create({
    date: new Date(data.date),
    source: data.source,
    description: data.description || null,
    amount: data.amount,
    currency: data.currency || (await getTenantCurrency(scope)),
    bankAccountId: bankAccount._id,
    revenueAccountId: data.revenueAccountId,
    journalEntryId: journal._id,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  await entry.populate("bankAccountId", "name");
  await entry.populate("revenueAccountId", "code name");

  return { errorCode: "success", result: mapDbToDto(entry) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: IncomeEntryListOptions = {}
): Promise<{ totalCount: number; result: incomeEntryDto[] }> => {
  const startIndex = (page - 1) * limit;
  const dateFilter: Record<string, unknown> = {};
  if (options.fromDate) dateFilter.$gte = new Date(options.fromDate);
  if (options.toDate) dateFilter.$lte = new Date(options.toDate);

  const query: Record<string, unknown> = {
    ...filter,
    ...buildSearchCondition(options.search, ["source", "description"]),
    ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
  };

  const data = await IncomeEntryModel.find(query)
    .populate("bankAccountId", "name")
    .populate("revenueAccountId", "code name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await IncomeEntryModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<incomeEntryDto | null> => {
  const data = await IncomeEntryModel.findOne({ _id: id, ...filter })
    .populate("bankAccountId", "name")
    .populate("revenueAccountId", "code name")
    .lean();
  return data ? mapDbToDto(data) : null;
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
/**
 * Voids a posted entry: posts the exact opposite journal (dated today) and
 * marks the record Voided. The original and its journal stay on record.
 */
const voidEntry = async (id: string, filter: Record<string, unknown>, actor: string, reason: string): Promise<IncomeEntryResult> => {
  const entry = await IncomeEntryModel.findOne({ _id: id, ...filter });
  if (!entry) return { errorCode: "not_found", result: null };
  if (entry.status === "Voided") invalid("This entry is already voided.");
  if (!entry.journalEntryId) invalid("This entry has no journal to reverse.");
  const scope: TenantScope = {
    adminId: entry.adminId ? String(entry.adminId) : null,
    merchantId: entry.merchantId ? String(entry.merchantId) : null,
  };
  const reversal = await postReversal(
    entry.journalEntryId,
    scope,
    actor,
    new Date(),
    `Void — ${entry.description || (entry as any).source || "Income entry"}`,
    reason
  );
  entry.status = "Voided";
  entry.voidedAt = new Date();
  entry.voidedBy = actor as any;
  entry.voidReason = reason;
  entry.voidJournalEntryId = reversal._id as any;
  await entry.save();
  await entry.populate("bankAccountId", "name");
  await entry.populate("revenueAccountId", "code name");
  return { errorCode: "success", result: mapDbToDto(entry) };
};

const createTx = transactional(create);
const voidEntryTx = transactional(voidEntry);

export {
  createTx as create,
  voidEntryTx as voidEntry,
  getAll,
  get,
};
