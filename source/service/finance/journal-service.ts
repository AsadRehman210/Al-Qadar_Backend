import { getTenantCurrency } from "../account/account-service";
import { runInTransaction, inTransaction } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { guardCashOutflows } from "./bank-funds";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { JournalEntryModel } from "../../model/finance/journal-entry-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { journalEntryDto } from "../../utility/dtos/finance/journal-entry-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/journal-entry-mapper";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { DEFAULT_CHART_OF_ACCOUNTS } from "../../utility/helper/default-chart-of-accounts";

interface JournalLineInput {
  accountId: string;
  debit: number;
  credit: number;
}

interface CreateJournalEntryInput {
  tenant: TenantScope;
  createdBy: string;
  date: Date;
  memo?: string;
  lines: JournalLineInput[];
}

interface PostAutoJournalInput {
  tenant: TenantScope;
  createdBy: string;
  date: Date;
  debitAccountCode: string;
  creditAccountCode: string;
  amount: number;
  ref: string;
  source: string;
  memo?: string;
}

interface CodedLineInput {
  code: string;
  debit?: number;
  credit?: number;
}

interface PostMultiLineJournalInput {
  tenant: TenantScope;
  createdBy: string;
  date: Date;
  memo: string;
  lines: CodedLineInput[];
}

const toCents = (value: number): number => Math.round((Number(value) || 0) * 100);

const generateJournalNo = async (tenant: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: JournalEntryModel, field: "journalNo", prefix: "JRN-", pad: 6, scope: tenant });
};

// The one path anything in the system uses to write to Finance — validates
// the entry is balanced (this is the "hard-coded offsetting account" bug the
// frontend's own Journal Entries fake data has, avoided here for real) and
// fans the header out into individual LedgerLine rows.
const createJournalEntry = async (input: CreateJournalEntryInput) =>
  // Header + ledger lines are one unit: never a journal without its lines.
  runInTransaction(async () => {
  // Compared in integer cents — summing float amounts (e.g. 0.1 + 0.2) made a
  // genuinely balanced multi-line entry fail a strict !== check.
  const totalDebit = input.lines.reduce((sum, line) => sum + toCents(line.debit || 0), 0);
  const totalCredit = input.lines.reduce((sum, line) => sum + toCents(line.credit || 0), 0);

  if (input.lines.length < 2 || totalDebit !== totalCredit) {
    throw new Error("Journal entry is not balanced: total debit must equal total credit.");
  }

  // No overdraft: money may only leave a bank/cash account that has it.
  await guardCashOutflows(input.lines, input.tenant);

  const journalNo = await generateJournalNo(input.tenant);
  // Ledger lines are in the tenant's own currency, not a fixed SAR.
  const currency = await getTenantCurrency(input.tenant);

  const journal = await JournalEntryModel.create({
    journalNo,
    date: input.date,
    memo: input.memo || null,
    status: "Posted",
    lines: input.lines.map((line) => ({
      accountId: line.accountId,
      debit: line.debit,
      credit: line.credit,
    })),
    adminId: input.tenant.adminId,
    merchantId: input.tenant.merchantId,
    createdBy: input.createdBy,
  });

  await LedgerLineModel.insertMany(
    input.lines.map((line) => ({
      date: input.date,
      accountId: line.accountId,
      debit: line.debit,
      credit: line.credit,
      ref: journal.journalNo,
      source: input.memo || "Manual Journal Entry",
      currency,
      journalEntryId: journal._id,
      adminId: input.tenant.adminId,
      merchantId: input.tenant.merchantId,
    }))
  );

  return journal;
  });

// Convenience wrapper for the common case: one debit account, one credit
// account, looked up by code within the caller's own tenant. This is what
// Loan/Expense/Provident Fund services call — they never touch
// ChartOfAccount/JournalEntry/LedgerLine models directly.
// Finds the tenant's account for a code. A code that is part of the default
// chart but missing (tenants created before it was added to the defaults —
// e.g. 2150 Income Tax Payable, 2160 Payroll Deductions Payable, 4200
// Interest Income) is created on first use, so older tenants never fail.
const resolveAccountByCode = async (tenant: TenantScope, code: string, createdBy: string) => {
  const existing = await ChartOfAccountModel.findOne({ adminId: tenant.adminId, merchantId: tenant.merchantId, code }).lean();
  if (existing) return existing;
  const seed = DEFAULT_CHART_OF_ACCOUNTS.find((a) => a.code === code);
  if (!seed) return null;
  try {
    const created = await ChartOfAccountModel.create({
      code: seed.code,
      name: seed.name,
      type: seed.type,
      subType: seed.subType,
      parentId: null,
      status: "Active",
      adminId: tenant.adminId,
      merchantId: tenant.merchantId,
      createdBy,
    });
    return created.toObject();
  } catch (err) {
    // Inside a transaction a failed write aborts it: let the error through so
    // the transaction retries (the retry then finds the account).
    if (inTransaction()) throw err;
    // Lost a race with a concurrent create (unique tenant+code index).
    return ChartOfAccountModel.findOne({ adminId: tenant.adminId, merchantId: tenant.merchantId, code }).lean();
  }
};

/**
 * One journal entry with any number of lines, addressed by account code.
 * Zero lines are dropped and amounts rounded to cents; lines on the same
 * account and side are merged. Used where one business event touches more
 * than two accounts (payroll, loan repayment, final settlement) so it is
 * recorded as a single balanced entry rather than several partial ones.
 */
const postMultiLineJournal = async (input: PostMultiLineJournalInput): Promise<void> => {
  const merged = new Map<string, { code: string; debit: number; credit: number }>();
  for (const line of input.lines) {
    const debit = toCents(line.debit || 0);
    const credit = toCents(line.credit || 0);
    if (debit < 0 || credit < 0) {
      throw new Error(`Journal line for ${line.code} has a negative amount.`);
    }
    if (!debit && !credit) continue;
    const key = `${line.code}:${debit ? "D" : "C"}`;
    const row = merged.get(key) || { code: line.code, debit: 0, credit: 0 };
    row.debit += debit;
    row.credit += credit;
    merged.set(key, row);
  }
  const rows = [...merged.values()];
  if (!rows.length) return;

  const lines: JournalLineInput[] = [];
  for (const row of rows) {
    const account = await resolveAccountByCode(input.tenant, row.code, input.createdBy);
    if (!account) throw new Error(`Chart of Accounts is missing code ${row.code} for this tenant.`);
    lines.push({ accountId: String(account._id), debit: row.debit / 100, credit: row.credit / 100 });
  }

  await createJournalEntry({
    tenant: input.tenant,
    createdBy: input.createdBy,
    date: input.date,
    memo: input.memo,
    lines,
  });
};

const postAutoJournal = async (input: PostAutoJournalInput): Promise<void> => {
  // Sequential, not Promise.all: a transaction cannot run operations in parallel.
  const debitAccount = await resolveAccountByCode(input.tenant, input.debitAccountCode, input.createdBy);
  const creditAccount = await resolveAccountByCode(input.tenant, input.creditAccountCode, input.createdBy);

  if (!debitAccount || !creditAccount) {
    const missingCode = !debitAccount ? input.debitAccountCode : input.creditAccountCode;
    throw new Error(`Chart of Accounts is missing code ${missingCode} for this tenant.`);
  }

  await createJournalEntry({
    tenant: input.tenant,
    createdBy: input.createdBy,
    date: input.date,
    // The reference (loan no., PF account no., payment title) goes in the memo
    // so the ledger line can be traced back to its source document.
    memo: input.memo || [input.source, input.ref].filter(Boolean).join(" "),
    lines: [
      { accountId: String(debitAccount._id), debit: input.amount, credit: 0 },
      { accountId: String(creditAccount._id), debit: 0, credit: input.amount },
    ],
  });
};

export interface JournalEntryListOptions {
  search?: string;
  status?: string;
  fromDate?: string;
  toDate?: string;
}

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: JournalEntryListOptions = {}
): Promise<{ totalCount: number; result: journalEntryDto[] }> => {
  const startIndex = (page - 1) * limit;
  const dateFilter: Record<string, unknown> = {};
  if (options.fromDate || options.toDate) {
    if (options.fromDate) dateFilter.$gte = new Date(options.fromDate);
    if (options.toDate) dateFilter.$lte = new Date(options.toDate);
  }

  const query: Record<string, unknown> = {
    ...filter,
    ...buildSearchCondition(options.search, ["journalNo", "memo"]),
    ...(options.status ? { status: options.status } : {}),
    ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
  };

  const data = await JournalEntryModel.find(query)
    .populate("lines.accountId", "code name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await JournalEntryModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<journalEntryDto | null> => {
  const data = await JournalEntryModel.findOne({ _id: id, ...filter }).populate("lines.accountId", "code name").lean();
  return data ? mapDbToDto(data) : null;
};

export { createJournalEntry, postAutoJournal, postMultiLineJournal, getAll, get };
