import mongoose from "mongoose";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { LedgerRollupModel, LedgerRollupMetaModel } from "../../model/finance/ledger-rollup-model";

/**
 * Fast balances from the ledger.
 *
 * ledger_line is append-only. A per-tenant "rollup" holds daily totals of every
 * line up to a watermark (an ObjectId); a read adds the few lines newer than
 * the watermark straight from ledger_line, so the answer is always exact and
 * never waits for a refresh. The rollup is extended in the background once
 * enough new lines pile up. The watermark trails "now" by a minute so a line
 * from a transaction that was still committing is never skipped.
 *
 * Returns null (caller keeps its old full-scan path) when the filter is not a
 * single tenant, or the tenant's rollup has not been built yet (the build is
 * started in the background).
 */

type Scope = { adminId: mongoose.Types.ObjectId | null; merchantId: mongoose.Types.ObjectId | null };
export type Closing = "exclude" | "include" | "only";
export interface RollupQuery {
  from?: Date; // inclusive
  to?: Date; // inclusive
  before?: Date; // exclusive upper bound (opening balances)
  accountIds?: mongoose.Types.ObjectId[];
  closing?: Closing;
  groupBy: "account" | "month" | "accountMonth" | "none";
}
export interface RollupRow {
  accountId?: mongoose.Types.ObjectId;
  month?: string;
  debit: number;
  credit: number;
}

const SAFETY_MS = 60_000;
const REFRESH_AFTER_LINES = 2_000;
const inflight = new Map<string, Promise<void>>();

const toScope = (scopeFilter: Record<string, unknown>): Scope | null => {
  if (!("adminId" in scopeFilter) || !("merchantId" in scopeFilter)) return null;
  const a = scopeFilter.adminId;
  const m = scopeFilter.merchantId;
  const ok = (v: unknown) => v === null || v instanceof mongoose.Types.ObjectId;
  if (!ok(a) || !ok(m)) return null;
  return { adminId: a as any, merchantId: m as any };
};
const keyOf = (s: Scope) => `${s.adminId ?? "null"}|${s.merchantId ?? "null"}`;
const idAt = (ms: number) => new mongoose.Types.ObjectId(Math.floor(ms / 1000).toString(16).padStart(8, "0") + "0000000000000000");

const refresh = (scope: Scope): Promise<void> => {
  const key = keyOf(scope);
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const meta = (await LedgerRollupMetaModel.findOne(scope).lean()) as any;
    const upper = idAt(Date.now() - SAFETY_MS);
    if (meta && String(meta.watermark) >= String(upper)) return;
    const first = !meta;
    if (first) await LedgerRollupModel.deleteMany(scope); // a half-built attempt must not be doubled
    const match: Record<string, unknown> = { ...scope, _id: meta ? { $gt: meta.watermark, $lte: upper } : { $lte: upper } };
    const grouped = await LedgerLineModel.aggregate(
      [
        { $match: match },
        {
          $group: {
            _id: { a: "$accountId", d: { $dateTrunc: { date: "$date", unit: "day" } }, c: { $ifNull: ["$isClosing", false] } },
            debit: { $sum: "$debit" },
            credit: { $sum: "$credit" },
            lines: { $sum: 1 },
          },
        },
      ],
      { allowDiskUse: true }
    );
    for (let i = 0; i < grouped.length; i += 5000) {
      await LedgerRollupModel.bulkWrite(
        grouped.slice(i, i + 5000).map((g) => ({
          updateOne: {
            filter: { ...scope, accountId: g._id.a, date: g._id.d, isClosing: Boolean(g._id.c) },
            update: { $inc: { debit: g.debit || 0, credit: g.credit || 0, lines: g.lines } },
            upsert: true,
          },
        })),
        { ordered: false }
      );
    }
    await LedgerRollupMetaModel.updateOne(scope, { $set: { watermark: upper, refreshedAt: new Date() } }, { upsert: true });
  })()
    .catch((e) => console.warn("[rollup] refresh failed:", e?.message))
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
};

const closingMatch = (closing: Closing) =>
  closing === "exclude" ? { isClosing: { $ne: true } } : closing === "only" ? { isClosing: true } : {};

const groupId = (groupBy: RollupQuery["groupBy"]) =>
  groupBy === "account"
    ? { a: "$accountId" }
    : groupBy === "month"
      ? { m: { $dateToString: { format: "%Y-%m", date: "$date" } } }
      : groupBy === "accountMonth"
        ? { a: "$accountId", m: { $dateToString: { format: "%Y-%m", date: "$date" } } }
        : null;

const rollupSums = async (scopeFilter: Record<string, unknown>, q: RollupQuery): Promise<RollupRow[] | null> => {
  const scope = toScope(scopeFilter);
  if (!scope || process.env.DISABLE_ROLLUPS === "1") return null; // kill switch: full scans
  const meta = (await LedgerRollupMetaModel.findOne(scope).lean()) as any;
  if (!meta) {
    void refresh(scope); // build in the background; this call keeps the old path
    return null;
  }
  const date: Record<string, Date> = {};
  if (q.from) date.$gte = q.from;
  if (q.to) date.$lte = q.to;
  if (q.before) date.$lt = q.before;
  const common = {
    ...(Object.keys(date).length ? { date } : {}),
    ...(q.accountIds ? { accountId: { $in: q.accountIds } } : {}),
    ...closingMatch(q.closing || "exclude"),
  };
  const gid = groupId(q.groupBy);
  const group = { $group: { _id: gid, debit: { $sum: "$debit" }, credit: { $sum: "$credit" }, n: { $sum: { $ifNull: ["$lines", 1] } } } };
  const [summary, fresh] = await Promise.all([
    LedgerRollupModel.aggregate([{ $match: { ...scope, ...common } }, group]),
    LedgerLineModel.aggregate([{ $match: { ...scope, _id: { $gt: meta.watermark }, ...common } }, group]),
  ]);
  const newLines = fresh.reduce((s, r) => s + (r.n || 0), 0);
  if (newLines > REFRESH_AFTER_LINES) void refresh(scope);

  const merged = new Map<string, RollupRow>();
  for (const r of [...summary, ...fresh]) {
    const id = (r._id || {}) as { a?: mongoose.Types.ObjectId; m?: string };
    const k = `${id.a ?? ""}|${id.m ?? ""}`;
    const row = merged.get(k) || { accountId: id.a, month: id.m, debit: 0, credit: 0 };
    row.debit += r.debit || 0;
    row.credit += r.credit || 0;
    merged.set(k, row);
  }
  return [...merged.values()];
};

/** Build/extend the rollup of every tenant that has ledger lines (startup, in the background). */
const warmAllRollups = async (): Promise<void> => {
  if (process.env.DISABLE_ROLLUPS === "1") return; // kill switch: leave the summaries alone
  const tenants = await LedgerLineModel.aggregate([{ $group: { _id: { adminId: "$adminId", merchantId: "$merchantId" } } }]);
  for (const t of tenants) await refresh({ adminId: t._id.adminId ?? null, merchantId: t._id.merchantId ?? null });
};

export { rollupSums, refresh as refreshRollup, warmAllRollups };
