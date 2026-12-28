import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const today = () => new Date().toISOString().slice(0, 10);

describe("attendance status is derived", () => {
  let owner: Client;
  let worker: string;

  before(async () => {
    owner = await newTenant();
    worker = await newEmployee(owner);
    const weekly_schedule = DAYS.map((day) => ({ day, isWorking: true, start: "09:00", end: "17:00" }));
    await owner.ok("PUT", `/employee/${worker}`, { weekly_schedule });
    await owner.ok("POST", "/attendance-policy", {
      name: "Hours",
      implementedDate: "2020-01-01",
      rules: { halfDayBelowHours: 6, absentBelowHours: 2, deductionPerMinute: 10 },
    });
  });

  const mark = (body: Record<string, unknown>) =>
    owner.ok("POST", "/attendance", { employeeId: worker, date: today(), overwrite: true, ...body });

  it("follows from the times", async () => {
    assert.equal((await mark({ checkIn: "09:00", checkOut: "17:00" })).status, "Present");
    assert.equal((await mark({ checkIn: "09:00", checkOut: "13:00" })).status, "Half-day");
    assert.equal((await mark({ checkIn: "09:00", checkOut: "10:00" })).status, "Absent");
    assert.equal((await mark({ checkIn: "09:00" })).status, "Incomplete");
    assert.equal((await mark({})).status, "Absent");
    assert.equal((await mark({ onDuty: true })).status, "On duty");
  });

  it("ignores a status sent by hand", async () => {
    assert.equal((await mark({ status: "Present" })).status, "Absent");
    assert.equal((await mark({ status: "Holiday", checkIn: "09:00", checkOut: "17:00" })).status, "Present");
  });

  it("is worked out again only when the times change", async () => {
    const id = idOf(await mark({ checkIn: "09:00" }));
    assert.equal((await owner.ok("PUT", `/attendance/${id}`, { notes: "forgot to check out" })).status, "Incomplete");
    assert.equal((await owner.ok("PUT", `/attendance/${id}`, { checkOut: "17:00" })).status, "Present");
  });

  it("does not deduct an incomplete day, but still charges a known late arrival", async () => {
    const month = today().slice(0, 7);
    const other = await newEmployee(owner);
    const week = DAYS.map((day) => ({ day, isWorking: true, start: "09:00", end: "17:00" }));
    await owner.ok("PUT", `/employee/${other}`, { weekly_schedule: week });
    for (const employeeId of [worker, other]) {
      await owner.ok("POST", "/salary", { employeeId, basic_salary: 30000, effective_from: `${month}-01` });
    }
    await mark({});
    await mark({ employeeId: other, checkIn: "09:20" });
    const run = await owner.ok("POST", "/payroll-run", { month, employeeIds: [worker, other] });
    const lineOf = (id: string) => run.employees.find((l: any) => String(l.employeeId) === id);
    assert.equal(lineOf(worker).absentDays - lineOf(other).absentDays, 1);
    assert.equal(lineOf(other).lateDeduction, 200);
  });

  it("refuses hour limits that make no sense", async () => {
    await owner.refused("POST", "/attendance-policy", { name: "Bad", implementedDate: today(), rules: { halfDayBelowHours: 2, absentBelowHours: 6 } }, /hour limits/);
  });
});

describe("days nothing was recorded for", () => {
  it("are listed as absent, except marked days and today", async () => {
    const owner = await newTenant();
    const worker = await newEmployee(owner);
    const weekly_schedule = DAYS.map((day) => ({ day, isWorking: true, start: "09:00", end: "17:00" }));
    await owner.ok("PUT", `/employee/${worker}`, { weekly_schedule });
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const dayBefore = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    await owner.ok("POST", "/attendance", { employeeId: worker, date: yesterday, checkIn: "09:00", checkOut: "17:00" });
    const days = await owner.ok("GET", `/attendance/unmarked/${worker}?year=${dayBefore.slice(0, 4)}`);
    const weekAgo = new Date(Date.now() - 8 * 86400000).toISOString().slice(0, 10);
    assert.ok(days.filter((d: string) => d >= weekAgo).length >= 3, "the past week's working days");
    assert.ok(!days.includes(yesterday));
    assert.ok(!days.includes(today()));
  });
});
