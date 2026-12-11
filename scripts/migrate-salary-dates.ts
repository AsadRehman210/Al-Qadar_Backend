/**
 * One-off migration: Salary dates (effective_from / effective_to /
 * payment_date) to midnight UTC.
 *
 * salary-service used to close the previous record with
 * moment(effective_from).subtract(1, "day") — SERVER-LOCAL midnight, so on a
 * UTC+5 server "31 Dec" was stored as 2026-12-30T19:00:00Z. New writes use
 * toCalendarDate() (midnight UTC of the calendar day); this moves existing
 * rows onto the same convention. The frontend shows them in local time.
 *
 * Usage (from Backend/):
 *   npx ts-node scripts/migrate-salary-dates.ts            # dry run, changes nothing
 *   npx ts-node scripts/migrate-salary-dates.ts --apply    # writes
 *
 * MUST run on the same machine/timezone the backend was writing from, since
 * "local midnight" is read with this process's timezone.
 */
import "../source/config/load-env";
import mongoose from "mongoose";
import { SalaryModel } from "../source/model/salary/salary-model";
import { toCalendarDate } from "../source/utility/helper/date-only";

const APPLY = process.argv.includes("--apply");
const FIELDS = ["effective_from", "effective_to", "payment_date"] as const;

const isUtcMidnight = (d: Date): boolean =>
  d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;

const main = async () => {
  const dbAddress = process.env.DB_ADDRESS || "mongodb://127.0.0.1:27017/al_qadar_erp";
  await mongoose.connect(dbAddress, { serverSelectionTimeoutMS: 30000 });
  const off = -new Date().getTimezoneOffset() / 60;
  console.log(`[migrate] timezone of this process: UTC${off >= 0 ? "+" : ""}${off}`);
  console.log(`[migrate] mode: ${APPLY ? "APPLY" : "DRY RUN"}`);

  const cursor = SalaryModel.find({}).select("_id employeeId " + FIELDS.join(" ")).lean().cursor();
  let scanned = 0;
  let changedRows = 0;
  for await (const rec of cursor as AsyncIterable<any>) {
    scanned += 1;
    const set: Record<string, Date> = {};
    for (const f of FIELDS) {
      if (!rec[f]) continue;
      const cur = new Date(rec[f]);
      if (isUtcMidnight(cur)) continue;
      set[f] = toCalendarDate(cur);
    }
    if (!Object.keys(set).length) continue;
    changedRows += 1;
    console.log(
      `  ${rec._id} emp=${rec.employeeId} ` +
        Object.entries(set).map(([f, v]) => `${f}: ${new Date(rec[f]).toISOString()} -> ${v.toISOString()}`).join(", ")
    );
    if (APPLY) await SalaryModel.collection.updateOne({ _id: rec._id }, { $set: set });
  }
  console.log(`[migrate] scanned ${scanned}, ${changedRows} row(s) ${APPLY ? "updated" : "would change"}`);
  await mongoose.disconnect();
};

main().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
