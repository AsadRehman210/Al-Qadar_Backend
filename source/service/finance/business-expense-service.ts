import { assertNotBeforeBooksStart } from "../../utility/helper/tenant-books";
import { isExplicitlyNotVatRegistered } from "./vat-config-service";
import { ensureVatReceivable } from "../../utility/helper/finance-accounts";
import { getTenantCurrency } from "../account/account-service";
import { assertBankFunds } from "./bank-funds";
import { transactional } from "../../utility/helper/transaction";
import { cleanText, notInFuture, assertAccountType, positiveMoney, nonNegativeMoney } from "../../utility/helper/input-guard";
import { BusinessExpenseModel } from "../../model/finance/business-expense-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { businessExpenseDto } from "../../utility/dtos/finance/business-expense-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/business-expense-mapper";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { createJournalEntry, postReversal } from "./journal-service";
import { assertPostableAccounts } from "../../utility/helper/control-accounts";
import { invalid } from "../../utility/helper/input-guard";

export interface BusinessExpenseListOptions {
  search?: string;
  fromDate?: string;
  toDate?: string;
}

interface CreateBusinessExpenseInput {
  date: string;
  category: string;
  description?: string;
  amount: number;
  /** Optional input VAT included in amount. */
  taxAmount?: number;
  currency?: string;
  bankAccountId: string;
  expenseAccountId: string;
}

interface BusinessExpenseResult {
  errorCode: "success" | "not_found";
  result: businessExpenseDto | null;
}

// A business expense paid straight from Bank/Cash that doesn't need a formal
// Vendor Bill — Debit Expense, Credit Bank, posted immediately through the
// same journal-service engine every other Finance/HR posting shares.
const create = async (
  data: CreateBusinessExpenseInput,
  scope: TenantScope,
  createdBy: string
): Promise<BusinessExpenseResult> => {
  positiveMoney(data.amount, "Amount");
  data.category = cleanText(data.category, "Category", { max: 150, required: true });
  data.description = cleanText(data.description, "Description", { max: 500 });
  notInFuture(data.date, "Date");
  await assertNotBeforeBooksStart(data.date, scope, "Date");
  await assertAccountType(data.expenseAccountId, scope, ["Expense"], "Expense account");
  await assertPostableAccounts([data.expenseAccountId], scope);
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
  // No overdraft: neither a cash nor a bank account may go below zero.
  await assertBankFunds(bankAccount, Number(data.amount), scope);

  // Input VAT on the bill (optional, included in the amount): reclaimable,
  // so it goes to VAT Receivable instead of the expense — only for a
  // VAT-registered business.
  if (data.taxAmount) nonNegativeMoney(data.taxAmount, "VAT");
  const taxAmount = Math.round((Number(data.taxAmount) || 0) * 100) / 100;
  if (taxAmount < 0 || taxAmount >= Number(data.amount)) invalid("VAT must be 0 or more and less than the amount.");
  const vatLines = [];
  if (taxAmount > 0) {
    if (await isExplicitlyNotVatRegistered(scope)) {
      invalid("This business is set up as not VAT-registered, so it can't reclaim VAT on expenses.");
    }
    const vatReceivable = await ensureVatReceivable(scope, createdBy);
    vatLines.push({ accountId: String(vatReceivable._id), debit: taxAmount, credit: 0 });
  }
  const expenseNet = Math.round((Number(data.amount) - taxAmount) * 100) / 100;

  const journal = await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: data.description || data.category,
    lines: [
      { accountId: data.expenseAccountId, debit: expenseNet, credit: 0 },
      ...vatLines,
      { accountId: String(bankAccount.chartAccountId), debit: 0, credit: data.amount },
    ],
  });

  const entry = await BusinessExpenseModel.create({
    date: new Date(data.date),
    category: data.category,
    description: data.description || null,
    amount: data.amount,
    taxAmount,
    currency: data.currency || (await getTenantCurrency(scope)),
    bankAccountId: bankAccount._id,
    expenseAccountId: data.expenseAccountId,
    journalEntryId: journal._id,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  await entry.populate("bankAccountId", "name");
  await entry.populate("expenseAccountId", "code name");

  return { errorCode: "success", result: mapDbToDto(entry) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: BusinessExpenseListOptions = {}
): Promise<{ totalCount: number; result: businessExpenseDto[] }> => {
  const startIndex = (page - 1) * limit;
  const dateFilter: Record<string, unknown> = {};
  if (options.fromDate) dateFilter.$gte = new Date(options.fromDate);
  if (options.toDate) dateFilter.$lte = new Date(options.toDate);

  const query: Record<string, unknown> = {
    ...filter,
    ...buildSearchCondition(options.search, ["category", "description"]),
    ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
  };

  const data = await BusinessExpenseModel.find(query)
    .populate("bankAccountId", "name")
    .populate("expenseAccountId", "code name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await BusinessExpenseModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<businessExpenseDto | null> => {
  const data = await BusinessExpenseModel.findOne({ _id: id, ...filter })
    .populate("bankAccountId", "name")
    .populate("expenseAccountId", "code name")
    .lean();
  return data ? mapDbToDto(data) : null;
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
/**
 * Voids a posted entry: posts the exact opposite journal (dated today) and
 * marks the record Voided. The original and its journal stay on record.
 */
const voidEntry = async (id: string, filter: Record<string, unknown>, actor: string, reason: string): Promise<BusinessExpenseResult> => {
  const entry = await BusinessExpenseModel.findOne({ _id: id, ...filter });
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
    `Void — ${entry.description || (entry as any).category || "Business expense"}`,
    reason
  );
  entry.status = "Voided";
  entry.voidedAt = new Date();
  entry.voidedBy = actor as any;
  entry.voidReason = reason;
  entry.voidJournalEntryId = reversal._id as any;
  await entry.save();
  await entry.populate("bankAccountId", "name");
  await entry.populate("expenseAccountId", "code name");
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
