import mongoose from "mongoose";
import { PurchaseInvoiceModel, NOT_OPENING_STOCK } from "../../model/purchase/purchase-invoice-model";
import { PurchaseDayModel, PurchaseDaySupplierModel, PurchaseDayVariantModel, PurchaseDayRefModel, PurchaseDayMetaModel } from "../../model/purchase/purchase-day-model";

/**
 * Daily purchase summaries — the purchase-side twin of sales-rollup.ts.
 * Counts Received invoices (opening stock excluded) on their received date
 * (else invoice date). A read first folds in invoices changed since the last
 * refresh, so figures are exact right after any write. Null → full pass.
 */
type Scope = { adminId: mongoose.Types.ObjectId | null; merchantId: mongoose.Types.ObjectId | null };
const SAFETY_MS = 60_000;
const DAY_MS = 86_400_000;
const inflight = new Map<string, Promise<void>>();
const DATE = { $ifNull: ["$receivedDate", "$date"] };
const live = { status: "Received", ...NOT_OPENING_STOCK };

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

const facts = async (match: Record<string, unknown>, scope: Scope) => {
  const dayExpr = { $dateTrunc: { date: DATE, unit: "day" } };
  const [days, sups, vars] = await Promise.all([
    PurchaseInvoiceModel.aggregate([{ $match: match }, { $group: { _id: dayExpr, count: { $sum: 1 }, subtotal: { $sum: "$subtotal" } } }], { allowDiskUse: true }),
    PurchaseInvoiceModel.aggregate([{ $match: match }, { $group: { _id: { d: dayExpr, s: "$supplierId" }, count: { $sum: 1 }, subtotal: { $sum: "$subtotal" } } }], { allowDiskUse: true }),
    PurchaseInvoiceModel.aggregate(
      [
        { $match: match },
        { $addFields: { _day: dayExpr } },
        { $unwind: "$products" },
        { $group: { _id: { d: "$_day", v: "$products.variantId" }, productName: { $first: "$products.productName" }, qty: { $sum: "$products.qty" }, amount: { $sum: { $multiply: ["$products.qty", "$products.price"] } } } },
      ],
      { allowDiskUse: true }
    ),
  ]);
  return {
    days: days.filter((r: any) => r._id).map((r: any) => ({ ...rs(scope), day: r._id, count: r.count, subtotal: r.subtotal })),
    sups: sups.filter((r: any) => r._id.d).map((r: any) => ({ ...rs(scope), day: r._id.d, supplierId: r._id.s ?? null, count: r.count, subtotal: r.subtotal })),
    vars: vars.filter((r: any) => r._id.d).map((r: any) => ({ ...rs(scope), day: r._id.d, variantId: r._id.v ?? null, productName: r.productName ?? null, qty: r.qty, amount: r.amount })),
  };
};

const put = async (f: Awaited<ReturnType<typeof facts>>) => {
  const ins = (m: mongoose.Model<any>, rows: any[]) => (rows.length ? m.collection.insertMany(rows, { ordered: false }) : Promise.resolve());
  await Promise.all([ins(PurchaseDayModel, f.days), ins(PurchaseDaySupplierModel, f.sups), ins(PurchaseDayVariantModel, f.vars)]);
};

const refresh = (scope: Scope): Promise<void> => {
  const key = `${scope.adminId}|${scope.merchantId}`;
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const meta = (await PurchaseDayMetaModel.findOne(scope).lean()) as any;
    const started = new Date();
    if (!meta) {
      await Promise.all([PurchaseDayModel, PurchaseDaySupplierModel, PurchaseDayVariantModel, PurchaseDayRefModel].map((m) => m.deleteMany(m === PurchaseDayRefModel ? scope : rs(scope))));
      await put(await facts({ ...scope, ...live }, scope));
      const refs: any[] = await PurchaseInvoiceModel.aggregate(
        [{ $match: { ...scope } }, { $project: { _id: 0, invoiceId: "$_id", day: { $dateTrunc: { date: DATE, unit: "day" } } } }],
        { allowDiskUse: true }
      );
      for (let i = 0; i < refs.length; i += 5000) await PurchaseDayRefModel.collection.insertMany(refs.slice(i, i + 5000).map((r) => ({ ...scope, ...r })), { ordered: false });
    } else {
      const changed: any[] = await PurchaseInvoiceModel.find({ ...scope, updatedAt: { $gt: meta.watermark } }).select("_id receivedDate date").lean();
      if (changed.length) {
        const oldRefs: any[] = await PurchaseDayRefModel.find({ ...scope, invoiceId: { $in: changed.map((c) => c._id) } }).lean();
        const days = new Map<number, Date>();
        const newRef = new Map<string, Date | null>();
        for (const c of changed) {
          const d = c.receivedDate || c.date ? dayOf(new Date(c.receivedDate || c.date)) : null;
          newRef.set(String(c._id), d);
          if (d) days.set(d.getTime(), d);
        }
        for (const r of oldRefs) if (r.day) days.set(new Date(r.day).getTime(), new Date(r.day));
        const list = [...days.values()];
        if (list.length) {
          const range = (d: Date) => ({ $gte: d, $lt: new Date(d.getTime() + DAY_MS) });
          const f = await facts(
            { ...scope, ...live, $or: list.flatMap((d) => [{ receivedDate: range(d) }, { receivedDate: null, date: range(d) }]) },
            scope
          );
          await Promise.all([PurchaseDayModel, PurchaseDaySupplierModel, PurchaseDayVariantModel].map((m) => m.deleteMany({ ...rs(scope), day: { $in: list } })));
          await put(f);
        }
        await PurchaseDayRefModel.bulkWrite(
          [...newRef.entries()].map(([id, day]) => ({ updateOne: { filter: { ...scope, invoiceId: new mongoose.Types.ObjectId(id) }, update: { $set: { day } }, upsert: true } })),
          { ordered: false }
        );
      }
    }
    await PurchaseDayMetaModel.updateOne(scope, { $set: { watermark: new Date(started.getTime() - SAFETY_MS) } }, { upsert: true });
  })()
    .catch((e) => console.warn("[purchase-rollup] refresh failed:", e?.message))
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
};

const ready = async (f: Record<string, unknown>): Promise<Scope | null> => {
  const scope = scopeOf(f);
  if (!scope || process.env.DISABLE_ROLLUPS === "1") return null;
  if (!(await PurchaseDayMetaModel.exists(scope))) {
    void refresh(scope);
    return null;
  }
  await refresh(scope);
  return scope;
};
const dayWin = (start?: Date | null, end?: Date | null) => {
  const day: Record<string, Date> = {};
  if (start) day.$gte = dayOf(start);
  if (end) day.$lte = dayOf(end);
  return Object.keys(day).length ? { day } : {};
};

/** Received purchases per supplier in the window: [{_id, amount, invoices}] or null. */
export const purchasesBySupplier = async (f: Record<string, unknown>, start?: Date | null, end?: Date | null) => {
  const scope = await ready(f);
  if (!scope) return null;
  return (await PurchaseDaySupplierModel.aggregate([
    { $match: { ...rs(scope), ...dayWin(start, end) } },
    { $group: { _id: "$supplierId", amount: { $sum: "$subtotal" }, invoices: { $sum: "$count" } } },
  ])) as any[];
};

/** Received purchases per product in the window: [{_id, productName, qty, amount}] or null. */
export const purchasesByVariant = async (f: Record<string, unknown>, start?: Date | null, end?: Date | null) => {
  const scope = await ready(f);
  if (!scope) return null;
  return (await PurchaseDayVariantModel.aggregate([
    { $match: { ...rs(scope), ...dayWin(start, end) } },
    { $group: { _id: "$variantId", productName: { $first: "$productName" }, qty: { $sum: "$qty" }, amount: { $sum: "$amount" } } },
  ])) as any[];
};

/** Per-day count + subtotal of Received purchases in [start, end], or null. */
export const purchasesByDay = async (f: Record<string, unknown>, start?: Date | null, end?: Date | null) => {
  const scope = scopeOf(f);
  if (!scope || process.env.DISABLE_ROLLUPS === "1") return null;
  if (!(await PurchaseDayMetaModel.exists(scope))) {
    void refresh(scope);
    return null;
  }
  await refresh(scope);
  const day: Record<string, Date> = {};
  if (start) day.$gte = dayOf(start);
  if (end) day.$lte = dayOf(end);
  return (await PurchaseDayModel.find({ ...rs(scope), ...(Object.keys(day).length ? { day } : {}) }).select("day count subtotal -_id").lean()) as { day: Date; count: number; subtotal: number }[];
};

export const warmPurchaseRollups = async (): Promise<void> => {
  if (process.env.DISABLE_ROLLUPS === "1") return; // kill switch: leave the summaries alone
  const tenants = await PurchaseInvoiceModel.aggregate([{ $group: { _id: { a: "$adminId", m: "$merchantId" } } }]);
  for (const t of tenants) await refresh({ adminId: t._id.a ?? null, merchantId: t._id.m ?? null });
};
