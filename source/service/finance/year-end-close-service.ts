import { JournalEntryModel } from "../../model/finance/journal-entry-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { AccountModel } from "../../model/account/account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { invalid, notFound } from "../../utility/helper/input-guard";
import { tenantToday } from "../../utility/helper/tenant-books";
import { toCalendarDate, formatDateOnly } from "../../utility/helper/date-only";
import { runInTransaction } from "../../utility/helper/transaction";
import * as ledgerService from "./ledger-service";
import { createJournalEntry, postReversal, withReason } from "./journal-service";

/**
 * Year-end close: the period's Revenue and Expense balances are cleared to
 * zero and the profit (or loss) moves to Retained Earnings (3000) in one
 * "closing" entry dated the last day of the year. The entry is flagged, so
 * the P&L, period Trial Balance and monthly trends keep showing the real
 * activity of the year, while the Balance Sheet (which includes closings)
 * carries the profit in Retained Earnings instead of "not yet closed".
 */

const r2 = (n: number) => Math.round((n || 0) * 100) / 100;
const DAY = 86400000;

const validatePeriod = async (scope: TenantScope, fromDate: string, toDate: string) => {
  if (!fromDate || !toDate) invalid("Choose the first and last day of the year to close.");
  const from = toCalendarDate(fromDate);
  const to = toCalendarDate(toDate);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) invalid("The dates are not valid.");
  if (from.getTime() > to.getTime()) invalid("The first day can't be after the last day.");
  if ((to.getTime() - from.getTime()) / DAY > 370) invalid("A year to close can be at most about 12 months long.");
  const today = await tenantToday(scope);
  if (to.getTime() >= toCalendarDate(today).getTime()) {
    invalid("The year must be over before it is closed — choose a last day before today.");
  }
  // Already closed (any live closing entry that reaches into this period)?
  const overlap = await JournalEntryModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isClosing: true,
    reversalOfId: null,
    reversedById: null,
    date: { $gte: from },
  })
    .select("date")
    .lean();
  if (overlap) {
    invalid(`Books are already closed up to ${formatDateOnly(overlap.date as Date)}. Reopen that closing first.`);
  }
  return { from, to };
};

interface ClosingLine {
  accountId: string;
  code: string | null;
  name: string | null;
  debit: number;
  credit: number;
}

const buildClosing = async (scope: TenantScope, fromDate: string, toDate: string) => {
  const { rows } = await ledgerService.getTrialBalance(scope as any, { fromDate, toDate });
  const lines: ClosingLine[] = [];
  let revenue = 0;
  let expenses = 0;
  let drawings = 0;
  for (const r of rows) {
    // Owner's Drawings (3200) is equity, not P&L: the year's net drawings are
    // cleared against Retained Earnings together with the profit, so the next
    // year starts at zero. Period movement only (closing entries are excluded).
    if (r.type === "Equity" && r.code === "3200") {
      const net = r2(r.totalDebit - r.totalCredit);
      if (Math.abs(net) < 0.005) continue;
      drawings += net;
      lines.push({ accountId: r.accountId, code: r.code, name: r.name, debit: net < 0 ? -net : 0, credit: net > 0 ? net : 0 });
      continue;
    }
    if (r.type === "Revenue") {
      const net = r2(r.totalCredit - r.totalDebit);
      if (Math.abs(net) < 0.005) continue;
      revenue += net;
      lines.push({ accountId: r.accountId, code: r.code, name: r.name, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 });
    } else if (r.type === "Expense") {
      const net = r2(r.totalDebit - r.totalCredit);
      if (Math.abs(net) < 0.005) continue;
      expenses += net;
      lines.push({ accountId: r.accountId, code: r.code, name: r.name, debit: net < 0 ? -net : 0, credit: net > 0 ? net : 0 });
    }
  }
  // What Retained Earnings moves by: profit, less what the owner took out.
  return { lines, revenue: r2(revenue), expenses: r2(expenses), profit: r2(revenue - expenses), drawings: r2(drawings), retainedChange: r2(revenue - expenses - drawings) };
};

const getPreview = async (scope: TenantScope, fromDate: string, toDate: string) => {
  await validatePeriod(scope, fromDate, toDate);
  const built = await buildClosing(scope, fromDate, toDate);
  return { fromDate, toDate, totalRevenue: built.revenue, totalExpenses: built.expenses, netProfit: built.profit, drawings: built.drawings, retainedChange: built.retainedChange, accounts: built.lines.length };
};

const create = async (
  data: { fromDate: string; toDate: string; lockBooks?: boolean },
  scope: TenantScope,
  actor: string
) =>
  runInTransaction(async () => {
    const { to } = await validatePeriod(scope, data.fromDate, data.toDate);
    const built = await buildClosing(scope, data.fromDate, data.toDate);
    if (!built.lines.length) invalid("There is nothing to close — no revenue, expense or owner drawings were booked in this period.");
    const retained = await ChartOfAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, code: "3000" }).lean();
    if (!retained) invalid("The Chart of Accounts has no Retained Earnings account (3000).");
    const lines = built.lines.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit }));
    lines.push({
      accountId: String(retained!._id),
      debit: built.retainedChange < 0 ? -built.retainedChange : 0,
      credit: built.retainedChange > 0 ? built.retainedChange : 0,
    });
    const journal = await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: to,
      memo: `Year-end close ${data.fromDate} → ${data.toDate}`,
      isClosing: true,
      lines,
    });
    if (data.lockBooks) {
      const ownerId = scope.merchantId || scope.adminId;
      // Platform books are owned by the Super Admin account.
      await AccountModel.updateOne(
        {
          ...(ownerId ? { _id: ownerId } : { role: "super_admin" }),
          $or: [{ booksLockedUntil: null }, { booksLockedUntil: { $lt: to } }],
        } as any,
        { $set: { booksLockedUntil: to } } as any
      );
    }
    return {
      id: String(journal._id),
      journalNo: journal.journalNo,
      date: formatDateOnly(journal.date as Date),
      netProfit: built.profit,
      drawings: built.drawings,
      accounts: built.lines.length,
    };
  });

const getAll = async (filter: Record<string, unknown>, page: number, limit: number) => {
  const query = { ...filter, isClosing: true, reversalOfId: null };
  const [rows, total] = await Promise.all([
    JournalEntryModel.find(query).sort({ date: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    JournalEntryModel.countDocuments(query),
  ]);
  return {
    totalCount: total,
    result: rows.map((j: any) => {
      const credit = (j.lines || []).reduce((s: number, l: any) => s + (Number(l.credit) || 0), 0);
      return {
        id: String(j._id),
        journalNo: j.journalNo,
        date: formatDateOnly(j.date),
        memo: j.memo || null,
        reversed: Boolean(j.reversedById),
        reversalReason: j.reversalReason || null,
        totalAmount: r2(credit),
      };
    }),
  };
};

/** Reopens a closed year: posts the reversing entry (dated today) with a reason. */
const reverse = async (id: string, filter: Record<string, unknown>, actor: string, reason: string) => {
  const journal = await JournalEntryModel.findOne({ _id: id, ...filter, isClosing: true }).lean();
  if (!journal) return notFound("Closing entry not found.");
  const tenant: TenantScope = {
    adminId: journal.adminId ? String(journal.adminId) : null,
    merchantId: journal.merchantId ? String(journal.merchantId) : null,
  };
  const today = toCalendarDate(await tenantToday(tenant));
  const reversal = await postReversal(journal._id, tenant, actor, today, `Year-end close reopened — ${journal.memo || ""}`, reason);
  return { id: String(reversal._id), journalNo: reversal.journalNo, memo: withReason("Year-end close reopened", reason) };
};

export { getPreview, create, getAll, reverse };
