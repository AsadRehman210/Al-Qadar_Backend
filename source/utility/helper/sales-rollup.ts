import mongoose from "mongoose";
import { SaleInvoiceModel, SALE_DATE_EXPR } from "../../model/sales/sale-invoice-model";
import { SaleDayModel, SaleDayCustomerModel, SaleDayVariantModel, SaleMonthVariantModel, SaleVariantTotalModel, SaleDayRefModel, SaleDayMetaModel } from "../../model/sales/sale-day-model";

/**
 * Daily sales summaries (see model/sales/sale-day-model.ts).
 *
 * Counts every non-cancelled sale invoice on its sale date (invoiceDate, else
 * createdAt). A read first folds in invoices changed since the last refresh
 * (a handful: found by updatedAt), recomputing just the days they touch, then
 * reads the day rows — so figures are exact right after any write. Returns
 * null (callers keep their full pass) for non-tenant filters, before the first
 * build finishes, or when DISABLE_ROLLUPS=1.
 */
type Scope = { adminId: mongoose.Types.ObjectId | null; merchantId: mongoose.Types.ObjectId | null };
const SAFETY_MS = 60_000;
const DAY_MS = 86_400_000;
const inflight = new Map<string, Promise<void>>();

const scopeOf = (f: Record<string, unknown>): Scope | null => {
  if (!("adminId" in f) || !("merchantId" in f)) return null;
  const ok = (v: unknown) => v === null || v instanceof mongoose.Types.ObjectId;
  return ok(f.adminId) && ok(f.merchantId) ? { adminId: f.adminId as any, merchantId: f.merchantId as any } : null;
};
// Summary rows carry a real id even for "no merchant"/"no admin" (a null can't be
// answered from an index alone, which forces reading every row); this zero id
// stands in for null in the summary tables only.
const ZERO = new mongoose.Types.ObjectId("000000000000000000000000");
const rs = (s: Scope) => ({ adminId: s.adminId ?? ZERO, merchantId: s.merchantId ?? ZERO });
const dayOf = (d: Date) => new Date(Math.floor(d.getTime() / DAY_MS) * DAY_MS);
const live = { deliveryStatus: { $ne: "Cancelled" } };

// Rows for the given pre-filtered invoices.
const dayFacts = (match: Record<string, unknown>, scope: Scope) => {
  const stage = (g: Record<string, unknown>, extra: Record<string, unknown>[] = []): any[] => [
    { $match: match },
    { $addFields: { _day: { $dateTrunc: { date: SALE_DATE_EXPR, unit: "day" } } } },
    ...extra,
    ...[g],
  ];
  return Promise.all([
    SaleInvoiceModel.aggregate(stage({ $group: { _id: "$_day", count: { $sum: 1 }, subtotal: { $sum: "$subtotal" } } }), { allowDiskUse: true }),
    SaleInvoiceModel.aggregate(stage({ $group: { _id: { d: "$_day", c: "$customerId" }, count: { $sum: 1 }, subtotal: { $sum: "$subtotal" } } }), { allowDiskUse: true }),
    SaleInvoiceModel.aggregate(
      stage(
        {
          $group: {
            _id: { d: "$_day", v: "$products.variantId" },
            productName: { $first: "$products.productName" },
            qty: { $sum: "$products.qty" },
            revenue: { $sum: { $multiply: ["$products.qty", "$products.price"] } },
            profit: { $sum: { $multiply: ["$products.qty", { $subtract: ["$products.price", { $ifNull: ["$products.costPrice", 0] }] }] } },
          },
        },
        [{ $unwind: "$products" }]
      ),
      { allowDiskUse: true }
    ),
  ]).then(([days, custs, vars]) => ({
    days: days.map((r: any) => ({ ...rs(scope), day: r._id, count: r.count, subtotal: r.subtotal })),
    custs: custs.map((r: any) => ({ ...rs(scope), day: r._id.d, customerId: r._id.c ?? null, count: r.count, subtotal: r.subtotal })),
    vars: vars.map((r: any) => ({ ...rs(scope), day: r._id.d, variantId: r._id.v ?? null, productName: r.productName ?? null, qty: r.qty, revenue: r.revenue, profit: r.profit })),
  }));
};

const insert = async (model: mongoose.Model<any>, rows: Record<string, unknown>[]) => {
  for (let i = 0; i < rows.length; i += 5000) await model.collection.insertMany(rows.slice(i, i + 5000), { ordered: false });
};

// Re-derive the month rows for the given months (all months when none given) from the day rows.
const rebuildMonths = async (scope: Scope, months?: Date[]) => {
  const range = months ? { day: { $in: months } } : {};
  await SaleMonthVariantModel.deleteMany({ ...rs(scope), ...range });
  const match = months
    ? { ...rs(scope), $or: months.map((m) => ({ day: { $gte: m, $lt: nextMonth(m) } })) }
    : { ...rs(scope) };
  const rows = await SaleDayVariantModel.aggregate(
    [
      { $match: match },
      { $group: { _id: { d: { $dateTrunc: { date: "$day", unit: "month" } }, v: "$variantId" }, productName: { $first: "$productName" }, qty: { $sum: "$qty" }, revenue: { $sum: "$revenue" }, profit: { $sum: "$profit" } } },
    ],
    { allowDiskUse: true }
  );
  await insert(SaleMonthVariantModel, rows.map((r: any) => ({ ...rs(scope), day: r._id.d, variantId: r._id.v ?? null, productName: r.productName ?? null, qty: r.qty, revenue: r.revenue, profit: r.profit })));
};
// Absolute all-time totals for the given variants (all variants when none given), from the day rows.
const rebuildTotals = async (scope: Scope, variantIds?: unknown[]) => {
  const range = variantIds ? { variantId: { $in: variantIds } } : {};
  await SaleVariantTotalModel.deleteMany({ ...rs(scope), ...range });
  const rows = await SaleDayVariantModel.aggregate(
    [
      { $match: { ...rs(scope), ...range } },
      { $group: { _id: "$variantId", productName: { $first: "$productName" }, qty: { $sum: "$qty" }, revenue: { $sum: "$revenue" }, profit: { $sum: "$profit" } } },
    ],
    { allowDiskUse: true }
  );
  await insert(SaleVariantTotalModel, rows.map((r: any) => ({ ...rs(scope), variantId: r._id ?? null, productName: r.productName ?? null, qty: r.qty, revenue: r.revenue, profit: r.profit })));
};
const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const nextMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

const refresh = (scope: Scope): Promise<void> => {
  const key = `${scope.adminId}|${scope.merchantId}`;
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const meta = (await SaleDayMetaModel.findOne(scope).lean()) as any;
    const started = new Date();
    if (!meta) {
      await Promise.all([SaleDayModel, SaleDayCustomerModel, SaleDayVariantModel, SaleMonthVariantModel, SaleVariantTotalModel, SaleDayRefModel].map((m) => m.deleteMany(m === SaleDayRefModel ? scope : rs(scope))));
      const f = await dayFacts({ ...scope, ...live }, scope);
      await Promise.all([insert(SaleDayModel, f.days), insert(SaleDayCustomerModel, f.custs), insert(SaleDayVariantModel, f.vars)]);
      await rebuildMonths(scope);
      await rebuildTotals(scope);
      const refs = SaleInvoiceModel.aggregate(
        [{ $match: { ...scope } }, { $project: { _id: 0, invoiceId: "$_id", day: { $dateTrunc: { date: SALE_DATE_EXPR, unit: "day" } } } }],
        { allowDiskUse: true }
      ).cursor();
      let batch: any[] = [];
      for await (const r of refs) {
        batch.push({ ...scope, ...r });
        if (batch.length >= 5000) {
          await insert(SaleDayRefModel, batch);
          batch = [];
        }
      }
      if (batch.length) await insert(SaleDayRefModel, batch);
    } else {
      const changed = await SaleInvoiceModel.find({ ...scope, updatedAt: { $gt: meta.watermark } })
        .select("_id invoiceDate createdAt")
        .lean();
      if (changed.length) {
        const ids = changed.map((c: any) => c._id);
        const oldRefs = await SaleDayRefModel.find({ ...scope, invoiceId: { $in: ids } }).lean();
        const days = new Map<number, Date>();
        const newRef: Record<string, Date> = {};
        for (const c of changed as any[]) {
          const d = dayOf(new Date(c.invoiceDate || c.createdAt));
          newRef[String(c._id)] = d;
          days.set(d.getTime(), d);
        }
        for (const r of oldRefs as any[]) days.set(new Date(r.day).getTime(), new Date(r.day));
        const list = [...days.values()];
        // Recompute each touched day from its invoices (one day = a few thousand at most).
        const dayRange = (d: Date) => ({
          $or: [{ invoiceDate: { $gte: d, $lt: new Date(d.getTime() + DAY_MS) } }, { invoiceDate: null, createdAt: { $gte: d, $lt: new Date(d.getTime() + DAY_MS) } }],
        });
        const f = await dayFacts({ ...scope, ...live, $or: list.flatMap((d) => dayRange(d).$or) }, scope);
        const inDays = { ...rs(scope), day: { $in: list } };
        const touchedVariants = new Set<string>();
        const keep = new Map<string, unknown>();
        for (const r of (await SaleDayVariantModel.find(inDays).select("variantId -_id").lean()) as any[]) keep.set(String(r.variantId), r.variantId);
        await Promise.all([SaleDayModel, SaleDayCustomerModel, SaleDayVariantModel].map((m) => m.deleteMany(inDays)));
        await Promise.all([insert(SaleDayModel, f.days), insert(SaleDayCustomerModel, f.custs), insert(SaleDayVariantModel, f.vars)]);
        for (const r of f.vars as any[]) keep.set(String(r.variantId), r.variantId);
        void touchedVariants;
        await rebuildTotals(scope, [...keep.values()]);
        await rebuildMonths(scope, [...new Set(list.map((d) => monthStart(d).getTime()))].map((t) => new Date(t)));
        await SaleDayRefModel.bulkWrite(
          Object.entries(newRef).map(([id, day]) => ({
            updateOne: { filter: { ...scope, invoiceId: new mongoose.Types.ObjectId(id) }, update: { $set: { day } }, upsert: true },
          })),
          { ordered: false }
        );
      }
    }
    await SaleDayMetaModel.updateOne(scope, { $set: { watermark: new Date(started.getTime() - SAFETY_MS) } }, { upsert: true });
  })()
    .catch((e) => console.warn("[sales-rollup] refresh failed:", e?.message))
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
};

const ready = async (scopeFilter: Record<string, unknown>): Promise<Scope | null> => {
  const scope = scopeOf(scopeFilter);
  if (!scope || process.env.DISABLE_ROLLUPS === "1") return null;
  if (!(await SaleDayMetaModel.exists(scope))) {
    void refresh(scope);
    return null;
  }
  await refresh(scope); // fold in what changed since (small)
  return (await SaleDayMetaModel.exists(scope)) ? scope : null;
};

const dayMatch = (start?: Date | null, end?: Date | null) => {
  const r: Record<string, Date> = {};
  if (start) r.$gte = dayOf(start);
  if (end) r.$lte = dayOf(end);
  return Object.keys(r).length ? { day: r } : {};
};

/** Per-day count + ex-VAT subtotal of live invoices in [start, end]. */
export const salesByDay = async (f: Record<string, unknown>, start?: Date | null, end?: Date | null) => {
  const scope = await ready(f);
  if (!scope) return null;
  return (await SaleDayModel.find({ ...rs(scope), ...dayMatch(start, end) }).select("day count subtotal -_id").lean()) as { day: Date; count: number; subtotal: number }[];
};

export const salesByCustomer = async (f: Record<string, unknown>, start?: Date | null, end?: Date | null) => {
  const scope = await ready(f);
  if (!scope) return null;
  return (await SaleDayCustomerModel.aggregate([
    { $match: { ...rs(scope), ...dayMatch(start, end) } },
    { $group: { _id: "$customerId", total: { $sum: "$subtotal" }, invoices: { $sum: "$count" } } },
  ])) as { _id: unknown; total: number; invoices: number }[];
};

export const salesByVariant = async (f: Record<string, unknown>, start?: Date | null, end?: Date | null) => {
  const scope = await ready(f);
  if (!scope) return null;
  const s = start ? dayOf(start) : null;
  const e = end ? dayOf(end) : null;
  // Whole calendar months come from the month rows; the ragged edges from day rows.
  const fromM: Date | null = s ? (s.getTime() === monthStart(s).getTime() ? s : nextMonth(s)) : null; // first full month
  const toM: Date | null = e
    ? nextMonth(e).getTime() - DAY_MS === e.getTime()
      ? monthStart(e)
      : new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() - 1, 1))
    : null; // last full month
  const grp = [{ $group: { _id: "$variantId", productName: { $first: "$productName" }, qtySold: { $sum: "$qty" }, revenue: { $sum: "$revenue" }, profit: { $sum: "$profit" } } }];
  const monthRange: Record<string, Date> = {};
  if (fromM) monthRange.$gte = fromM;
  if (toM) monthRange.$lte = toM;
  const hasFull = !fromM || !toM || fromM.getTime() <= toM.getTime();
  const rows: any[] = [];
  const run = async (model: mongoose.Model<any>, day: Record<string, Date>) => {
    rows.push(...(await model.aggregate([{ $match: { ...rs(scope), ...(Object.keys(day).length ? { day } : {}) } }, ...grp])));
  };
  if (hasFull) {
    await run(SaleMonthVariantModel, monthRange);
    const lastFullEnd = toM ? new Date(nextMonth(toM).getTime() - DAY_MS) : null;
    if (s && fromM && s.getTime() < fromM.getTime()) await run(SaleDayVariantModel, { $gte: s, $lte: new Date(fromM.getTime() - DAY_MS) });
    if (e && lastFullEnd && e.getTime() > lastFullEnd.getTime()) await run(SaleDayVariantModel, { $gte: new Date(lastFullEnd.getTime() + DAY_MS), $lte: e });
  } else {
    await run(SaleDayVariantModel, dayMatch(start, end).day || {});
  }
  const by = new Map<string, any>();
  for (const r of rows) {
    const k = String(r._id);
    const c = by.get(k);
    if (!c) by.set(k, { ...r });
    else {
      c.qtySold += r.qtySold;
      c.revenue += r.revenue;
      c.profit += r.profit;
    }
  }
  return [...by.values()];
};

export const warmSalesRollups = async (): Promise<void> => {
  if (process.env.DISABLE_ROLLUPS === "1") return; // kill switch: leave the summaries alone
  const tenants = await SaleInvoiceModel.aggregate([{ $group: { _id: { a: "$adminId", m: "$merchantId" } } }]);
  for (const t of tenants) await refresh({ adminId: t._id.a ?? null, merchantId: t._id.m ?? null });
};

/** Best sellers straight off the totals index: top rows by the sort key, excluding some variants. */
export const topVariantTotals = async (f: Record<string, unknown>, sortBy: "qty" | "revenue" | "profit", n: number, exclude: unknown[]) => {
  const scope = await ready(f);
  if (!scope) return null;
  const key = sortBy === "profit" ? { profit: -1, revenue: -1 } : sortBy === "revenue" ? { revenue: -1, qty: -1 } : { qty: -1, revenue: -1 };
  const nonzero = { $or: [{ qty: { $ne: 0 } }, { revenue: { $gt: 0.004 } }, { revenue: { $lt: -0.004 } }] };
  const [top, count] = await Promise.all([
    SaleVariantTotalModel.find({ ...rs(scope), ...(exclude.length ? { variantId: { $nin: exclude } } : {}), ...nonzero })
      .sort(key as any)
      .limit(n)
      .lean(),
    SaleVariantTotalModel.countDocuments({ ...rs(scope), ...nonzero }),
  ]);
  return { top: top as any[], count };
};

export const variantTotalsFor = async (f: Record<string, unknown>, ids: unknown[]) => {
  const scope = await ready(f);
  if (!scope) return null;
  return (await SaleVariantTotalModel.find({ ...rs(scope), variantId: { $in: ids } }).lean()) as any[];
};
