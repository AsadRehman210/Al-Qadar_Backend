import { purchasesByDay } from "../../utility/helper/purchase-rollup";
import { salesByDay, salesByCustomer } from "../../utility/helper/sales-rollup";
import { rollupSums } from "../../utility/helper/ledger-rollup";
import mongoose from "mongoose";
import { SaleInvoiceModel, SALE_DATE_EXPR, saleDateMatch } from "../../model/sales/sale-invoice-model";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { PurchaseInvoiceModel, NOT_OPENING_STOCK } from "../../model/purchase/purchase-invoice-model";
import { CustomerModel } from "../../model/sales/customer-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import * as reportsService from "../finance/reports-service";
import { getOrSet, buildCacheKey } from "../../utility/helper/cache";
import { tenantToday } from "../../utility/helper/tenant-books";

// Same short-TTL tradeoff as the other analytics services: a KPI may be at
// most this stale, never wrong-tenant.
const CACHE_TTL_SECONDS = 30;

const round2 = (n: number) => Math.round((n || 0) * 100) / 100;

// "This month" is the month on the company's calendar, as in the profit trend —
// by UTC it was still last month for the first hours of the 1st.
const monthRange = (now: Date, offset: number) => {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + 1, 1));
  return { start, end, fromDate: start.toISOString().slice(0, 10), toDate: new Date(end.getTime() - 1).toISOString().slice(0, 10) };
};

export interface PeriodTotals {
  sales: number;
  salesCount: number;
  purchases: number;
  purchasesCount: number;
  expenses: number;
}

export interface BusinessSummary {
  cash: { cash: number; bank: number; total: number };
  thisMonth: PeriodTotals;
  lastMonth: PeriodTotals;
  monthly: { month: string; sales: number; purchases: number }[];
  expenseBreakdown: { name: string; amount: number }[];
  topCustomers: { customerId: string; name: string; invoices: number; total: number }[];
}

// Sales/Purchases are summed ex-VAT (subtotal) and net of returns, so they
// match Sales Revenue and the P&L:
// - Sales = non-cancelled Sale Invoices by invoice date, minus Applied credit
//   notes by the credit note's own date.
// - Purchases = Received Purchase Invoices by the date the goods were
//   received (that is when the liability and stock are booked), minus
//   Applied debit notes by their own date. Draft/Ordered/Transit carry no
//   liability yet (see purchase-invoice-service).
const PURCHASE_DATE_EXPR = { $ifNull: ["$receivedDate", "$date"] };

// The date window is matched on the raw fields (index-backed) — wrapping it in
// an expression over a computed field forced a scan of every invoice.
const salesPipeline = (filter: Record<string, unknown>, start?: Date, end?: Date) => [
  {
    $match: {
      ...toAggregateFilter(filter),
      deliveryStatus: { $ne: "Cancelled" },
      ...(start && end ? saleDateMatch(start, new Date(end.getTime() - 1)) : {}),
    },
  },
  { $addFields: { _d: SALE_DATE_EXPR } },
];

const purchasePipeline = (filter: Record<string, unknown>, start?: Date, end?: Date) => {
  const range = start && end ? { $gte: start, $lt: end } : null;
  return [
    {
      $match: {
        ...toAggregateFilter(filter),
        status: "Received",
        ...NOT_OPENING_STOCK,
        ...(range ? { $or: [{ receivedDate: range }, { receivedDate: null, date: range }] } : {}),
      },
    },
    { $addFields: { _d: PURCHASE_DATE_EXPR } },
  ];
};

const notePipeline = (filter: Record<string, unknown>, start?: Date, end?: Date) => [
  {
    $match: {
      ...toAggregateFilter(filter),
      status: "Applied",
      ...(start && end ? { date: { $gte: start, $lt: end } } : {}),
    },
  },
  { $addFields: { _d: "$date" } },
];

const sumOf = async (model: any, pipeline: any[]) => {
  const [r] = await model.aggregate([...pipeline, { $group: { _id: null, total: { $sum: "$subtotal" }, n: { $sum: 1 } } }]);
  return { total: r?.total || 0, n: r?.n || 0 };
};

// Ex-VAT sales of live invoices in [start, end): from the daily rollup, else a full pass.
const salesTotal = async (filter: Record<string, unknown>, start: Date, end: Date) => {
  const days = await salesByDay(toAggregateFilter(filter), start, new Date(end.getTime() - 1));
  if (days) return { total: days.reduce((s, d) => s + (d.subtotal || 0), 0), n: days.reduce((s, d) => s + (d.count || 0), 0) };
  return sumOf(SaleInvoiceModel, salesPipeline(filter, start, end));
};

const purchaseTotal = async (filter: Record<string, unknown>, start: Date, end: Date) => {
  const days = await purchasesByDay(toAggregateFilter(filter), start, new Date(end.getTime() - 1));
  if (days) return { total: days.reduce((s, d) => s + (d.subtotal || 0), 0), n: days.reduce((s, d) => s + (d.count || 0), 0) };
  return sumOf(PurchaseInvoiceModel, purchasePipeline(filter, start, end));
};

const periodTotals = async (filter: Record<string, unknown>, now: Date, offset: number): Promise<PeriodTotals> => {
  const { start, end, fromDate, toDate } = monthRange(now, offset);
  const [s, cn, p, dn, pnl] = await Promise.all([
    salesTotal(filter, start, end),
    sumOf(CreditNoteModel, notePipeline(filter, start, end)),
    purchaseTotal(filter, start, end),
    sumOf(DebitNoteModel, notePipeline(filter, start, end)),
    reportsService.getProfitAndLoss(filter, { fromDate, toDate }),
  ]);
  return {
    sales: round2(s.total - cn.total),
    salesCount: s.n,
    purchases: round2(p.total - dn.total),
    purchasesCount: p.n,
    expenses: round2(pnl.totalExpenses),
  };
};

const cashPosition = async (filter: Record<string, unknown>) => {
  const accounts = await BankAccountModel.find(filter, { type: 1, chartAccountId: 1 }).lean();
  if (!accounts.length) return { cash: 0, bank: 0, total: 0 };
  const cashIds = accounts.map((a: any) => new mongoose.Types.ObjectId(String(a.chartAccountId)));
  const fast = await rollupSums(toAggregateFilter(filter), { accountIds: cashIds, closing: "include", groupBy: "account" });
  const grouped = fast
    ? fast.map((r) => ({ _id: r.accountId, debit: r.debit, credit: r.credit }))
    : await LedgerLineModel.aggregate([
        { $match: { ...toAggregateFilter(filter), accountId: { $in: cashIds } } },
        { $group: { _id: "$accountId", debit: { $sum: "$debit" }, credit: { $sum: "$credit" } } },
      ]);
  const balance = new Map(grouped.map((g) => [String(g._id), (g.debit || 0) - (g.credit || 0)]));
  let cash = 0;
  let bank = 0;
  accounts.forEach((a: any) => {
    const b = balance.get(String(a.chartAccountId)) || 0;
    if (a.type === "Cash") cash += b;
    else bank += b;
  });
  return { cash: round2(cash), bank: round2(bank), total: round2(cash + bank) };
};

const byMonth = async (model: any, pipeline: any[]) => {
  const rows = await model.aggregate([
    ...pipeline,
    { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$_d" } }, total: { $sum: "$subtotal" } } },
  ]);
  return new Map<string, number>(rows.map((r: any) => [r._id, r.total || 0]));
};

const monthlySalesPurchases = async (filter: Record<string, unknown>, now: Date, months: number) => {
  const { start } = monthRange(now, -(months - 1));
  const { end } = monthRange(now, 0);
  const [s, cn, p, dn] = await Promise.all([
    salesByDay(toAggregateFilter(filter), start, new Date(end.getTime() - 1)).then((days) => {
      if (!days) return byMonth(SaleInvoiceModel, salesPipeline(filter, start, end));
      const m = new Map<string, number>();
      for (const d of days) {
        const k = new Date(d.day).toISOString().slice(0, 7);
        m.set(k, (m.get(k) || 0) + (d.subtotal || 0));
      }
      return m;
    }),
    byMonth(CreditNoteModel, notePipeline(filter, start, end)),
    purchasesByDay(toAggregateFilter(filter), start, new Date(end.getTime() - 1)).then((days) => {
      if (!days) return byMonth(PurchaseInvoiceModel, purchasePipeline(filter, start, end));
      const m = new Map<string, number>();
      for (const d of days) {
        const k = new Date(d.day).toISOString().slice(0, 7);
        m.set(k, (m.get(k) || 0) + (d.subtotal || 0));
      }
      return m;
    }),
    byMonth(DebitNoteModel, notePipeline(filter, start, end)),
  ]);
  const out: BusinessSummary["monthly"] = [];
  for (let i = months - 1; i >= 0; i--) {
    const month = monthRange(now, -i).fromDate.slice(0, 7);
    out.push({
      month,
      sales: round2((s.get(month) || 0) - (cn.get(month) || 0)),
      purchases: round2((p.get(month) || 0) - (dn.get(month) || 0)),
    });
  }
  return out;
};

// Year-to-date expense accounts from the real P&L, biggest first; anything
// past the top 5 is folded into one "Other" slice so the chart stays readable.
const expenseBreakdown = async (filter: Record<string, unknown>, now: Date) => {
  const year = now.getUTCFullYear();
  const { expenses } = await reportsService.getProfitAndLoss(filter, { fromDate: `${year}-01-01`, toDate: `${year}-12-31` });
  const rows = expenses
    .filter((e) => e.amount > 0)
    .sort((a, b) => b.amount - a.amount)
    .map((e) => ({ name: e.name || e.code || "—", amount: round2(e.amount) }));
  if (rows.length <= 6) return rows;
  const other = rows.slice(5).reduce((sum, r) => sum + r.amount, 0);
  return [...rows.slice(0, 5), { name: "Other", amount: round2(other) }];
};

// Top customers over the same window as the monthly chart, ex-VAT and net
// of credit notes — the same basis as the Sales figures above, so the two
// can be compared. (It used to be all-time and VAT-inclusive.)
// The leaderboard needs every customer's total for the window (hundreds of
// thousands of rows for a big company), so the last answer is served at once
// and refreshed in the background once it is older than a minute — a customer
// may take up to that long to move up the list. Everything else on the
// dashboard is exact at once.
const leaderboard = new Map<string, { v: any; t: number; run?: Promise<void> }>();
const topCustomers = async (filter: Record<string, unknown>, months: number, limit = 5) => {
  const key = buildCacheKey("business:topCustomers", filter, months, limit);
  const hit = leaderboard.get(key);
  if (hit) {
    if (Date.now() - hit.t > 60_000 && !hit.run) {
      hit.run = topCustomersNow(filter, months, limit)
        .then((v) => {
          hit.v = v;
          hit.t = Date.now();
        })
        .catch(() => undefined)
        .finally(() => {
          hit.run = undefined;
        });
    }
    return hit.v;
  }
  const v = await topCustomersNow(filter, months, limit);
  if (leaderboard.size >= 500) leaderboard.delete(leaderboard.keys().next().value as string);
  leaderboard.set(key, { v, t: Date.now() });
  return v;
};

export const warmTopCustomers = async (): Promise<void> => {
  if (process.env.DISABLE_ROLLUPS === "1") return; // kill switch: leave the summaries alone
  const tenants = await SaleInvoiceModel.aggregate([{ $group: { _id: { a: "$adminId", m: "$merchantId" } } }]);
  for (const t of tenants) await topCustomers({ adminId: t._id.a ?? null, merchantId: t._id.m ?? null }, 12).catch(() => undefined);
};

const topCustomersNow = async (filter: Record<string, unknown>, months: number, limit = 5) => {
  const now = await companyNow(filter);
  const { start } = monthRange(now, -(months - 1));
  const { end } = monthRange(now, 0);
  const [sales, returns] = await Promise.all([
    salesByCustomer(toAggregateFilter(filter), start, new Date(end.getTime() - 1)).then(
      (rows) =>
        rows ||
        SaleInvoiceModel.aggregate([
          ...salesPipeline(filter, start, end),
          { $group: { _id: "$customerId", total: { $sum: "$subtotal" }, invoices: { $sum: 1 } } },
        ])
    ),
    CreditNoteModel.aggregate([
      ...notePipeline(filter, start, end),
      { $group: { _id: "$customerId", total: { $sum: "$subtotal" } } },
    ]),
  ]);
  const returned = new Map(returns.map((r: any) => [String(r._id), r.total || 0]));
  const grouped = sales
    .map((g: any) => ({ id: String(g._id), invoices: g.invoices || 0, total: (g.total || 0) - (returned.get(String(g._id)) || 0) }))
    .sort((a: any, b: any) => b.total - a.total)
    .slice(0, limit);
  const customers = await CustomerModel.find({ _id: { $in: grouped.map((g) => g.id) } }, { name: 1, companyName: 1 }).lean();
  const byId = new Map(customers.map((c: any) => [String(c._id), c]));
  return grouped.map((g) => {
    const c: any = byId.get(g.id);
    return {
      customerId: g.id,
      name: c?.companyName || c?.name || "—",
      invoices: g.invoices,
      total: round2(g.total),
    };
  });
};

const companyNow = async (filter: Record<string, unknown>) => new Date(`${await tenantToday(filter as any)}T00:00:00.000Z`);

const getBusinessSummaryImpl = async (filter: Record<string, unknown>, months: number): Promise<BusinessSummary> => {
  const now = await companyNow(filter);
  const [cash, thisMonth, lastMonth, monthly, expenses, customers] = await Promise.all([
    cashPosition(filter),
    periodTotals(filter, now, 0),
    periodTotals(filter, now, -1),
    monthlySalesPurchases(filter, now, months),
    expenseBreakdown(filter, now),
    topCustomers(filter, months),
  ]);
  return { cash, thisMonth, lastMonth, monthly, expenseBreakdown: expenses, topCustomers: customers };
};

const getBusinessSummary = async (filter: Record<string, unknown>, months = 12): Promise<BusinessSummary> =>
  getOrSet(buildCacheKey("business-analytics:getBusinessSummary", filter, { months }), CACHE_TTL_SECONDS, () =>
    getBusinessSummaryImpl(filter, Math.min(24, Math.max(1, Math.floor(months) || 12)))
  );

export { getBusinessSummary };
