import mongoose from "mongoose";
import { SaleInvoiceModel } from "../../model/sales/sale-invoice-model";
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

// Sales/Purchases are summed ex-VAT (subtotal) so they match Sales Revenue;
// Top Customers keep the VAT-inclusive total, i.e. what the customer was billed.
// Sales = non-cancelled Sale Invoices (dated by createdAt, same as the rest
// of sales analytics); Purchases = Received Purchase Invoices only, because
// Draft/Ordered/Transit carry no liability yet (see purchase-invoice-service).
const salesMatch = (filter: Record<string, unknown>, start?: Date, end?: Date) => ({
  ...toAggregateFilter(filter),
  deliveryStatus: { $ne: "Cancelled" },
  ...(start && end ? { createdAt: { $gte: start, $lt: end } } : {}),
});

const purchaseMatch = (filter: Record<string, unknown>, start?: Date, end?: Date) => ({
  ...toAggregateFilter(filter),
  status: "Received",
  ...NOT_OPENING_STOCK,
  ...(start && end ? { date: { $gte: start, $lt: end } } : {}),
});

const periodTotals = async (filter: Record<string, unknown>, offset: number): Promise<PeriodTotals> => {
  const { start, end, fromDate, toDate } = monthRange(offset);
  const [[s], [p], pnl] = await Promise.all([
    SaleInvoiceModel.aggregate([{ $match: salesMatch(filter, start, end) }, { $group: { _id: null, total: { $sum: "$subtotal" }, n: { $sum: 1 } } }]),
    PurchaseInvoiceModel.aggregate([{ $match: purchaseMatch(filter, start, end) }, { $group: { _id: null, total: { $sum: "$subtotal" }, n: { $sum: 1 } } }]),
    reportsService.getProfitAndLoss(filter, { fromDate, toDate }),
  ]);
  return {
    sales: round2(s?.total),
    salesCount: s?.n || 0,
    purchases: round2(p?.total),
    purchasesCount: p?.n || 0,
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

const monthlySalesPurchases = async (filter: Record<string, unknown>, months: number) => {
  const { start } = monthRange(-(months - 1));
  const { end } = monthRange(0);
  const [sales, purchases] = await Promise.all([
    SaleInvoiceModel.aggregate([
      { $match: salesMatch(filter, start, end) },
      { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, total: { $sum: "$subtotal" } } },
    ]),
    PurchaseInvoiceModel.aggregate([
      { $match: purchaseMatch(filter, start, end) },
      { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$date" } }, total: { $sum: "$subtotal" } } },
    ]),
  ]);
  const s = new Map(sales.map((r) => [r._id, r.total]));
  const p = new Map(purchases.map((r) => [r._id, r.total]));
  const out: BusinessSummary["monthly"] = [];
  for (let i = months - 1; i >= 0; i--) {
    const month = monthRange(-i).fromDate.slice(0, 7);
    out.push({ month, sales: round2(s.get(month) || 0), purchases: round2(p.get(month) || 0) });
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

const topCustomers = async (filter: Record<string, unknown>, limit = 5) => {
  const grouped = await SaleInvoiceModel.aggregate([
    { $match: salesMatch(filter) },
    { $group: { _id: "$customerId", total: { $sum: "$total" }, invoices: { $sum: 1 } } },
    { $sort: { total: -1 } },
    { $limit: limit },
  ]);
  const customers = await CustomerModel.find({ _id: { $in: grouped.map((g) => g._id) } }, { name: 1, companyName: 1 }).lean();
  const byId = new Map(customers.map((c: any) => [String(c._id), c]));
  return grouped.map((g) => {
    const c: any = byId.get(String(g._id));
    return {
      customerId: String(g._id),
      name: c?.companyName || c?.name || "—",
      invoices: g.invoices || 0,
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
    topCustomers(filter),
  ]);
  return { cash, thisMonth, lastMonth, monthly, expenseBreakdown: expenses, topCustomers: customers };
};

const getBusinessSummary = async (filter: Record<string, unknown>, months = 12): Promise<BusinessSummary> =>
  getOrSet(buildCacheKey("business-analytics:getBusinessSummary", filter, { months }), CACHE_TTL_SECONDS, () =>
    getBusinessSummaryImpl(filter, Math.min(24, Math.max(1, months)))
  );

export { getBusinessSummary };
