import { SaleInvoiceModel, saleDateMatch } from "../../model/sales/sale-invoice-model";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { PurchaseInvoiceModel, NOT_OPENING_STOCK } from "../../model/purchase/purchase-invoice-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { SupplierModel } from "../../model/purchase/supplier-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import * as ledgerService from "../finance/ledger-service";
import * as saleInvoiceService from "../sales/sale-invoice-service";
import * as purchaseInvoiceService from "../purchase/purchase-invoice-service";
import { getOrSet, buildCacheKey } from "../../utility/helper/cache";
import { tenantToday } from "../../utility/helper/tenant-books";

// Dashboard/Reports hit these with the same tenant+params repeatedly —
// short TTL so it's a staleness/perf tradeoff, never a source-of-truth
// change (a stale KPI for at most this long, never wrong-tenant data).
const CACHE_TTL_SECONDS = 30;

export interface ProfitTrendPoint {
  month: string; // "YYYY-MM"
  revenue: number;
  expenses: number;
  profit: number;
}

// Revenue and expenses per month come from the same ledger lines the P&L page
// uses (one grouped query for the whole range), so the graph can never drift
// from the real P&L.
const getProfitTrend = async (
  filter: Record<string, unknown>,
  months = 12
): Promise<ProfitTrendPoint[]> => {
  const count = Math.min(60, Math.max(1, Math.floor(months) || 12));
  const today = new Date(`${await tenantToday(filter as any)}T00:00:00.000Z`);
  const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - (count - 1), 1));
  const last = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0));
  const totals = await ledgerService.getMonthlyTotals(
    filter,
    first.toISOString().slice(0, 10),
    last.toISOString().slice(0, 10)
  );

  const points: ProfitTrendPoint[] = [];
  for (let i = 0; i < count; i++) {
    const month = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + i, 1)).toISOString().slice(0, 7);
    const t = totals.get(month) || { revenue: 0, expenses: 0 };
    points.push({ month, revenue: t.revenue, expenses: t.expenses, profit: t.revenue - t.expenses });
  }
  return points;
};

export interface TopProductRow {
  variantId: string;
  sku: string | null;
  productName: string | null;
  qtySold: number;
  revenue: number;
  profit: number;
}

// Invoice lines only snapshot productName when the client sent one — lines
// created without it left the Dashboard showing "—". Resolve the real
// product name + SKU from the variant/product themselves instead.
const withVariantLabels = async (rows: any[]): Promise<TopProductRow[]> => {
  const ids = rows.map((g) => g._id).filter(Boolean);
  const variants = ids.length
    ? await VariantModel.find({ _id: { $in: ids } }, { sku: 1, variantName: 1, productId: 1 })
        .populate("productId", "productName")
        .lean()
    : [];
  const byId = new Map(variants.map((v: any) => [String(v._id), v]));
  return rows.map((g) => {
    const v: any = byId.get(String(g._id));
    const productLabel = v?.productId?.productName
      ? `${v.productId.productName}${v.variantName ? ` — ${v.variantName}` : ""}`
      : null;
    return {
      variantId: String(g._id),
      sku: v?.sku || null,
      productName: g.productName || productLabel || v?.sku || "—",
      qtySold: g.qtySold || 0,
      revenue: Math.round((g.revenue || 0) * 100) / 100,
      profit: Math.round((g.profit || 0) * 100) / 100,
    };
  });
};

// Lines sold in the period (by invoice date) minus lines returned on
// Applied credit notes in the period (by the credit note's own date) — the
// same net the P&L shows, product by product. A return gives back its
// revenue; its cost only comes back when the goods went back on the shelf
// (resalable reason + stock received), matching the credit-note journal.
const RESTOCK_REASONS = new Set(["Customer return", "Wrong item delivered"]);

const dayRange = (options: { fromDate?: string; toDate?: string }) => {
  const start = options.fromDate ? new Date(options.fromDate) : null;
  let end: Date | null = null;
  if (options.toDate) {
    end = new Date(options.toDate);
    end.setUTCHours(23, 59, 59, 999);
  }
  return { start, end };
};

export type TopProductSort = "qty" | "revenue" | "profit";

const netProductRows = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string; sortBy?: string } = {}
): Promise<any[]> => {
  const { start, end } = dayRange(options);
  const scope = toAggregateFilter(filter);

  const sold = await SaleInvoiceModel.aggregate([
    { $match: { ...scope, deliveryStatus: { $ne: "Cancelled" }, ...saleDateMatch(start, end) } },
    { $unwind: "$products" },
    {
      $group: {
        _id: "$products.variantId",
        productName: { $first: "$products.productName" },
        qtySold: { $sum: "$products.qty" },
        revenue: { $sum: { $multiply: ["$products.qty", "$products.price"] } },
        profit: {
          $sum: {
            $multiply: [
              "$products.qty",
              { $subtract: ["$products.price", { $ifNull: ["$products.costPrice", 0] }] },
            ],
          },
        },
      },
    },
  ]);

  const cnDate: Record<string, unknown> = {};
  if (start) cnDate.$gte = start;
  if (end) cnDate.$lte = end;
  const returned = await CreditNoteModel.aggregate([
    { $match: { ...scope, status: "Applied", ...(Object.keys(cnDate).length ? { date: cnDate } : {}) } },
    { $unwind: "$products" },
    {
      $project: {
        variantId: "$products.variantId",
        productName: "$products.productName",
        qty: "$products.qty",
        value: { $multiply: ["$products.qty", "$products.price"] },
        cost: {
          $cond: [
            { $and: [{ $in: ["$reason", Array.from(RESTOCK_REASONS)] }, { $eq: ["$stockApplied", true] }] },
            { $multiply: ["$products.qty", { $ifNull: ["$products.costPrice", 0] }] },
            0,
          ],
        },
      },
    },
    {
      $group: {
        _id: "$variantId",
        productName: { $first: "$productName" },
        qty: { $sum: "$qty" },
        value: { $sum: "$value" },
        cost: { $sum: "$cost" },
      },
    },
  ]);

  const byId = new Map<string, any>();
  for (const r of sold) byId.set(String(r._id), { ...r });
  for (const r of returned) {
    const key = String(r._id);
    const row = byId.get(key) || { _id: r._id, productName: r.productName, qtySold: 0, revenue: 0, profit: 0 };
    row.qtySold -= r.qty || 0;
    row.revenue -= r.value || 0;
    row.profit -= (r.value || 0) - (r.cost || 0);
    byId.set(key, row);
  }
  return Array.from(byId.values())
    .filter((r) => r.qtySold !== 0 || Math.abs(r.revenue) > 0.004)
    .sort((a, b) =>
      options.sortBy === "profit"
        ? b.profit - a.profit || b.revenue - a.revenue
        : options.sortBy === "revenue"
          ? b.revenue - a.revenue || b.qtySold - a.qtySold
          : b.qtySold - a.qtySold || b.revenue - a.revenue
    );
};

const getTopProducts = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string; limit?: number; sortBy?: string } = {}
): Promise<TopProductRow[]> =>
  getOrSet(buildCacheKey("sales-analytics:getTopProducts", filter, options), CACHE_TTL_SECONDS, async () => {
    const rows = await netProductRows(filter, options);
    return withVariantLabels(rows.slice(0, options.limit || 10));
  });

// Same net rows as getTopProducts, paginated for the drill-down modal.
const getTopProductsPaginated = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { fromDate?: string; toDate?: string; sortBy?: string } = {}
): Promise<{ totalCount: number; result: TopProductRow[] }> => {
  const rows = await netProductRows(filter, options);
  const startIndex = (page - 1) * limit;
  return {
    totalCount: rows.length,
    result: await withVariantLabels(rows.slice(startIndex, startIndex + limit)),
  };
};

export interface SalesOverview {
  totalInvoices: number;
  totalRevenue: number;
  totalProfit: number;
  totalReceivable: number;
  totalRefundDueToCustomers: number;
  totalPayable: number;
  totalRefundDueFromSuppliers: number;
}

const getOverview = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<SalesOverview> =>
  getOrSet(buildCacheKey("sales-analytics:getOverview", filter, options), CACHE_TTL_SECONDS, () =>
    getOverviewImpl(filter, options)
  );

// Revenue and gross profit come straight off the ledger for the period —
// Operating Revenue (4000) net of credit notes, minus Cost of Goods Sold
// (5300) as actually booked at delivery — so they always agree with the
// P&L. Summing invoice lines instead counted cost on invoices that never
// shipped and ignored returns and write-offs.
const getOverviewImpl = async (
  filter: Record<string, unknown>,
  options: { fromDate?: string; toDate?: string } = {}
): Promise<SalesOverview> => {
  const { start, end } = dayRange(options);
  const totalInvoices = await SaleInvoiceModel.countDocuments({
    ...filter,
    deliveryStatus: { $ne: "Cancelled" },
    ...saleDateMatch(start, end),
  });

  const { rows } = await ledgerService.getTrialBalance(filter, options);
  const revenueRow = rows.find((r) => r.code === "4000");
  const cogsRow = rows.find((r) => r.code === "5300");
  const revenue = revenueRow ? revenueRow.totalCredit - revenueRow.totalDebit : 0;
  const cogs = cogsRow ? cogsRow.totalDebit - cogsRow.totalCredit : 0;

  const receivables = await saleInvoiceService.getReceivables(filter, 1, 1);
  const payables = await purchaseInvoiceService.getPayables(filter, 1, 1);

  return {
    totalInvoices,
    totalRevenue: Math.round(revenue * 100) / 100,
    totalProfit: Math.round((revenue - cogs) * 100) / 100,
    totalReceivable: receivables.totalBalanceDue,
    totalRefundDueToCustomers: receivables.totalRefundDue,
    totalPayable: payables.totalBalanceDue,
    totalRefundDueFromSuppliers: payables.totalRefundDue,
  };
};

export interface PurchaseReportRow {
  id: string;
  name: string;
  sku?: string | null;
  invoices?: number;
  qty?: number;
  purchased: number;
  returned: number;
  returnedQty?: number;
  net: number;
}

// Purchases received in the period — by the date the goods came in (that is
// when the stock and the liability are booked), opening-stock invoices left
// out — less Applied debit notes dated in the period. Ex-VAT, grouped by
// supplier or by product.
const getPurchaseReport = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { fromDate?: string; toDate?: string; groupBy?: string } = {}
): Promise<{ totalCount: number; totals: { purchased: number; returned: number; net: number }; result: PurchaseReportRow[] }> => {
  const { start, end } = dayRange(options);
  const scope = toAggregateFilter(filter);
  const byProduct = options.groupBy === "product";
  const r2 = (n: number) => Math.round((n || 0) * 100) / 100;

  const dateCond: any[] = [];
  if (start) dateCond.push({ $gte: ["$_d", start] });
  if (end) dateCond.push({ $lte: ["$_d", end] });
  const invoicePipeline: any[] = [
    { $match: { ...scope, status: "Received", ...NOT_OPENING_STOCK } },
    { $addFields: { _d: { $ifNull: ["$receivedDate", "$date"] } } },
    ...(dateCond.length ? [{ $match: { $expr: { $and: dateCond } } }] : []),
  ];
  const dnDate: Record<string, unknown> = {};
  if (start) dnDate.$gte = start;
  if (end) dnDate.$lte = end;
  const notePipeline: any[] = [
    { $match: { ...scope, status: "Applied", ...(Object.keys(dnDate).length ? { date: dnDate } : {}) } },
  ];

  const [bought, returned] = byProduct
    ? await Promise.all([
        PurchaseInvoiceModel.aggregate([
          ...invoicePipeline,
          { $unwind: "$products" },
          {
            $group: {
              _id: "$products.variantId",
              productName: { $first: "$products.productName" },
              qty: { $sum: "$products.qty" },
              amount: { $sum: { $multiply: ["$products.qty", "$products.price"] } },
            },
          },
        ]),
        DebitNoteModel.aggregate([
          ...notePipeline,
          { $unwind: "$products" },
          {
            $group: {
              _id: "$products.variantId",
              productName: { $first: "$products.productName" },
              qty: { $sum: "$products.qty" },
              amount: { $sum: { $multiply: ["$products.qty", "$products.price"] } },
            },
          },
        ]),
      ])
    : await Promise.all([
        PurchaseInvoiceModel.aggregate([
          ...invoicePipeline,
          { $group: { _id: "$supplierId", amount: { $sum: "$subtotal" }, invoices: { $sum: 1 } } },
        ]),
        DebitNoteModel.aggregate([...notePipeline, { $group: { _id: "$supplierId", amount: { $sum: "$subtotal" } } }]),
      ]);

  const rows = new Map<string, any>();
  for (const b of bought) {
    rows.set(String(b._id), { _id: b._id, productName: b.productName, invoices: b.invoices || 0, qty: b.qty || 0, purchased: b.amount || 0, returned: 0, returnedQty: 0 });
  }
  for (const d of returned) {
    const key = String(d._id);
    const row = rows.get(key) || { _id: d._id, productName: d.productName, invoices: 0, qty: 0, purchased: 0, returned: 0, returnedQty: 0 };
    row.returned += d.amount || 0;
    row.returnedQty += d.qty || 0;
    rows.set(key, row);
  }
  const all = Array.from(rows.values())
    .map((r) => ({ ...r, net: r.purchased - r.returned }))
    .sort((a, b) => b.net - a.net);
  const totals = {
    purchased: r2(all.reduce((s2, r) => s2 + r.purchased, 0)),
    returned: r2(all.reduce((s2, r) => s2 + r.returned, 0)),
    net: r2(all.reduce((s2, r) => s2 + r.net, 0)),
  };
  const pageRows = all.slice((page - 1) * limit, (page - 1) * limit + limit);

  let result: PurchaseReportRow[];
  if (byProduct) {
    const labelled = await withVariantLabels(pageRows.map((r) => ({ _id: r._id, productName: r.productName })));
    result = pageRows.map((r, i) => ({
      id: String(r._id),
      name: labelled[i]?.productName || "—",
      sku: labelled[i]?.sku || null,
      qty: r.qty,
      returnedQty: r.returnedQty,
      purchased: r2(r.purchased),
      returned: r2(r.returned),
      net: r2(r.net),
    }));
  } else {
    const suppliers = await SupplierModel.find({ _id: { $in: pageRows.map((r) => r._id) } }, { name: 1 }).lean();
    const nameById = new Map(suppliers.map((sp: any) => [String(sp._id), sp.name]));
    result = pageRows.map((r) => ({
      id: String(r._id),
      name: nameById.get(String(r._id)) || "—",
      invoices: r.invoices,
      purchased: r2(r.purchased),
      returned: r2(r.returned),
      net: r2(r.net),
    }));
  }
  return { totalCount: all.length, totals, result };
};

export { getProfitTrend, getTopProducts, getTopProductsPaginated, getOverview, getPurchaseReport };
