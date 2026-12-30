import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { idOf, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const hours = (start: string, end: string) => DAYS.map((day) => ({ day, isWorking: true, start, end }));

describe("attendance machine import", () => {
  it("previews without writing, then records first and last punch and keeps hand entries", async () => {
    const owner = await newTenant();
    const worker = await newEmployee(owner);
    await owner.ok("PUT", `/employee/${worker}`, { weekly_schedule: hours("09:00", "17:00"), biometricId: "7" });
    await owner.ok("POST", "/attendance", { employeeId: worker, date: daysAgo(3), checkIn: "10:00", checkOut: "17:00" });
    const at = (d: number, time: string) => ({ code: "7", date: daysAgo(d), time });
    const rows = [at(3, "09:00"), at(3, "17:00"), at(2, "09:02"), at(2, "09:03"), at(1, "17:10"), at(1, "08:55"), at(1, "12:00"), { code: "99", date: daysAgo(1), time: "09:00" }];

    const preview = await owner.ok("POST", "/attendance/import", { rows, preview: true });
    assert.deepEqual([preview.totals.new, preview.totals.skipped, preview.totals.incomplete], [2, 1, 1]);
    assert.deepEqual(preview.unknown, [{ code: "99", punches: 1 }]);
    assert.equal(preview.days[0].reason, "entered_by_hand");
    const listed = async () => (await owner.ok("GET", `/attendance?limit=50`)) as any[];
    assert.equal((await listed()).length, 1);

    await owner.ok("POST", "/attendance/import", { rows, preview: false });
    const saved = await listed();
    const on = (d: number) => saved.find((r) => String(r.date).startsWith(daysAgo(d)));
    assert.deepEqual([on(1).checkIn, on(1).checkOut, on(1).status], ["08:55", "17:10", "Present"]);
    assert.equal(on(2).status, "Incomplete");
    assert.equal(on(3).checkIn, "10:00");

    // A later file completes the day; repeating it changes nothing.
    const more = [at(2, "17:00")];
    assert.equal((await owner.ok("POST", "/attendance/import", { rows: more, preview: false })).totals.update, 1);
    assert.equal((await owner.ok("POST", "/attendance/import", { rows: more, preview: false })).totals.unchanged, 1);
    assert.equal((await owner.ok("POST", "/attendance/import", { rows, preview: false, replace: true })).totals.update, 1);
  });

  it("gives a night shift its morning punch, and refuses a shared machine ID", async () => {
    const owner = await newTenant();
    const other = await newEmployee(owner);
    // Night hours from the joining date: a later change would only apply from that day.
    const department = await owner.ok("POST", "/department", { name: "Night", code: "NGT" });
    const designation = await owner.ok("POST", "/designation", { level: "Staff", grade: "G-1", title: "Guard", departmentId: idOf(department) });
    await owner.ok("POST", "/employee", {
      first_name: "Guard",
      departmentId: idOf(department),
      designationId: idOf(designation),
      joining_date: daysAgo(200),
      weekly_schedule: hours("22:00", "06:00"),
      biometricId: "12",
    });
    await owner.refused("PUT", `/employee/${other}`, { biometricId: "12" }, /already used/);

    const rows = [
      { code: "12", date: daysAgo(2), time: "21:50" },
      { code: "12", date: daysAgo(1), time: "06:05" },
    ];
    const result = await owner.ok("POST", "/attendance/import", { rows, preview: false });
    assert.deepEqual(result.days.map((d: any) => [d.date, d.checkIn, d.checkOut]), [[daysAgo(2), "21:50", "06:05"]]);
  });
});
