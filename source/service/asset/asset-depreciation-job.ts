import { runInTransaction, inTransaction } from "../../utility/helper/transaction";
import { Job } from "agenda";
import { agenda } from "../../config/agenda";
import { AssetModel } from "../../model/asset/asset-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { createJournalEntry } from "../finance/journal-service";
import {
  ensureDepreciationExpense,
  ensureAccumulatedDepreciation,
} from "../../utility/helper/finance-accounts";
import {
  computeMonthDepreciation,
  formatDateOnlySafe,
  previousYearMonth,
  round2,
  toUtcDateOnly,
} from "../../utility/helper/asset-depreciation";

export type AutoDepRunResult = {
  yearMonth: string;
  scanned: number;
  posted: number;
  skipped: number;
  failed: number;
  errors: { assetId: string; assetTag?: string; message: string }[];
};

const resolveActor = (asset: {
  createdBy?: unknown;
  adminId?: unknown;
  merchantId?: unknown;
}): string => {
  const id = asset.createdBy || asset.adminId || asset.merchantId;
  if (!id) {
    throw new Error("Asset has no createdBy/adminId/merchantId for journal actor");
  }
  return String(id);
};

/**
 * Depreciate one asset for one YYYY-MM. Runs inside runInTransaction; without
 * a replica set it falls back to the old claim + manual revert.
 */
const depreciateOne = async (asset: any, yearMonth: string): Promise<"posted" | "skipped"> => {
  const previousMonth = asset.lastDepreciationMonth || null;
  const calc = computeMonthDepreciation(asset as any, yearMonth);
  if (calc.skip || !calc.amount || !calc.periodEnd || !calc.periodStart) return "skipped";

  // Claim the month so concurrent workers cannot double-post.
  const claimed = await AssetModel.findOneAndUpdate(
    {
      _id: asset._id,
      status: { $ne: "Disposed" },
      $or: [{ lastDepreciationMonth: { $ne: yearMonth } }, { lastDepreciationMonth: null }],
    },
    { $set: { lastDepreciationMonth: yearMonth } },
    { new: true }
  );
  if (!claimed) return "skipped";

  // In a transaction a rollback undoes the claim; otherwise undo it by hand.
  const releaseClaim = async () => {
    if (inTransaction()) return;
    await AssetModel.updateOne({ _id: asset._id }, { $set: { lastDepreciationMonth: previousMonth } });
  };

  try {
    const scope: TenantScope = {
      adminId: claimed.adminId ? String(claimed.adminId) : null,
      merchantId: claimed.merchantId ? String(claimed.merchantId) : null,
    };
    const actor = resolveActor(claimed);
    const depExpense = await ensureDepreciationExpense(scope, actor);
    const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);

    const bookBefore = round2(claimed.currentValue || 0);
    const salvage = round2(claimed.salvageValue || 0);
    let amount = round2(calc.amount);
    if (bookBefore - amount < salvage) {
      amount = round2(bookBefore - salvage);
    }
    if (amount < 0.01) {
      await releaseClaim();
      return "skipped";
    }
    const bookAfter = round2(Math.max(salvage, bookBefore - amount));

    const journal = await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: calc.periodEnd,
      memo: `Auto depreciation ${claimed.assetTag} — ${yearMonth} (${calc.days}d)`,
      lines: [
        { accountId: String(depExpense._id), debit: amount, credit: 0 },
        { accountId: String(accumulatedDep._id), debit: 0, credit: amount },
      ],
    });

    const startStr = formatDateOnlySafe(calc.periodStart);
    const endStr = formatDateOnlySafe(calc.periodEnd);
    claimed.currentValue = bookAfter;
    claimed.postedDepreciationAmount = round2((claimed.postedDepreciationAmount || 0) + amount);
    claimed.lastDepreciationMonth = yearMonth;
    claimed.lastDepreciationThrough = calc.periodEnd as any;
    claimed.valuationHistory = [
      {
        type: "depreciation",
        amount,
        date: calc.periodEnd,
        bookValueBefore: bookBefore,
        bookValueAfter: bookAfter,
        notes: `Auto month-end depreciation (IAS 16 daily pro-rata). ${startStr} to ${endStr} (${calc.days} day(s)); daily ≈ ${calc.dailyRate}.`,
        journalEntryId: journal._id as any,
        createdBy: actor as any,
      },
      ...(claimed.valuationHistory || []),
    ] as any;
    await claimed.save();
    return "posted";
  } catch (inner: any) {
    await releaseClaim();
    throw inner;
  }
};

/**
 * Post IAS 16 daily pro-rata depreciation for every eligible asset for one YYYY-MM.
 * Idempotent per asset: each asset is claimed, journaled and updated in one transaction.
 */
export const runAutoDepreciationForMonth = async (
  yearMonth: string
): Promise<AutoDepRunResult> => {
  const result: AutoDepRunResult = {
    yearMonth,
    scanned: 0,
    posted: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };

  const cursor = AssetModel.find({
    status: { $ne: "Disposed" },
    $or: [{ lastDepreciationMonth: { $ne: yearMonth } }, { lastDepreciationMonth: null }],
  }).cursor();

  for await (const asset of cursor) {
    result.scanned += 1;
    try {
      // One asset = one transaction: claim + journal + asset update commit
      // together, so a journal can never be posted without its asset update
      // (which would let the next run post the same month again).
      const outcome = await runInTransaction(() => depreciateOne(asset, yearMonth), {
        abortIf: (r) => r === "skipped",
      });
      if (outcome === "posted") result.posted += 1;
      else result.skipped += 1;
    } catch (err: any) {
      result.failed += 1;
      result.errors.push({
        assetId: String(asset._id),
        assetTag: (asset as any).assetTag,
        message: err?.message || String(err),
      });
      console.error(
        `[asset-dep] failed asset ${asset._id} (${(asset as any).assetTag}):`,
        err?.message || err
      );
    }
  }

  console.log(
    `[asset-dep] ${yearMonth}: scanned=${result.scanned} posted=${result.posted} skipped=${result.skipped} failed=${result.failed}`
  );
  return result;
};

/**
 * Agenda: 00:05 UTC on the 1st of each month → post the previous calendar month
 * (equivalent to “month-end midnight” once the month has closed).
 * Optional job data: { yearMonth: "YYYY-MM" } for catch-up / tests.
 */
export const registerAssetDepreciationJobs = (): void => {
  agenda.define("asset-auto-depreciation-monthly", async (job: Job) => {
    const data = (job.attrs.data || {}) as { yearMonth?: string };
    const yearMonth = data.yearMonth || previousYearMonth(new Date());
    await runAutoDepreciationForMonth(yearMonth);
  });

  void agenda
    .every("5 0 1 * *", "asset-auto-depreciation-monthly", {}, { timezone: "UTC" })
    .then(() => {
      console.log(
        "[agenda] scheduled asset-auto-depreciation-monthly (00:05 UTC on day 1 → previous month)"
      );
    })
    .catch((err) => {
      console.error("[agenda] failed to schedule asset-auto-depreciation-monthly:", err);
    });
};

export const runAutoDepreciationNow = async (yearMonth?: string): Promise<AutoDepRunResult> => {
  const ym = yearMonth || previousYearMonth(toUtcDateOnly(new Date()));
  return runAutoDepreciationForMonth(ym);
};
