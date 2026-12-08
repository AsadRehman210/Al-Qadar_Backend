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
 * Post IAS 16 daily pro-rata depreciation for every eligible asset for one YYYY-MM.
 * Idempotent per asset via lastDepreciationMonth claim + revert on failure.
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
    const previousMonth = asset.lastDepreciationMonth || null;

    try {
      const calc = computeMonthDepreciation(asset as any, yearMonth);
      if (calc.skip || !calc.amount || !calc.periodEnd || !calc.periodStart) {
        result.skipped += 1;
        continue;
      }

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
      if (!claimed) {
        result.skipped += 1;
        continue;
      }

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
          await AssetModel.updateOne(
            { _id: claimed._id },
            { $set: { lastDepreciationMonth: previousMonth } }
          );
          result.skipped += 1;
          continue;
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
        result.posted += 1;
      } catch (inner: any) {
        await AssetModel.updateOne(
          { _id: asset._id },
          { $set: { lastDepreciationMonth: previousMonth } }
        );
        throw inner;
      }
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
