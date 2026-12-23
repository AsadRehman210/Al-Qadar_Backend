import { toCalendarDate } from "../../utility/helper/date-only";
import { ReconciliationSessionModel } from "../../model/finance/reconciliation-session-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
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
import { invalid } from "../../utility/helper/input-guard";
import { getTenantBooks, toBookingDate } from "../../utility/helper/tenant-books";
import { VatSettlementModel } from "../../model/finance/vat-settlement-model";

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
  isManual?: boolean;
  isClosing?: boolean;
  reversalOfId?: string | null;
  /** Why this entry reverses / voids / cancels something (shown with the entry). */
  reversalReason?: string | null;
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
  reversalReason?: string | null;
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
const guardReconciledPeriods = async (
  lines: { accountId: string }[],
  tenant: { adminId?: unknown; merchantId?: unknown },
  date: Date
): Promise<void> => {
  const accountIds = [...new Set(lines.map((l) => String(l.accountId)).filter(Boolean))];
  if (!accountIds.length) return;
  const banks = await BankAccountModel.find({
    adminId: tenant.adminId,
    merchantId: tenant.merchantId,
    chartAccountId: { $in: accountIds },
  } as any)
    .select("_id name")
    .lean();
  if (!banks.length) return;
  const day = toCalendarDate(date);
  const locked = await ReconciliationSessionModel.findOne({
    adminId: tenant.adminId,
    merchantId: tenant.merchantId,
    bankAccountId: { $in: banks.map((b) => b._id) },
    status: "Reconciled",
    periodEnd: { $gte: day },
  } as any)
    .select("bankAccountId periodEnd")
    .lean();
  if (locked) {
    const bank = banks.find((b) => String(b._id) === String(locked.bankAccountId));
    invalid(
      `${bank?.name || "This bank account"} is reconciled up to ${toCalendarDate(locked.periodEnd as Date).toISOString().slice(0, 10)} — post this entry on a later date.`
    );
  }
};

const dayText = (d: Date) => new Date(d).toISOString().slice(0, 10);

// Settings → Financial "books closed up to": a closed period's reports can't
// change after the fact. Corrections go on a later date (a reversal is
// always dated today).
const guardClosedBooks = (date: Date, lockedUntil: Date | null): void => {
  if (!lockedUntil) return;
  if (new Date(date).getTime() <= new Date(lockedUntil).getTime()) {
    invalid(
      `The books are closed up to ${dayText(lockedUntil)}. Post this on a later date, ` +
        "or change the closing date under Settings → Financial."
    );
  }
};

// Once a VAT return is settled, the VAT accounts of that period are final:
// a VAT line dated inside a settled period would change a return already
// filed and paid. Settlement journals themselves are exempt.
const guardSettledVat = async (
  lines: { accountId: string }[],
  tenant: TenantScope,
  date: Date,
  memo?: string
): Promise<void> => {
  if ((memo || "").startsWith("VAT settlement")) return;
  const ids = [...new Set(lines.map((l) => String(l.accountId)).filter(Boolean))];
  const vatAccount = await ChartOfAccountModel.exists({
    _id: { $in: ids },
    adminId: tenant.adminId,
    merchantId: tenant.merchantId,
    code: { $in: ["2050", "1150"] },
  });
  if (!vatAccount) return;
  const settled = await VatSettlementModel.findOne({
    adminId: tenant.adminId,
    merchantId: tenant.merchantId,
    status: "Posted",
    periodTo: { $gte: date },
  })
    .select("periodTo")
    .lean();
  if (settled) {
    invalid(
      `VAT is already settled up to ${dayText(settled.periodTo as Date)}. This entry carries VAT, so it must be dated after that ` +
        "(or reverse the VAT settlement first)."
    );
  }
};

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

  // Booked on the company's own calendar day, and never inside closed books.
  const books = await getTenantBooks(input.tenant);
  input = { ...input, date: toBookingDate(input.date, books.timezone) };
  guardClosedBooks(input.date, books.lockedUntil);
  await guardSettledVat(input.lines, input.tenant, input.date, input.memo);

  // No overdraft: money may only leave a bank/cash account that has it.
  await guardCashOutflows(input.lines, input.tenant);
  // Period lock: nothing may be posted to a bank account on a date inside a
  // period already reconciled for it (that would silently break the
  // reconciled balance).
  await guardReconciledPeriods(input.lines, input.tenant, input.date);

  const journalNo = await generateJournalNo(input.tenant);
  // Ledger lines are in the tenant's own currency, not a fixed SAR.
  const currency = await getTenantCurrency(input.tenant);

  const journal = await JournalEntryModel.create({
    journalNo,
    date: input.date,
    memo: input.memo || null,
    status: "Posted",
    isManual: Boolean(input.isManual),
    isClosing: Boolean(input.isClosing),
    reversalOfId: input.reversalOfId || null,
    reversalReason: input.reversalReason || null,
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
      isClosing: Boolean(input.isClosing),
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
    reversalReason: input.reversalReason || null,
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

/**
 * Posts the mirror image of a journal (every debit becomes a credit) dated
 * `date`, and links the two. Used to void a Business Expense / Income Entry
 * and to reverse a manual journal — the original stays on record.
 */
/** "memo — Reason: …" when a reason was given. */
const withReason = (memo: string, reason?: string | null): string => (reason ? `${memo} — Reason: ${reason}` : memo);

/**
 * Required reason for a reversal / void / cancel: trimmed, 3–500 chars.
 * Throws a VALIDATION error otherwise.
 */
const requireReason = (reason: unknown): string => {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < 3) invalid("Please give a reason (at least 3 characters) — it is saved with the reversing journal entry.");
  if (text.length > 500) invalid("The reason can be at most 500 characters.");
  return text;
};

const postReversal = async (
  journalId: unknown,
  tenant: TenantScope,
  createdBy: string,
  date: Date,
  memo: string,
  reason?: string | null
) =>
  runInTransaction(async () => {
    const original = await JournalEntryModel.findOne({
      _id: journalId,
      adminId: tenant.adminId,
      merchantId: tenant.merchantId,
    } as any);
    if (!original) invalid("The journal entry behind this record was not found.");
    if (original!.reversedById) invalid("This journal entry has already been reversed.");
    if (original!.reversalOfId) invalid("A reversal entry can't itself be reversed.");
    const reversal = await createJournalEntry({
      tenant,
      createdBy,
      date,
      memo: withReason(memo, reason),
      reversalOfId: String(original!._id),
      reversalReason: reason || null,
      // Undoing a closing entry is itself a closing-type entry, so the reports
      // treat the pair the same way.
      isClosing: Boolean(original!.isClosing),
      lines: (original!.lines || []).map((l) => ({
        accountId: String(l.accountId),
        debit: Number(l.credit) || 0,
        credit: Number(l.debit) || 0,
      })),
    });
    original!.reversedById = reversal._id as any;
    if (reason) original!.reversalReason = reason;
    await original!.save();
    return reversal;
  });

/** Reverses an older manual journal entry (Journal Entries screen only); a reason is required. */
const reverseManual = async (id: string, filter: Record<string, unknown>, actor: string, reason: string) => {
  const journal = await JournalEntryModel.findOne({ _id: id, ...filter }).lean();
  if (!journal) return null;
  if (!journal.isManual) {
    invalid("Only a manual journal entry can be reversed here. Correct a system entry from the document that created it.");
  }
  const tenant: TenantScope = {
    adminId: journal.adminId ? String(journal.adminId) : null,
    merchantId: journal.merchantId ? String(journal.merchantId) : null,
  };
  return postReversal(
    journal._id,
    tenant,
    actor,
    new Date(),
    `Reversal of ${journal.journalNo}${journal.memo ? ` — ${journal.memo}` : ""}`,
    reason
  );
};

export { createJournalEntry, resolveAccountByCode, postAutoJournal, postMultiLineJournal, postReversal, reverseManual, getAll, get, withReason, requireReason };
