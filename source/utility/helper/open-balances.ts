import { log } from "./logger";
import mongoose from "mongoose";
import { toAggregateFilter } from "./tenant-scope";
import { OpenInvoiceModel, OpenInvoiceMetaModel } from "../../model/finance/open-invoice-model";

/**
 * Open balances (receivables / payables) computed inside the database.
 *
 * The Receivable / Payable pages used to load EVERY invoice of the tenant into
 * Node, work each one out in JavaScript, then page the result in memory — fine
 * for hundreds of invoices, a memory bomb for hundreds of thousands. This
 * splits the work:
 *   - invoices with an Applied credit/debit note (normally a handful) are
 *     returned as ids, so the caller keeps its exact per-invoice maths for them;
 *   - every other invoice is totalled and ranked by the database, and only the
 *     newest `topN` open ones are returned (enough to serve the requested page).
 */
export interface OpenSplit {
  creditedIds: string[];
  aCount: number;
  aBalanceDue: number;
  aRefundDue: number;
  aTopIds: string[];
}

const r2 = (expr: unknown) => ({ $round: [expr, 2] });

export const splitOpenInvoices = async (opts: {
  invoiceModel: mongoose.Model<any>;
  noteModel: mongoose.Model<any>;
  scope: Record<string, unknown>; // tenant filter (adminId / merchantId)
  query: Record<string, unknown>; // full invoice query
  sortDate: unknown; // aggregation expression: the date the list is sorted by
  cancelledOwesNothing?: boolean; // purchase: a cancelled order bills nothing
  topN: number;
  /**
   * Set when `query` is just the tenant + the kind's fixed base filter (no
   * search / customer / as-of): the answer then comes from the open_invoice
   * summary. `baseMatch` is that fixed filter, without the tenant keys.
   */
  summary?: { kind: "sale" | "purchase"; baseMatch: Record<string, unknown> };
}): Promise<OpenSplit> => {
  if (opts.summary) {
    const fast = await fromSummary(opts, opts.summary);
    if (fast) return fast;
  }
  const notes = await opts.noteModel.aggregate([
    { $match: { ...toAggregateFilter(opts.scope), status: "Applied" } },
    { $group: { _id: "$originalInvoiceId" } },
  ]);
  const creditedOids = notes.map((n) => n._id).filter(Boolean) as mongoose.Types.ObjectId[];

  const net = opts.cancelledOwesNothing ? { $cond: [{ $eq: ["$status", "Cancelled"] }, 0, "$total"] } : "$total";
  // aggregate() does not convert the customer / supplier id the screen sends as
  // text, so a filtered list lost every one of these rows.
  const match = opts.invoiceModel.find().cast(opts.invoiceModel, { ...toAggregateFilter(opts.query) });
  const [res] = await opts.invoiceModel.aggregate(
    [
      { $match: { ...match, ...(creditedOids.length ? { _id: { $nin: creditedOids } } : {}) } },
      {
        $addFields: {
          _paid: { $sum: "$paymentHistory.amount" },
          _refunded: { $sum: "$refundHistory.amount" },
        },
      },
      {
        $addFields: {
          _bal: r2({ $max: [0, { $subtract: [net, "$_paid"] }] }),
          _ref: r2({ $max: [0, { $subtract: [{ $subtract: ["$_paid", net] }, "$_refunded"] }] }),
        },
      },
      { $match: { $or: [{ _bal: { $gt: 0 } }, { _ref: { $gt: 0 } }] } },
      {
        $facet: {
          totals: [{ $group: { _id: null, count: { $sum: 1 }, bal: { $sum: "$_bal" }, ref: { $sum: "$_ref" } } }],
          top: [{ $addFields: { _d: opts.sortDate } }, { $sort: { _d: -1, createdAt: -1, _id: -1 } }, { $limit: Math.max(1, opts.topN) }, { $project: { _id: 1 } }],
        },
      },
    ],
    { allowDiskUse: true }
  );
  const t = res?.totals?.[0];
  return {
    creditedIds: creditedOids.map(String),
    aCount: t?.count || 0,
    aBalanceDue: t?.bal || 0,
    aRefundDue: t?.ref || 0,
    aTopIds: (res?.top || []).map((d: { _id: unknown }) => String(d._id)),
  };
};

// ---------------------------------------------------------------------------
// open_invoice summary (see model/finance/open-invoice-model.ts)
// ---------------------------------------------------------------------------
type Cfg = Parameters<typeof splitOpenInvoices>[0];
type Summary = NonNullable<Cfg["summary"]>;
const SAFETY_MS = 60_000;
const inflight = new Map<string, Promise<void>>();
const known = new Map<string, { opts: Cfg; summary: Summary }>(); // for the startup warm-up

const tenantOf = (scope: Record<string, unknown>) => {
  const s = toAggregateFilter(scope);
  if (!("adminId" in s) || !("merchantId" in s)) return null;
  const ok = (v: unknown) => v === null || v instanceof mongoose.Types.ObjectId;
  if (!ok(s.adminId) || !ok(s.merchantId)) return null;
  return { adminId: s.adminId as mongoose.Types.ObjectId | null, merchantId: s.merchantId as mongoose.Types.ObjectId | null };
};

const rowStages = (opts: Cfg) => {
  const net = opts.cancelledOwesNothing ? { $cond: [{ $eq: ["$status", "Cancelled"] }, 0, "$total"] } : "$total";
  return [
    { $addFields: { _paid: { $sum: "$paymentHistory.amount" }, _refunded: { $sum: "$refundHistory.amount" } } },
    {
      $addFields: {
        _bal: r2({ $max: [0, { $subtract: [net, "$_paid"] }] }),
        _ref: r2({ $max: [0, { $subtract: [{ $subtract: ["$_paid", net] }, "$_refunded"] }] }),
      },
    },
    { $match: { $or: [{ _bal: { $gt: 0 } }, { _ref: { $gt: 0 } }] } },
    { $project: { _id: 0, invoiceId: "$_id", d: opts.sortDate, c: "$createdAt", bal: "$_bal", ref: "$_ref" } },
  ];
};

const appliedInvoiceIds = async (opts: Cfg, t: object, within?: mongoose.Types.ObjectId[]) => {
  const rows = await opts.noteModel.aggregate([
    { $match: { ...t, status: "Applied", ...(within ? { originalInvoiceId: { $in: within } } : {}) } },
    { $group: { _id: "$originalInvoiceId" } },
  ]);
  return rows.map((r) => r._id).filter(Boolean) as mongoose.Types.ObjectId[];
};

const refreshSummary = (opts: Cfg, summary: Summary): Promise<void> => {
  const t = tenantOf(opts.scope);
  if (!t) return Promise.resolve();
  const key = `${summary.kind}|${t.adminId}|${t.merchantId}`;
  known.set(key, { opts, summary });
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const id = { kind: summary.kind, ...t };
    const meta = (await OpenInvoiceMetaModel.findOne(id).lean());
    const started = new Date();
    const base = { ...summary.baseMatch, ...t };
    let totals: { set?: { n: number; bal: number; ref: number }; inc?: { n: number; bal: number; ref: number } } = {};
    const write = async (rows: any[], fresh = false) => {
      if (fresh) {
        // Nothing exists yet: plain bulk insert (far faster than per-row upserts).
        for (let i = 0; i < rows.length; i += 5000) {
          await OpenInvoiceModel.collection.insertMany(
            rows.slice(i, i + 5000).map((r) => ({ ...id, ...r })),
            { ordered: false }
          );
        }
        return;
      }
      for (let i = 0; i < rows.length; i += 5000) {
        await OpenInvoiceModel.bulkWrite(
          rows.slice(i, i + 5000).map((r) => ({
            updateOne: { filter: { ...id, invoiceId: r.invoiceId }, update: { $set: { ...id, ...r } }, upsert: true },
          })),
          { ordered: false }
        );
      }
    };
    if (!meta) {
      await OpenInvoiceModel.deleteMany(id); // a half-built attempt must not linger
      const credited = await appliedInvoiceIds(opts, t);
      const cursor = opts.invoiceModel.aggregate(
        [{ $match: { ...base, ...(credited.length ? { _id: { $nin: credited } } : {}) } }, ...rowStages(opts)],
        { allowDiskUse: true }
      );
      let batch: any[] = [];
      for await (const row of cursor) {
        batch.push(row);
        if (batch.length >= 5000) {
          await write(batch, true);
          batch = [];
        }
      }
      await write(batch, true);
      const [sum] = await OpenInvoiceModel.aggregate([{ $match: id }, { $group: { _id: null, n: { $sum: 1 }, bal: { $sum: "$bal" }, ref: { $sum: "$ref" } } }]);
      totals = { set: { n: sum?.n || 0, bal: sum?.bal || 0, ref: sum?.ref || 0 } };
    } else {
      const since = meta.watermark as Date;
      const changed = await opts.invoiceModel.find({ ...t, updatedAt: { $gt: since } }).select("_id").lean();
      const noted = await opts.noteModel.find({ ...t, updatedAt: { $gt: since } }).select("originalInvoiceId").lean();
      const ids = [...new Set([...changed.map((d) => String(d._id)), ...noted.map((n) => String(n.originalInvoiceId || "")).filter(Boolean)])]
        .map((x) => new mongoose.Types.ObjectId(x));
      if (ids.length) {
        const credited = new Set((await appliedInvoiceIds(opts, t, ids)).map(String));
        const eligible = ids.filter((x) => !credited.has(String(x)));
        const rows = eligible.length ? await opts.invoiceModel.aggregate([{ $match: { ...base, _id: { $in: eligible } } }, ...rowStages(opts)]) : [];
        const [old] = await OpenInvoiceModel.aggregate([
          { $match: { ...id, invoiceId: { $in: ids } } },
          { $group: { _id: null, n: { $sum: 1 }, bal: { $sum: "$bal" }, ref: { $sum: "$ref" } } },
        ]);
        await OpenInvoiceModel.deleteMany({ ...id, invoiceId: { $in: ids } });
        await write(rows);
        totals = {
          inc: {
            n: rows.length - (old?.n || 0),
            bal: rows.reduce((a, r) => a + r.bal, 0) - (old?.bal || 0),
            ref: rows.reduce((a, r) => a + r.ref, 0) - (old?.ref || 0),
          },
        };
      }
    }
    await OpenInvoiceMetaModel.updateOne(
      id,
      {
        $set: { watermark: new Date(started.getTime() - SAFETY_MS), ...(totals.set || {}) },
        ...(totals.inc ? { $inc: totals.inc } : {}),
      },
      { upsert: true }
    );
  })()
    .catch((e) => log.warn("[open-invoice] refresh failed:", e?.message))
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
};

const fromSummary = async (opts: Cfg, summary: Summary): Promise<OpenSplit | null> => {
  const t = tenantOf(opts.scope);
  if (!t || process.env.DISABLE_ROLLUPS === "1") return null;
  const id = { kind: summary.kind, ...t };
  if (!(await OpenInvoiceMetaModel.exists(id))) {
    void refreshSummary(opts, summary); // build in the background; this call uses the full pass
    return null;
  }
  await refreshSummary(opts, summary); // catch up with anything changed since (small)
  if (!(await OpenInvoiceMetaModel.exists(id))) return null;
  const credited = await appliedInvoiceIds(opts, t);
  const [meta, top] = await Promise.all([
    OpenInvoiceMetaModel.findOne(id).lean(),
    OpenInvoiceModel.find(id).sort({ d: -1, c: -1, invoiceId: -1 }).limit(Math.max(1, opts.topN)).select("invoiceId").lean(),
  ]);
  return {
    creditedIds: credited.map(String),
    aCount: meta?.n || 0,
    aBalanceDue: Math.round((meta?.bal || 0) * 100) / 100,
    aRefundDue: Math.round((meta?.ref || 0) * 100) / 100,
    aTopIds: top.map((r) => String(r.invoiceId)),
  };
};

// Services register their kind once; the warm-up then builds/extends the
// summary of every tenant that has invoices of that kind.
const kinds: { opts: Omit<Cfg, "scope" | "query" | "topN">; summary: Summary }[] = [];
export const registerOpenKind = (opts: Omit<Cfg, "scope" | "query" | "topN" | "summary">, summary: Summary) => {
  if (!kinds.some((k) => k.summary.kind === summary.kind)) kinds.push({ opts, summary });
};

export const warmOpenSummaries = async (): Promise<void> => {
  if (process.env.DISABLE_ROLLUPS === "1") return; // kill switch: leave the summaries alone
  for (const { opts, summary } of kinds) {
    const tenants = await opts.invoiceModel.aggregate([{ $group: { _id: { a: "$adminId", m: "$merchantId" } } }]);
    for (const tn of tenants) {
      const scope = { adminId: tn._id.a ?? null, merchantId: tn._id.m ?? null };
      await refreshSummary({ ...opts, scope, query: scope, topN: 1 } as Cfg, summary);
      // Re-check the running totals against the rows (background, off the request path).
      const idt = { kind: summary.kind, ...scope };
      const [sum] = await OpenInvoiceModel.aggregate([{ $match: idt }, { $group: { _id: null, n: { $sum: 1 }, bal: { $sum: "$bal" }, ref: { $sum: "$ref" } } }]);
      await OpenInvoiceMetaModel.updateOne(idt, { $set: { n: sum?.n || 0, bal: sum?.bal || 0, ref: sum?.ref || 0 } });
    }
  }
};
