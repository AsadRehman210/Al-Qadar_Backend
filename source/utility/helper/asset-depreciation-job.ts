import { agenda } from "../../config/agenda";
import { postMonthlyDepreciationForAllTenants } from "../../service/asset/asset-service";

// Daily 02:00 Asia/Riyadh. The job is idempotent (already-posted months
// are skipped), so running every night is safer than "1st of the month
// only" — if the server was down on the 1st, the next night still posts.
//
// Per-asset eligibility is NOT "exactly 30 days after create". First
// journal is the calendar month AFTER purchaseDate (buy 10 Mar → April
// is the first month). See postMonthlyDepreciation in asset-service.ts.
const JOB_NAME = "post-asset-depreciation";

const registerDepreciationJob = (): void => {
  agenda.define(JOB_NAME, async () => {
    const result = await postMonthlyDepreciationForAllTenants();
    console.log(
      `[agenda] ${JOB_NAME}: tenants=${result.tenants} assets=${result.postedCount} amount=${result.totalAmount}`
    );
  });
};

const scheduleDepreciationJob = async (): Promise<void> => {
  await agenda.every("0 2 * * *", JOB_NAME, {}, { timezone: "Asia/Riyadh", skipImmediate: true });
};

export { registerDepreciationJob, scheduleDepreciationJob };
