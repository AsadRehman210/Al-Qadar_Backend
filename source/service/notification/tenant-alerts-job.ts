import { log } from "../../utility/helper/logger";
import { Job } from "agenda";
import { agenda } from "../../config/agenda";
import { runAlertsForAllTenants } from "./tenant-alerts-service";

// Daily at 03:00 UTC (06:00 Riyadh): Settings → Notifications alerts for every
// tenant. Re-running the same day is harmless (one row per type per day).
export const registerTenantAlertsJob = (): void => {
  agenda.define("tenant-alerts-daily", async (_job: Job) => {
    await runAlertsForAllTenants(new Date());
  });
  void agenda
    .every("0 3 * * *", "tenant-alerts-daily", {}, { timezone: "UTC" })
    .then(() => log.info("[agenda] scheduled tenant-alerts-daily (03:00 UTC)"))
    .catch((err) => log.error("[agenda] failed to schedule tenant-alerts-daily:", err));
};
