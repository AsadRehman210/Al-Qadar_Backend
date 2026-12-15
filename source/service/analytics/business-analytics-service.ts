import mongoose from "mongoose";
import { SaleInvoiceModel, SALE_DATE_EXPR } from "../../model/sales/sale-invoice-model";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { PurchaseInvoiceModel, NOT_OPENING_STOCK } from "../../model/purchase/purchase-invoice-model";
import { CustomerModel } from "../../model/sales/customer-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import * as reportsService from "../finance/reports-service";
import { getOrSet, buildCacheKey } from "../../utility/helper/cache";

// Same short-TTL tradeoff as the other analytics services: a KPI may be at
// most this stale, never wrong-tenant.
const CACHE_TTL_SECONDS = 30;

const round2 = (n: number) => Math.round((n || 0) * 100) / 100;

const monthRange = (offset: number) => {
  const now = new Date();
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

const rangeExpr = (field: unknown, start?: Date, end?: Date) =>
  start && end ? [{ $match: { $expr: { $and: [{ $gte: [field, start] }, { $lt: [field, end] }] } } }] : [];

const salesPipeline = (filter: Record<string, unknown>, start?: Date, end?: Date) => [
  { $match: { ...toAggregateFilter(filter), deliveryStatus: { $ne: "Cancelled" } } },
  { $addFields: { _d: SALE_DATE_EXPR } },
  ...rangeExpr("$_d", start, end),
];

const purchasePipeline = (filter: Record<string, unknown>, start?: Date, end?: Date) => [
  { $match: { ...toAggregateFilter(filter), status: "Received", ...NOT_OPENING_STOCK } },
  { $addFields: { _d: PURCHASE_DATE_EXPR } },
  ...rangeExpr("$_d", start, end),
];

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

const periodTotals = async (filter: Record<string, unknown>, offset: number): Promise<PeriodTotals> => {
  const { start, end, fromDate, toDate } = monthRange(offset);
  const [s, cn, p, dn, pnl] = await Promise.all([
    sumOf(SaleInvoiceModel, salesPipeline(filter, start, end)),
    sumOf(CreditNoteModel, notePipeline(filter, start, end)),
    sumOf(PurchaseInvoiceModel, purchasePipeline(filter, start, end)),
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
  const grouped = await LedgerLineModel.aggregate([
    {
      $match: {
        ...toAggregateFilter(filter),
        accountId: { $in: accounts.map((a: any) => new mongoose.Types.ObjectId(String(a.chartAccountId))) },
      },
    },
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

const monthlySalesPurchases = async (filter: Record<string, unknown>, months: number) => {
  const { start } = monthRange(-(months - 1));
  const { end } = monthRange(0);
  const [s, cn, p, dn] = await Promise.all([
    byMonth(SaleInvoiceModel, salesPipeline(filter, start, end)),
    byMonth(CreditNoteModel, notePipeline(filter, start, end)),
    byMonth(PurchaseInvoiceModel, purchasePipeline(filter, start, end)),
    byMonth(DebitNoteModel, notePipeline(filter, start, end)),
  ]);
  const out: BusinessSummary["monthly"] = [];
  for (let i = months - 1; i >= 0; i--) {
    const month = monthRange(-i).fromDate.slice(0, 7);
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
const expenseBreakdown = async (filter: Record<string, unknown>) => {
  const year = new Date().getUTCFullYear();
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
const topCustomers = async (filter: Record<string, unknown>, months: number, limit = 5) => {
  const { start } = monthRange(-(months - 1));
  const { end } = monthRange(0);
  const [sales, returns] = await Promise.all([
    SaleInvoiceModel.aggregate([
      ...salesPipeline(filter, start, end),
      { $group: { _id: "$customerId", total: { $sum: "$subtotal" }, invoices: { $sum: 1 } } },
    ]),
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

const getBusinessSummaryImpl = async (filter: Record<string, unknown>, months: number): Promise<BusinessSummary> => {
  const [cash, thisMonth, lastMonth, monthly, expenses, customers] = await Promise.all([
    cashPosition(filter),
    periodTotals(filter, 0),
    periodTotals(filter, -1),
    monthlySalesPurchases(filter, months),
    expenseBreakdown(filter),
    topCustomers(filter, months),
  ]);
  return { cash, thisMonth, lastMonth, monthly, expenseBreakdown: expenses, topCustomers: customers };
};

const getBusinessSummary = async (filter: Record<string, unknown>, months = 12): Promise<BusinessSummary> =>
  getOrSet(buildCacheKey("business-analytics:getBusinessSummary", filter, { months }), CACHE_TTL_SECONDS, () =>
    getBusinessSummaryImpl(filter, Math.min(24, Math.max(1, months)))
  );

export { getBusinessSummary };
