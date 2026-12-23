import mongoose from "mongoose";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { ledgerLineDto } from "../../utility/dtos/finance/ledger-line-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/ledger-line-mapper";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { getOrSet, buildCacheKey } from "../../utility/helper/cache";
import { rollupSums } from "../../utility/helper/ledger-rollup";

const dayStart = (d?: string) => (d ? new Date(d) : undefined);
const dayEnd = (d?: string) => {
  if (!d) return undefined;
  const e = new Date(d);
  e.setUTCHours(23, 59, 59, 999);
  return e;
};

// Trial Balance is the single shared aggregation every other Finance report
// (P&L, Balance Sheet, VAT Summary) re-derives from — Dashboard/Reports can
// end up calling it several times in one load with the same tenant+range.
// Short TTL so it's a staleness/perf tradeoff, never a source-of-truth change.
const CACHE_TTL_SECONDS = 30;

export interface LedgerListOptions {
  accountId?: string;
  source?: string;
  fromDate?: string;
  toDate?: string;
  /** Free text over the line's ref + source (e.g. ledger-line pickers). */
  search?: string;
}

// `toDate` is a calendar day, not a timestamp — a plain `new Date(toDate)`
// lands on that day's midnight, so a $lte against it would silently exclude
// every posting made later that same day. Push it to the end of the day so
// "through Aug 2" actually includes all of Aug 2.
const buildDateFilter = (fromDate?: string, toDate?: string): Record<string, unknown> => {
  const dateFilter: Record<string, unknown> = {};
  if (fromDate) dateFilter.$gte = new Date(fromDate);
  if (toDate) {
    const endOfDay = new Date(toDate);
    endOfDay.setUTCHours(23, 59, 59, 999);
    dateFilter.$lte = endOfDay;
  }
  return Object.keys(dateFilter).length ? { date: dateFilter } : {};
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: LedgerListOptions = {}
): Promise<{ totalCount: number; result: ledgerLineDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    ...(typeof options.accountId === "string" && options.accountId ? { accountId: options.accountId } : {}),
    ...(typeof options.source === "string" && options.source ? { source: options.source } : {}),
    ...buildDateFilter(options.fromDate, options.toDate),
    ...buildSearchCondition(typeof options.search === "string" ? options.search : undefined, ["ref", "source"]),
  };

  // Entry date first (every new entry is stored as a plain calendar day), then
  // posting order inside the day — so a back-dated entry sits where its date
  // says instead of at the top because it was typed last.
  const unfiltered = Object.keys(query).every((k) => k === "adminId" || k === "merchantId");
  const [data, count] = await Promise.all([
    LedgerLineModel.find(query)
      .populate("accountId", "code name type")
      .skip(startIndex)
      .limit(limit)
      .sort({ date: -1, createdAt: -1, _id: -1 })
      .lean(),
    // Counting millions of lines is the slow part of page 1; the whole-book count
    // only moves when something is posted, so it is kept briefly (and dropped on
    // any change to the tenant).
    unfiltered
      ? getOrSet(buildCacheKey("ledger:count", filter), 60, () => LedgerLineModel.countDocuments(query))
      : LedgerLineModel.countDocuments(query),
  ]);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

// Debit-normal accounts (Asset/Expense) accumulate balance as debit-credit;
// credit-normal accounts (Liability/Equity/Revenue) accumulate the opposite —
// this matches how a statement/ledger card is conventionally read, rather
// than showing a liability's balance as a confusing negative number.
const isDebitNormal = (type?: string | null): boolean => type === "Asset" || type === "Expense";

const getByAccount = async (
  accountId: string,
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<{ account: { id: string; code: string | null; name: string | null; type: string | null } | null; openingBalance: number; lines: ledgerLineDto[]; closingBalance: number }> => {
  const account = await ChartOfAccountModel.findOne({ _id: accountId, ...filter }).lean();
  if (!account) {
    return { account: null, openingBalance: 0, lines: [], closingBalance: 0 };
  }
  const debitNormal = isDebitNormal(account.type);

  let openingBalance = 0;
  if (options.fromDate) {
    // Summed in the database — loading every earlier line into memory got
    // slower with every month of history.
    const accountOid = new mongoose.Types.ObjectId(String(account._id));
    const fast = await rollupSums(toAggregateFilter(filter), {
      before: new Date(options.fromDate),
      accountIds: [accountOid],
      closing: "include",
      groupBy: "none",
    });
    const [prior] = fast
      ? fast.map((r) => ({ debit: r.debit, credit: r.credit }))
      : await LedgerLineModel.aggregate([
          {
            $match: {
              ...toAggregateFilter(filter),
              accountId: accountOid,
              date: { $lt: new Date(options.fromDate) },
            },
          },
          { $group: { _id: null, debit: { $sum: "$debit" }, credit: { $sum: "$credit" } } },
        ]);
    const dr = prior?.debit || 0;
    const cr = prior?.credit || 0;
    openingBalance = debitNormal ? dr - cr : cr - dr;
  }

  const query: Record<string, unknown> = { ...filter, accountId, ...buildDateFilter(options.fromDate, options.toDate) };
  const rawLines = await LedgerLineModel.find(query)
    .populate("accountId", "code name type")
    .sort({ date: 1, _id: 1 })
    .lean();

  let running = openingBalance;
  const lines = rawLines.map((line) => {
    const delta = debitNormal ? (line.debit || 0) - (line.credit || 0) : (line.credit || 0) - (line.debit || 0);
    running += delta;
    return mapDbToDto(line, running);
  });

  return {
    account: { id: String(account._id), code: account.code || null, name: account.name || null, type: account.type || null },
    openingBalance,
    lines,
    closingBalance: running,
  };
};

export interface TrialBalanceRow {
  accountId: string;
  code: string | null;
  name: string | null;
  type: string | null;
  totalDebit: number;
  totalCredit: number;
}

// closing: year-end closing entries are left out by default (reports show the
// real activity); "include" adds them (what the Balance Sheet needs), "only"
// returns just them.
export type ClosingMode = "exclude" | "include" | "only";

const getTrialBalance = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string; closing?: ClosingMode } = {}
): Promise<{ rows: TrialBalanceRow[]; totalDebit: number; totalCredit: number }> =>
  getOrSet(buildCacheKey("ledger:getTrialBalance", filter, options), CACHE_TTL_SECONDS, () =>
    getTrialBalanceImpl(filter, options)
  );

const getTrialBalanceImpl = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string; closing?: ClosingMode } = {}
): Promise<{ rows: TrialBalanceRow[]; totalDebit: number; totalCredit: number }> => {
  const closing: ClosingMode = options.closing || "exclude";
  const match = {
    ...toAggregateFilter(filter),
    ...buildDateFilter(options.fromDate, options.toDate),
    ...(closing === "exclude" ? { isClosing: { $ne: true } } : closing === "only" ? { isClosing: true } : {}),
  };

  const fast = await rollupSums(toAggregateFilter(filter), {
    from: dayStart(options.fromDate),
    to: dayEnd(options.toDate),
    closing,
    groupBy: "account",
  });
  const grouped = fast
    ? fast.map((r) => ({ _id: r.accountId, totalDebit: r.debit, totalCredit: r.credit }))
    : await LedgerLineModel.aggregate([
        { $match: match },
        { $group: { _id: "$accountId", totalDebit: { $sum: "$debit" }, totalCredit: { $sum: "$credit" } } },
      ]);

  if (!grouped.length) {
    return { rows: [], totalDebit: 0, totalCredit: 0 };
  }

  const accounts = await ChartOfAccountModel.find({ _id: { $in: grouped.map((g) => g._id) } }).lean();
  const accountById = new Map(accounts.map((a) => [String(a._id), a]));

  const rows: TrialBalanceRow[] = grouped
    .map((g) => {
      const account = accountById.get(String(g._id));
      return {
        accountId: String(g._id),
        code: account?.code || null,
        name: account?.name || null,
        type: account?.type || null,
        totalDebit: g.totalDebit || 0,
        totalCredit: g.totalCredit || 0,
      };
    })
    .sort((a, b) => (a.code || "").localeCompare(b.code || ""));

  return {
    rows,
    totalDebit: rows.reduce((sum, r) => sum + r.totalDebit, 0),
    totalCredit: rows.reduce((sum, r) => sum + r.totalCredit, 0),
  };
};

// Revenue and expense totals for every month in one pass over the ledger
// (the monthly trend used to run a full trial balance 12 times).
const getMonthlyTotals = async (
  filter: Record<string, unknown>,
  fromDate: string,
  toDate: string
): Promise<Map<string, { revenue: number; expenses: number }>> => {
  const match = { ...toAggregateFilter(filter), ...buildDateFilter(fromDate, toDate), isClosing: { $ne: true } };
  const fast = await rollupSums(toAggregateFilter(filter), {
    from: dayStart(fromDate),
    to: dayEnd(toDate),
    closing: "exclude",
    groupBy: "accountMonth",
  });
  const grouped = fast
    ? fast.map((r) => ({ _id: { month: r.month, accountId: r.accountId }, debit: r.debit, credit: r.credit }))
    : await LedgerLineModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: { month: { $dateToString: { format: "%Y-%m", date: "$date" } }, accountId: "$accountId" },
        debit: { $sum: "$debit" },
        credit: { $sum: "$credit" },
      },
    },
  ]);
  const accounts = await ChartOfAccountModel.find({
    _id: { $in: Array.from(new Set(grouped.map((g) => String(g._id.accountId)))) },
    type: { $in: ["Revenue", "Expense"] },
  })
    .select("type")
    .lean();
  const typeById = new Map(accounts.map((a) => [String(a._id), a.type]));
  const out = new Map<string, { revenue: number; expenses: number }>();
  for (const g of grouped) {
    const type = typeById.get(String(g._id.accountId));
    if (!type) continue;
    const row = out.get(g._id.month) || { revenue: 0, expenses: 0 };
    if (type === "Revenue") row.revenue += (g.credit || 0) - (g.debit || 0);
    else row.expenses += (g.debit || 0) - (g.credit || 0);
    out.set(g._id.month, row);
  }
  return out;
};

export { getAll, getByAccount, getTrialBalance, getMonthlyTotals, isDebitNormal };
