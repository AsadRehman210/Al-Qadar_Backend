/**
 * One-off migration for the attendance timezone fix (HR audit A8).
 *
 * Attendance.date used to be stored as SERVER-LOCAL midnight
 * (moment(date).startOf("day")), e.g. 1 Dec on a UTC+5 server was saved as
 * 2026-11-30T19:00:00Z — so payroll's UTC month window counted it in
 * November. New writes go through toCalendarDate() (UTC midnight of the
 * calendar day). This script moves existing records onto the same
 * convention.
 *
 * Usage (from Backend/):
 *   npx ts-node scripts/migrate-attendance-dates.ts            # dry run, changes nothing
 *   npx ts-node scripts/migrate-attendance-dates.ts --apply    # writes
 *
 * MUST run on the same machine/timezone the backend was writing from, since
 * "local midnight" is read with this process's timezone.
 * A record whose corrected date collides with an existing record for the
 * same employee/day (unique index) is reported and left untouched.
 */
import "../source/config/load-env";
import mongoose from "mongoose";
import { AttendanceModel } from "../source/model/attendance/attendance-model";
import { toCalendarDate } from "../source/utility/helper/date-only";

const APPLY = process.argv.includes("--apply");

const isUtcMidnight = (d: Date): boolean =>
  d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;

const main = async () => {
  const dbAddress = process.env.DB_ADDRESS || "mongodb://127.0.0.1:27017/al_qadar_erp";
  await mongoose.connect(dbAddress, { serverSelectionTimeoutMS: 30000 });
  console.log(`[migrate] timezone offset of this process: UTC${-new Date().getTimezoneOffset() / 60 >= 0 ? "+" : ""}${-new Date().getTimezoneOffset() / 60}`);
  console.log(`[migrate] mode: ${APPLY ? "APPLY" : "DRY RUN"}`);

  const cursor = AttendanceModel.find({}).select("_id employeeId adminId merchantId date").lean().cursor();
  let scanned = 0;
  let alreadyOk = 0;
  let moved = 0;
  const collisions: string[] = [];

  for await (const rec of cursor as AsyncIterable<any>) {
    scanned += 1;
    if (!rec.date) continue;
    const current = new Date(rec.date);
    if (isUtcMidnight(current)) {
      alreadyOk += 1;
      continue;
    }
    const target = toCalendarDate(current);
    const clash = await AttendanceModel.findOne({
      _id: { $ne: rec._id },
      employeeId: rec.employeeId,
      adminId: rec.adminId ?? null,
      merchantId: rec.merchantId ?? null,
      date: target,
    })
      .select("_id")
      .lean();
    if (clash) {
      collisions.push(`${rec._id} (employee ${rec.employeeId}) ${current.toISOString()} -> ${target.toISOString()} clashes with ${clash._id}`);
      continue;
    }
    if (APPLY) {
      await AttendanceModel.updateOne({ _id: rec._id }, { $set: { date: target } }, { timestamps: false });
    }
    moved += 1;
  }

  console.log(`[migrate] scanned: ${scanned}, already UTC-midnight: ${alreadyOk}, ${APPLY ? "moved" : "would move"}: ${moved}, collisions: ${collisions.length}`);
  collisions.slice(0, 50).forEach((c) => console.log(`  collision: ${c}`));
  if (collisions.length > 50) console.log(`  ... ${collisions.length - 50} more`);
  await mongoose.disconnect();
};

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
