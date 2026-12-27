import assert from "node:assert/strict";
import mongoose from "mongoose";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";
import { DB_ADDRESS } from "./helpers/server";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const week = (start: string, end: string) => DAYS.map((day) => ({ day, isWorking: true, start, end }));
const today = () => new Date().toISOString().slice(0, 10);
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);

// What waiting a day would do: the API never lets rules start today.
const startNow = async (policyId: string) => {
  const db = await mongoose.createConnection(DB_ADDRESS).asPromise();
  await db.collection("attendance_policy").updateOne({ _id: new mongoose.Types.ObjectId(policyId) }, { $set: { implementedDate: new Date(today()) } });
  await db.close();
};

describe("attendance groups", () => {
  let owner: Client;
  let worker: string;
  let clerk: string;
  let factory: string;

  before(async () => {
    owner = await newTenant();
    worker = await newEmployee(owner);
    clerk = await newEmployee(owner);
    await owner.ok("POST", "/attendance-policy", { name: "Office", implementedDate: "2020-01-01", rules: { lateGraceMinutes: 30 } });
    factory = idOf(await owner.ok("POST", "/attendance-group", { name: "Factory", weeklySchedule: week("07:00", "15:00") }));
  });

  const mark = (employeeId: string, checkIn: string) =>
    owner.ok("POST", "/attendance", { employeeId, date: today(), status: "Present", checkIn, overwrite: true });

  it("gives members the group's hours and leaves others alone", async () => {
    const result = await owner.ok("POST", `/attendance-group/${factory}/members`, { employeeIds: [worker] });
    assert.equal(result.moved, 1);
    const moved = await owner.ok("GET", `/employee/${worker}`);
    assert.equal(moved.weekly_schedule[0].start, "07:00");
    assert.equal((await owner.ok("GET", `/employee/${clerk}`)).weekly_schedule[1].start, "09:00");
  });

  it("uses the default rules until the group has its own", async () => {
    assert.equal((await mark(worker, "07:40")).lateMinutes, 10);
  });

  it("uses the group's own rules for its members only", async () => {
    const rules = { name: "Factory rules", groupId: factory, rules: { lateGraceMinutes: 5, deductionPerMinute: 10 } };
    await owner.refused("POST", "/attendance-policy", { ...rules, implementedDate: today() }, /tomorrow/i);
    const made = await owner.ok("POST", "/attendance-policy", { ...rules, implementedDate: tomorrow() });
    assert.equal((await mark(worker, "07:40")).lateMinutes, 10, "the default rules hold until the group's own begin");
    await startNow(idOf(made));
    assert.equal((await mark(worker, "07:40")).lateMinutes, 35);
    const current = await owner.ok("GET", "/attendance-policy/current");
    assert.equal(current.name, "Office", "a group's policy does not replace the default");
    assert.equal(current.endDate, null);
    assert.equal((await owner.ok("GET", `/attendance-policy/current?groupId=${factory}`)).name, "Factory rules");
  });

  it("does not overwrite hours set by hand, until asked to", async () => {
    await owner.ok("PUT", `/employee/${worker}`, { weekly_schedule: week("10:00", "18:00") });
    await owner.ok("PUT", `/attendance-group/${factory}`, { weeklySchedule: week("06:00", "14:00") });
    assert.equal((await owner.ok("GET", `/employee/${worker}`)).weekly_schedule[0].start, "10:00");
    await owner.ok("PUT", `/attendance-group/member/${worker}`, { ownSchedule: false });
    assert.equal((await owner.ok("GET", `/employee/${worker}`)).weekly_schedule[0].start, "06:00");
  });

  it("lists groups with their member counts and refuses a repeated name", async () => {
    const groups = await owner.ok("GET", "/attendance-group");
    assert.deepEqual(groups.map((g: any) => [g.name, g.memberCount]), [[null, 1], ["Factory", 1]]);
    await owner.refused("POST", "/attendance-group", { name: "factory" }, /already exists/);
  });

  it("deducts salary by each employee's own group rules", async () => {
    const month = today().slice(0, 7);
    await owner.ok("PUT", `/employee/${clerk}`, { weekly_schedule: week("06:00", "14:00") });
    for (const employeeId of [worker, clerk]) {
      await owner.ok("POST", "/salary", { employeeId, basic_salary: 30000, effective_from: `${month}-01` });
      await mark(employeeId, "06:50");
    }
    const run = await owner.ok("POST", "/payroll-run", { month, employeeIds: [worker, clerk] });
    const lineOf = (id: string) => run.employees.find((l: any) => String(l.employeeId) === id);
    assert.equal(lineOf(worker).lateDeduction, 450, "45 minutes at the factory rate");
    assert.equal(lineOf(clerk).lateDeduction, 0, "the default rules fine nothing");
  });

  it("keeps another company out", async () => {
    const stranger = await newTenant();
    await stranger.refused("GET", `/attendance-group/${factory}/members`, undefined, /not found/i);
  });
});
