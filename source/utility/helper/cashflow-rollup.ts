import { log } from "./logger";
import mongoose from "mongoose";
import { JournalEntryModel } from "../../model/finance/journal-entry-model";
import { CashflowRollupModel, CashflowRollupMetaModel } from "../../model/finance/cashflow-rollup-model";

/**
 * Cash Flow groups, fast.
 *
 * The report needs, per (bucket, counterpart), the cash that came in/went out
 * of every bank/cash account over a date range. Doing that over millions of
 * journals takes seconds, so the same grouping is kept per DAY in
 * cashflow_rollup, up to a watermark (a journal ObjectId trailing "now" by a
 * minute). A read adds the few journals newer than the watermark straight from
 * journal_entry, so the answer is always exact. If the set of cash accounts
 * changes (a new bank account makes older journals count as cash), the rollup
 * is rebuilt and the read uses the full pass meanwhile.
 */
type Scope = { adminId: mongoose.Types.ObjectId | null; merchantId: mongoose.Types.ObjectId | null };
export interface CashFlowGroup {
  _id: { bucket: string; counterpart: mongoose.Types.ObjectId | null };
  inn: number;
  out: number;
  total: number;
}

const prefixRe = (word: string) => ({ $eq: [{ $substrCP: [{ $ifNull: ["$memo", ""] }, 0, word.length] }, word] });

const groupJournals = (scope: Scope, cashOids: mongoose.Types.ObjectId[], match: Record<string, unknown>, byDay: boolean): Promise<any[]> =>
  JournalEntryModel.aggregate(
    [
      { $match: { ...scope, ...match, "lines.accountId": { $in: cashOids } } },
      {
        $addFields: {
          cashLines: { $filter: { input: "$lines", as: "l", cond: { $in: ["$$l.accountId", cashOids] } } },
          otherLines: { $filter: { input: "$lines", as: "l", cond: { $not: [{ $in: ["$$l.accountId", cashOids] }] } } },
        },
      },
      { $match: { "otherLines.0": { $exists: true } } },
      {
        $project: {
          day: { $dateTrunc: { date: "$date", unit: "day" } },
          net: { $sum: { $map: { input: "$cashLines", as: "l", in: { $subtract: [{ $ifNull: ["$$l.debit", 0] }, { $ifNull: ["$$l.credit", 0] }] } } } },
          bucket: {
            $switch: {
              branches: [
                { case: prefixRe("Opening balance"), then: "opening" },
                { case: prefixRe("Payment received"), then: "Customer Collections" },
                { case: prefixRe("Payment sent"), then: "Supplier Payments" },
                { case: prefixRe("Refund received"), then: "Refunds Received (from Suppliers)" },
                { case: prefixRe("Refund paid"), then: "Refunds Paid (to Customers)" },
              ],
              default: "counterpart",
            },
          },
          counterpart: {
            $getField: {
              field: "accountId",
              input: {
                $reduce: {
                  input: "$otherLines",
                  initialValue: null,
                  in: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$$value", null] },
                          { $gt: [{ $add: [{ $ifNull: ["$$this.debit", 0] }, { $ifNull: ["$$this.credit", 0] }] }, { $add: [{ $ifNull: ["$$value.debit", 0] }, { $ifNull: ["$$value.credit", 0] }] }] },
                        ],
                      },
                      "$$this",
                      "$$value",
                    ],
                  },
                },
              },
            },
          },
        },
      },
      { $match: { $expr: { $gte: [{ $abs: "$net" }, 0.005] } } },
      {
        $group: {
          _id: {
            bucket: "$bucket",
            counterpart: { $cond: [{ $eq: ["$bucket", "counterpart"] }, "$counterpart", null] },
            ...(byDay ? { day: "$day" } : {}),
          },
          inn: { $sum: { $cond: [{ $gt: ["$net", 0] }, "$net", 0] } },
          out: { $sum: { $cond: [{ $lt: ["$net", 0] }, { $multiply: ["$net", -1] }, 0] } },
          total: { $sum: "$net" },
        },
      },
    ],
    { allowDiskUse: true }
  );

const SAFETY_MS = 60_000;
const REFRESH_AFTER_GROUPS = 3_000;
const inflight = new Map<string, Promise<void>>();
const idAt = (ms: number) => new mongoose.Types.ObjectId(Math.floor(ms / 1000).toString(16).padStart(8, "0") + "0000000000000000");
const sigOf = (cashOids: mongoose.Types.ObjectId[]) => cashOids.map(String).sort().join(",");

const refresh = (scope: Scope, cashOids: mongoose.Types.ObjectId[]): Promise<void> => {
  const key = `${scope.adminId}|${scope.merchantId}`;
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const sig = sigOf(cashOids);
    let meta = (await CashflowRollupMetaModel.findOne(scope).lean());
    if (meta && meta.cashSig !== sig) {
      await CashflowRollupMetaModel.deleteOne(scope); // cash accounts changed: start over
      meta = null;
    }
    const upper = idAt(Date.now() - SAFETY_MS);
    if (meta && String(meta.watermark) >= String(upper)) return;
    if (!meta) await CashflowRollupModel.deleteMany(scope);
    const groups = await groupJournals(scope, cashOids, { _id: meta ? { $gt: meta.watermark, $lte: upper } : { $lte: upper } }, true);
    const docs = groups.map((g) => ({
      ...scope,
      date: g._id.day,
      bucket: g._id.bucket,
      counterpart: g._id.counterpart ?? null,
      inn: g.inn || 0,
      out: g.out || 0,
      total: g.total || 0,
    }));
    for (let i = 0; i < docs.length; i += 5000) {
      const chunk = docs.slice(i, i + 5000);
      if (!meta) await CashflowRollupModel.collection.insertMany(chunk, { ordered: false });
      else
        await CashflowRollupModel.bulkWrite(
          chunk.map((d) => ({
            updateOne: {
              filter: { ...scope, date: d.date, bucket: d.bucket, counterpart: d.counterpart },
              update: { $inc: { inn: d.inn, out: d.out, total: d.total } },
              upsert: true,
            },
          })),
          { ordered: false }
        );
    }
    await CashflowRollupMetaModel.updateOne(scope, { $set: { watermark: upper, cashSig: sig } }, { upsert: true });
  })()
    .catch((e) => log.warn("[cashflow-rollup] refresh failed:", e?.message))
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
};

export { refresh as refreshCashflow };

/** Groups for the range; falls back to the full journal pass when the rollup is not ready. */
export const cashFlowGroups = async (
  scopeFilter: Record<string, unknown>,
  cashOids: mongoose.Types.ObjectId[],
  range: { $gte?: Date; $lte?: Date } | null
): Promise<CashFlowGroup[]> => {
  const dateMatch = range ? { date: range } : {};
  const ok = (v: unknown) => v === null || v instanceof mongoose.Types.ObjectId;
  const hasScope = "adminId" in scopeFilter && "merchantId" in scopeFilter && ok(scopeFilter.adminId) && ok(scopeFilter.merchantId);
  if (!hasScope || process.env.DISABLE_ROLLUPS === "1") return groupJournals(scopeFilter as any, cashOids, dateMatch, false);
  const scope = { adminId: scopeFilter.adminId as any, merchantId: scopeFilter.merchantId as any };
  const meta = (await CashflowRollupMetaModel.findOne(scope).lean());
  if (!meta || meta.cashSig !== sigOf(cashOids)) {
    void refresh(scope, cashOids);
    return groupJournals(scope, cashOids, dateMatch, false);
  }
  const [stored, fresh] = await Promise.all([
    CashflowRollupModel.aggregate([
      { $match: { ...scope, ...dateMatch } },
      { $group: { _id: { bucket: "$bucket", counterpart: "$counterpart" }, inn: { $sum: "$inn" }, out: { $sum: "$out" }, total: { $sum: "$total" } } },
    ]),
    groupJournals(scope, cashOids, { ...dateMatch, _id: { $gt: meta.watermark } }, false),
  ]);
  if (fresh.length > REFRESH_AFTER_GROUPS) void refresh(scope, cashOids);
  void (async () => {
    // keep it moving even when traffic is low
    if (String(meta.watermark) < String(idAt(Date.now() - 10 * 60_000))) await refresh(scope, cashOids);
  })();
  const merged = new Map<string, CashFlowGroup>();
  for (const g of [...stored, ...fresh]) {
    const k = `${g._id.bucket}|${g._id.counterpart ?? ""}`;
    const row = merged.get(k) || { _id: { bucket: g._id.bucket, counterpart: g._id.counterpart ?? null }, inn: 0, out: 0, total: 0 };
    row.inn += g.inn || 0;
    row.out += g.out || 0;
    row.total += g.total || 0;
    merged.set(k, row);
  }
  return [...merged.values()];
};
