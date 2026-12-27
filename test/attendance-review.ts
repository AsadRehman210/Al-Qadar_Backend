import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

describe("attendance review before salary", () => {
  it("lists what is missing, incomplete and waiting, for days that are over", async () => {
    const owner = await newTenant();
    const worker = await newEmployee(owner);
    const weekly_schedule = DAYS.map((day) => ({ day, isWorking: true, start: "09:00", end: "17:00" }));
    await owner.ok("PUT", `/employee/${worker}`, { weekly_schedule });

    // Last month is complete whatever today is.
    const end = new Date();
    end.setUTCDate(0);
    const month = end.toISOString().slice(0, 7);
    const day = (n: number) => `${month}-${String(n).padStart(2, "0")}`;

    const before = (await owner.ok("GET", `/attendance/review?month=${month}`)).rows[0];
    await owner.ok("POST", "/attendance", { employeeId: worker, date: day(1), checkIn: "09:00" });
    await owner.ok("POST", "/attendance", { employeeId: worker, date: day(2), checkIn: "09:00", checkOut: "17:00" });
    await owner.ok("POST", "/attendance-policy", { name: "Open", implementedDate: daysAgo(90), rules: { requestBackDays: 31 } });
    await owner.ok("POST", "/attendance-request", { employeeId: worker, date: end.toISOString().slice(0, 10), checkIn: "09:00", reason: "Forgot" });

    const review = await owner.ok("GET", `/attendance/review?month=${month}`);
    const row = review.rows.find((r: any) => r.employeeId === worker);
    assert.deepEqual(row.incomplete.map((x: any) => x.date), [day(1)]);
    assert.equal(before.noRecord.length - row.noRecord.length, 2);
    assert.equal(row.pendingRequests.length, 1);
    assert.equal(review.totals.incomplete, 1);
    await owner.refused("GET", "/attendance/review?month=soon", undefined, /Choose a month/);

    const stranger = await newTenant();
    assert.equal((await stranger.ok("GET", `/attendance/review?month=${month}`)).rows.length, 0);
  });
});
