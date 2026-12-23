import { JournalEntryModel } from "../../model/finance/journal-entry-model";
import { cashFlowGroups, refreshCashflow } from "../../utility/helper/cashflow-rollup";
import { rollupSums } from "../../utility/helper/ledger-rollup";
import mongoose from "mongoose";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import * as ledgerService from "./ledger-service";
import { getOrSet, buildCacheKey } from "../../utility/helper/cache";

// Same staleness/perf tradeoff as everywhere else in this pass — short TTL,
// never a source-of-truth change.
const CACHE_TTL_SECONDS = 30;

export interface ReportAccountRow {
  accountId: string;
  code: string | null;
  name: string | null;
  amount: number;
}

// Every report here is derived entirely from ledger_line — there is no
// separate writable "report" model. Re-running Trial Balance's grouped
// debit/credit sums (see ledger-service.getTrialBalance) keeps P&L/Balance
// Sheet automatically in sync with every posting, HR-driven or otherwise.
const isBalanceSheetType = (type: string | null) => type === "Asset" || type === "Liability" || type === "Equity";

export interface TrialBalanceReportRow {
  accountId: string;
  code: string | null;
  name: string | null;
  type: string | null;
  totalDebit: number;
  totalCredit: number;
  // Net balance, shown in its normal column (the other one is 0).
  debit: number;
  credit: number;
}

const r2 = (n: number) => Math.round((n || 0) * 100) / 100;

const withNet = (r: { totalDebit: number; totalCredit: number }) => {
  const net = r2((r.totalDebit || 0) - (r.totalCredit || 0));
  return { debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 };
};

/**
 * Trial Balance for a period: Revenue/Expense accounts show only the
 * period's movement, but Asset/Liability/Equity accounts are balances, so
 * they run from the beginning up to toDate. The profit of everything before
 * the period then sits in those balances with no Revenue/Expense line to
 * offset it, so it is shown as "Retained earnings — before this period"
 * (there's no year-end closing entry) — without it the two sides of the
 * report didn't agree. Each row also carries its net balance (debit or
 * credit column), the usual way a Trial Balance is read.
 */
const getTrialBalance = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<{ rows: TrialBalanceReportRow[]; totalDebit: number; totalCredit: number; balanced: boolean }> => {
  let base: Omit<TrialBalanceReportRow, "debit" | "credit">[];
  if (!options.fromDate) {
    base = (await ledgerService.getTrialBalance(filter, options)).rows;
  } else {
    const period = await ledgerService.getTrialBalance(filter, options);
    const cumulative = await ledgerService.getTrialBalance(filter, { toDate: options.toDate });
    const dayBefore = new Date(new Date(options.fromDate).getTime() - 86400000).toISOString().slice(0, 10);
    // Years closed before this period already sit in Retained Earnings; closing
    // entries inside the period are left out (the P&L accounts show their real
    // activity, so the entry must not appear on one side only).
    const closedBefore = await ledgerService.getTrialBalance(filter, { toDate: dayBefore, closing: "only" });
    const merged = new Map<string, any>();
    for (const r of [...cumulative.rows, ...closedBefore.rows].filter((r) => isBalanceSheetType(r.type))) {
      const key = String(r.accountId);
      const cur = merged.get(key);
      merged.set(key, cur ? { ...cur, totalDebit: cur.totalDebit + r.totalDebit, totalCredit: cur.totalCredit + r.totalCredit } : { ...r });
    }
    base = [...merged.values(), ...period.rows.filter((r) => !isBalanceSheetType(r.type))];
    const prior = await ledgerService.getTrialBalance(filter, { toDate: dayBefore, closing: "include" });
    const priorPl = prior.rows.filter((r) => !isBalanceSheetType(r.type));
    const priorProfit = r2(priorPl.reduce((sum, r) => sum + (r.totalCredit - r.totalDebit), 0));
    if (Math.abs(priorProfit) > 0.005) {
      base.push({
        accountId: "retained-earnings-before-period",
        code: null,
        name: "Retained earnings — before this period (not yet closed)",
        type: "Equity",
        totalDebit: priorProfit < 0 ? -priorProfit : 0,
        totalCredit: priorProfit > 0 ? priorProfit : 0,
      });
    }
  }
  const rows: TrialBalanceReportRow[] = base
    .map((r) => ({ ...r, ...withNet(r) }))
    .sort((a, b) => (a.code || "~").localeCompare(b.code || "~"));
  const totalDebit = r2(rows.reduce((sum, r) => sum + r.debit, 0));
  const totalCredit = r2(rows.reduce((sum, r) => sum + r.credit, 0));
  return { rows, totalDebit, totalCredit, balanced: Math.abs(totalDebit - totalCredit) < 0.01 };
};

const getProfitAndLoss = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<{
  revenue: ReportAccountRow[];
  expenses: ReportAccountRow[];
  totalRevenue: number;
  totalExpenses: number;
  costOfSales: number;
  grossProfit: number;
  netProfit: number;
}> => {
  const { rows } = await ledgerService.getTrialBalance(filter, options);

  const revenue: ReportAccountRow[] = rows
    .filter((r) => r.type === "Revenue")
    .map((r) => ({ accountId: r.accountId, code: r.code, name: r.name, amount: r.totalCredit - r.totalDebit }));

  const expenses: ReportAccountRow[] = rows
    .filter((r) => r.type === "Expense")
    .map((r) => ({ accountId: r.accountId, code: r.code, name: r.name, amount: r.totalDebit - r.totalCredit }));

  const totalRevenue = revenue.reduce((sum, r) => sum + r.amount, 0);
  const totalExpenses = expenses.reduce((sum, r) => sum + r.amount, 0);
  // Cost of sales = Cost of Goods Sold (5300) and Inventory Loss (5310) only,
  // so the page can show gross profit before overheads. (The other 53xx
  // codes — marketing, loss on asset disposal … — are overheads.)
  const COST_OF_SALES_CODES = new Set(["5300", "5310"]);
  const costOfSales = expenses.filter((r) => COST_OF_SALES_CODES.has(String(r.code || ""))).reduce((sum, r) => sum + r.amount, 0);

  return {
    revenue,
    expenses,
    totalRevenue,
    totalExpenses,
    costOfSales,
    grossProfit: totalRevenue - costOfSales,
    netProfit: totalRevenue - totalExpenses,
  };
};

const getBalanceSheet = async (
  filter: Record<string, unknown>,
  options: { asOfDate?: string; fiscalYearStartMonth?: number } = {}
): Promise<{ assets: ReportAccountRow[]; liabilities: ReportAccountRow[]; equity: ReportAccountRow[]; totalAssets: number; totalLiabilities: number; totalEquity: number; balanced: boolean }> => {
  // Closing entries included: closed years sit in Retained Earnings and their Revenue/Expense net to zero.
  const { rows } = await ledgerService.getTrialBalance(filter, { toDate: options.asOfDate, closing: "include" });

  const toRow = (r: (typeof rows)[number], debitNormal: boolean): ReportAccountRow => ({
    accountId: r.accountId,
    code: r.code,
    name: r.name,
    amount: debitNormal ? r.totalDebit - r.totalCredit : r.totalCredit - r.totalDebit,
  });

  const assets = rows.filter((r) => r.type === "Asset").map((r) => toRow(r, true));
  const liabilities = rows.filter((r) => r.type === "Liability").map((r) => toRow(r, false));
  const equity = rows.filter((r) => r.type === "Equity").map((r) => toRow(r, false));

  // Revenue/Expense accounts never close into Equity here (there's no
  // period-close step) — without folding the current period's net income in,
  // Assets never equals Liabilities + Equity. Add it as a synthetic
  // "Current Year Earnings" row, the standard way an unclosed accounting
  // period is shown on a Balance Sheet.
  const profitOf = (list: typeof rows) =>
    list.filter((r) => r.type === "Revenue").reduce((sum, r) => sum + (r.totalCredit - r.totalDebit), 0) -
    list.filter((r) => r.type === "Expense").reduce((sum, r) => sum + (r.totalDebit - r.totalCredit), 0);
  const totalEarnings = profitOf(rows);

  // There is no year-end closing entry, so profit of earlier years is still
  // sitting in Revenue/Expense. Only this fiscal year's part is "Current Year
  // Earnings"; the rest belongs with retained earnings.
  const asOf = options.asOfDate ? new Date(options.asOfDate) : new Date();
  const startMonth = Math.min(12, Math.max(1, Number(options.fiscalYearStartMonth) || 1));
  let fyYear = asOf.getUTCFullYear();
  if (asOf.getUTCMonth() + 1 < startMonth) fyYear -= 1;
  const fyStart = new Date(Date.UTC(fyYear, startMonth - 1, 1));
  const beforeFy = new Date(fyStart.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const prior = await ledgerService.getTrialBalance(filter, { toDate: beforeFy, closing: "include" });
  const priorEarnings = profitOf(prior.rows);
  const currentYearEarnings = totalEarnings - priorEarnings;
  if (Math.abs(priorEarnings) > 0.005) {
    equity.push({ accountId: "prior-years-earnings", code: null, name: "Retained Earnings — Prior Years (not yet closed)", amount: priorEarnings });
  }
  if (Math.abs(currentYearEarnings) > 0.005) {
    equity.push({ accountId: "current-year-earnings", code: null, name: "Current Year Earnings", amount: currentYearEarnings });
  }

  const totalAssets = r2(assets.reduce((sum, r) => sum + r.amount, 0));
  const totalLiabilities = r2(liabilities.reduce((sum, r) => sum + r.amount, 0));
  const totalEquity = r2(equity.reduce((sum, r) => sum + r.amount, 0));
  return {
    assets,
    liabilities,
    equity,
    totalAssets,
    totalLiabilities,
    totalEquity,
    // Assets = Liabilities + Equity — shown on the page as a check.
    balanced: Math.abs(totalAssets - totalLiabilities - totalEquity) < 0.01,
  };
};

// VAT collected (output, credited to VAT Payable "2050" when an invoice is
// sent) vs VAT paid (input, debited to VAT Receivable "1150" when a bill is
// approved) — read directly off those two ledger accounts for the period,
// same derived-report pattern as Trial Balance/P&L/Balance Sheet.
// VAT settlement journals (and their reversals) are left out: clearing the
// balances with the authority isn't VAT collected or paid in the period, and
// counting it would show the period's VAT as zero once it is settled.
const getVatSummary = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<{ outputVat: number; inputVat: number; netVat: number; outstandingOutput: number; outstandingInput: number }> => {
  const accounts = await ChartOfAccountModel.find({ ...filter, code: { $in: ["2050", "1150"] } }, { code: 1 }).lean();
  const codeById = new Map(accounts.map((a: any) => [String(a._id), a.code]));
  const ids = accounts.map((a: any) => new mongoose.Types.ObjectId(String(a._id)));
  const dateRange: Record<string, Date> = {};
  if (options.fromDate) dateRange.$gte = new Date(options.fromDate);
  if (options.toDate) {
    const end = new Date(options.toDate);
    end.setUTCHours(23, 59, 59, 999);
    dateRange.$lte = end;
  }
  const base = { ...toAggregateFilter(filter), accountId: { $in: ids } };
  const [period, overall] = ids.length
    ? await Promise.all([
        LedgerLineModel.aggregate([
          {
            $match: {
              ...base,
              source: { $not: /^VAT settlement/ },
              ...(Object.keys(dateRange).length ? { date: dateRange } : {}),
            },
          },
          { $group: { _id: "$accountId", debit: { $sum: "$debit" }, credit: { $sum: "$credit" } } },
        ]),
        // Balance still sitting in the two accounts (as of the period end),
        // settlements included — what the next settlement would clear.
        rollupSums(toAggregateFilter(filter), { to: dateRange.$lte, accountIds: ids, closing: "include", groupBy: "account" }).then(
          (fast) =>
            fast
              ? fast.map((r) => ({ _id: r.accountId, debit: r.debit, credit: r.credit }))
              : LedgerLineModel.aggregate([
                  { $match: { ...base, ...(dateRange.$lte ? { date: { $lte: dateRange.$lte } } : {}) } },
                  { $group: { _id: "$accountId", debit: { $sum: "$debit" }, credit: { $sum: "$credit" } } },
                ])
        ),
      ])
    : [[], []];

  const sums = (rows: any[]) => {
    let output = 0;
    let input = 0;
    for (const g of rows) {
      const code = codeById.get(String(g._id));
      if (code === "2050") output += (g.credit || 0) - (g.debit || 0);
      if (code === "1150") input += (g.debit || 0) - (g.credit || 0);
    }
    return { output: Math.round(output * 100) / 100, input: Math.round(input * 100) / 100 };
  };
  const p = sums(period);
  const o = sums(overall);
  return {
    outputVat: p.output,
    inputVat: p.input,
    netVat: Math.round((p.output - p.input) * 100) / 100,
    outstandingOutput: o.output,
    outstandingInput: o.input,
  };
};

// Categorizes a Cash/Bank ledger line by the memo every journal-posting call
// site in this app already writes — every real cash-moving transaction
// (Sale/Purchase payment, Sale/Purchase refund) has a distinct, consistent
// prefix, so this needs no separate "category" field anywhere.
const CASH_FLOW_CATEGORIES: { label: string; test: (source: string) => boolean }[] = [
  { label: "Customer Collections", test: (s) => s.startsWith("Payment received") },
  { label: "Supplier Payments", test: (s) => s.startsWith("Payment sent") },
  { label: "Refunds Received (from Suppliers)", test: (s) => s.startsWith("Refund received") },
  { label: "Refunds Paid (to Customers)", test: (s) => s.startsWith("Refund paid") },
];

// When the memo doesn't say, the cash line is classified by the main
// non-cash account on the other side of its journal (payroll, expenses,
// loans… used to all land in "Other").
const categoryForCounterpart = (code: string, type: string): string => {
  if (code === "1100") return "Customer Collections";
  if (code === "2000") return "Supplier Payments";
  if (["5000", "5100", "2150", "2160"].includes(code)) return "Payroll & Salaries";
  if (code === "1200") return "Employee Loans";
  if (code === "2100") return "Provident Fund";
  if (code === "1500" || code === "1510") return "Fixed Assets";
  if (code === "1150" || code === "2050") return "VAT";
  if (type === "Equity") return "Owner Equity";
  if (type === "Revenue") return "Other Income";
  if (type === "Expense") return "Business Expenses";
  return "Other";
};

export interface CashFlowCategoryRow {
  label: string;
  in: number;
  out: number;
  net: number;
}

export type CashFlowSectionKey = "operating" | "investing" | "financing";

export interface CashFlowSection {
  key: CashFlowSectionKey;
  label: string;
  in: number;
  out: number;
  net: number;
  categories: CashFlowCategoryRow[];
}

// Buying/selling fixed assets is investing; money from or back to the owners
// is financing; everything else is day-to-day trading (operating).
const sectionOf = (label: string): CashFlowSectionKey => {
  if (label === "Fixed Assets") return "investing";
  if (label === "Owner Equity") return "financing";
  return "operating";
};
const SECTION_LABELS: Record<CashFlowSectionKey, string> = {
  operating: "Operating Activities",
  investing: "Investing Activities",
  financing: "Financing Activities",
};

// Cash in and out of every bank/cash account for the period, grouped into
// Operating / Investing (fixed assets) / Financing (owner equity) sections.
const getCashFlow = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<{
  openingBalance: number;
  closingBalance: number;
  totalIn: number;
  totalOut: number;
  netChange: number;
  openingBalancesRecorded: number;
  categories: CashFlowCategoryRow[];
  sections: CashFlowSection[];
}> =>
  getOrSet(buildCacheKey("reports:getCashFlow", filter, options), CACHE_TTL_SECONDS, () => getCashFlowImpl(filter, options));

// Start-up / periodic warm-up: build or extend every tenant's cash-flow rollup.
const warmCashFlowRollups = async (): Promise<void> => {
  if (process.env.DISABLE_ROLLUPS === "1") return; // kill switch: leave the summaries alone
  const tenants = await JournalEntryModel.aggregate([{ $group: { _id: { a: "$adminId", m: "$merchantId" } } }]);
  for (const t of tenants) {
    const filter = { adminId: t._id.a ?? null, merchantId: t._id.m ?? null };
    const defaults = await ChartOfAccountModel.find({ ...filter, code: { $in: ["1000", "1010"] } }).select("_id").lean();
    const banks = await BankAccountModel.find(filter).select("chartAccountId").lean();
    const ids = [...new Set([...defaults.map((a) => String(a._id)), ...banks.map((b) => String(b.chartAccountId)).filter(Boolean)])];
    if (ids.length) await refreshCashflow(filter as any, ids.map((id) => new mongoose.Types.ObjectId(id)));
  }
};

const getCashFlowImpl = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<{
  openingBalance: number;
  closingBalance: number;
  totalIn: number;
  totalOut: number;
  netChange: number;
  openingBalancesRecorded: number;
  categories: CashFlowCategoryRow[];
  sections: CashFlowSection[];
}> => {
  // Every bank/cash account counts as cash — the default 1000/1010 and
  // every account added under Bank & Cash (it used to read only the two
  // defaults, so money in any other bank was invisible here).
  const defaults = await ChartOfAccountModel.find({ ...filter, code: { $in: ["1000", "1010"] } }).select("_id").lean();
  const banks = await BankAccountModel.find(filter).select("chartAccountId").lean();
  const cashIds = [
    ...new Set([...defaults.map((a) => String(a._id)), ...banks.map((b) => String(b.chartAccountId)).filter(Boolean)]),
  ];
  if (!cashIds.length) {
    return { openingBalance: 0, closingBalance: 0, totalIn: 0, totalOut: 0, netChange: 0, openingBalancesRecorded: 0, categories: [], sections: [] };
  }
  const cashOids = cashIds.map((id) => new mongoose.Types.ObjectId(id));
  const base = { ...toAggregateFilter(filter), accountId: { $in: cashOids } };

  let openingBalance = 0;
  if (options.fromDate) {
    const fastPrior = await rollupSums(toAggregateFilter(filter), {
      before: new Date(options.fromDate),
      accountIds: cashOids,
      closing: "include",
      groupBy: "none",
    });
    const prior = fastPrior
      ? fastPrior.map((r) => ({ dr: r.debit, cr: r.credit }))
      : await LedgerLineModel.aggregate([
          { $match: { ...base, date: { $lt: new Date(options.fromDate) } } },
          { $group: { _id: null, dr: { $sum: "$debit" }, cr: { $sum: "$credit" } } },
        ]);
    openingBalance = prior.length ? (prior[0].dr || 0) - (prior[0].cr || 0) : 0;
  }

  const dateFilter: Record<string, unknown> = {};
  if (options.fromDate) dateFilter.$gte = new Date(options.fromDate);
  if (options.toDate) {
    const end = new Date(options.toDate);
    end.setUTCHours(23, 59, 59, 999);
    dateFilter.$lte = end;
  }
  const inRange = Object.keys(dateFilter).length ? { date: dateFilter } : {};

  // Closing balance = opening + every cash line in range (index-backed sum).
  const fastRange = await rollupSums(toAggregateFilter(filter), {
    from: options.fromDate ? new Date(options.fromDate) : undefined,
    to: dateFilter.$lte as Date | undefined,
    accountIds: cashOids,
    closing: "include",
    groupBy: "none",
  });
  const rangeSum = fastRange
    ? fastRange.map((r) => ({ dr: r.debit, cr: r.credit }))
    : await LedgerLineModel.aggregate([
        { $match: { ...base, ...inRange } },
        { $group: { _id: null, dr: { $sum: "$debit" }, cr: { $sum: "$credit" } } },
      ]);
  const net = rangeSum.length ? (rangeSum[0].dr || 0) - (rangeSum[0].cr || 0) : 0;

  // Everything below is computed INSIDE the database from the journal's own
  // lines, so a business with millions of ledger lines never ships them to
  // Node (the old line-by-line version loaded every cash line into memory).
  // Each journal counts once by its NET effect on cash; transfers between own
  // accounts (no non-cash line) are left out of the in/out totals; the
  // journal's main non-cash account classifies it when the memo doesn't.
  // Cheap literal prefix test (a regex per journal costs ~3x more at millions of rows).
  const grouped = await cashFlowGroups(toAggregateFilter(filter), cashOids, (dateFilter.$gte || dateFilter.$lte ? (dateFilter as { $gte?: Date; $lte?: Date }) : null));

  const cpIds = [...new Set(grouped.map((g) => (g._id.counterpart ? String(g._id.counterpart) : "")).filter(Boolean))];
  const cpAccounts = cpIds.length
    ? await ChartOfAccountModel.find({ _id: { $in: cpIds } }).select("code type").lean()
    : [];
  const cpById = new Map(cpAccounts.map((a) => [String(a._id), a]));

  // Old per-line rows with no journal link (legacy data) count line by line.
  const legacy = await LedgerLineModel.aggregate([
    { $match: { ...base, ...inRange, journalEntryId: null } },
    { $group: { _id: "$source", inn: { $sum: "$debit" }, out: { $sum: "$credit" } } },
  ]);

  const byCategory = new Map<string, { in: number; out: number }>();
  let totalIn = 0;
  let totalOut = 0;
  let openingBalancesRecorded = 0;
  const add = (label: string, inn: number, out: number) => {
    const row = byCategory.get(label) || { in: 0, out: 0 };
    row.in += inn;
    row.out += out;
    byCategory.set(label, row);
    totalIn += inn;
    totalOut += out;
  };
  for (const g of grouped) {
    if (g._id.bucket === "opening") {
      openingBalancesRecorded += g.total;
      continue;
    }
    let label = g._id.bucket as string;
    if (label === "counterpart") {
      const acc = g._id.counterpart ? cpById.get(String(g._id.counterpart)) : null;
      label = acc ? categoryForCounterpart(String(acc.code || ""), String(acc.type || "")) : "Other";
    }
    add(label, g.inn, g.out);
  }
  for (const g of legacy) {
    const source = String(g._id || "");
    const netLine = (g.inn || 0) - (g.out || 0);
    if (Math.abs(netLine) < 0.005) continue;
    if (source.startsWith("Opening balance")) {
      openingBalancesRecorded += netLine;
      continue;
    }
    const match = CASH_FLOW_CATEGORIES.find((c) => c.test(source));
    add(match ? match.label : "Other", g.inn || 0, g.out || 0);
  }

  const categories: CashFlowCategoryRow[] = Array.from(byCategory.entries())
    .map(([label, v]) => ({ label, in: r2(v.in), out: r2(v.out), net: r2(v.in - v.out) }))
    .sort((a, b) => b.in + b.out - (a.in + a.out));

  const sections: CashFlowSection[] = (["operating", "investing", "financing"] as CashFlowSectionKey[]).map((key) => {
    const cats = categories.filter((c) => sectionOf(c.label) === key);
    const sIn = cats.reduce((sum, c) => sum + c.in, 0);
    const sOut = cats.reduce((sum, c) => sum + c.out, 0);
    return { key, label: SECTION_LABELS[key], in: r2(sIn), out: r2(sOut), net: r2(sIn - sOut), categories: cats };
  });

  return {
    openingBalance: r2(openingBalance),
    closingBalance: r2(openingBalance + net),
    totalIn: r2(totalIn),
    totalOut: r2(totalOut),
    netChange: r2(totalIn - totalOut),
    openingBalancesRecorded: r2(openingBalancesRecorded),
    categories,
    sections,
  };
};

export { getTrialBalance, getProfitAndLoss, getBalanceSheet, getVatSummary, getCashFlow, warmCashFlowRollups };
