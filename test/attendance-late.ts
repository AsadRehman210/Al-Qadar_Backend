import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const end = new Date();
end.setUTCDate(0);
const month = end.toISOString().slice(0, 7);
const day = (n: number) => `${month}-${String(n).padStart(2, "0")}`;

let n = 0;
const employeeOn = async (owner: Client, basic = 30000): Promise<string> => {
  n += 1;
  const department = await owner.ok("POST", "/department", { name: `Late ${n}`, code: `LT-${n}` });
  const designation = await owner.ok("POST", "/designation", { level: "Staff", grade: "G-1", title: `Late clerk ${n}`, departmentId: idOf(department) });
  const id = idOf(
    await owner.ok("POST", "/employee", {
      first_name: `Late ${n}`,
      departmentId: idOf(department),
      designationId: idOf(designation),
      joining_date: daysAgo(300),
      weekly_schedule: DAYS.map((d) => ({ day: d, isWorking: true, start: "09:00", end: "17:00" })),
    })
  );
  await owner.ok("POST", "/salary", { employeeId: id, basic_salary: basic, effective_from: `${month}-01` });
  return id;
};

const policy = (owner: Client, rules: Record<string, unknown>) =>
  owner.ok("POST", "/attendance-policy", { name: "Late rules", implementedDate: daysAgo(120), rules: { lateGraceMinutes: 10, earlyGraceMinutes: 5, ...rules } });

// 20 late + nothing (within grace) + 25 early + 30 late on a day with no check-out = 75.
const mark = async (owner: Client, employeeId: string, approved = false) => {
  for (const [d, checkIn, checkOut] of [[1, "09:30", "17:00"], [2, "09:05", "17:00"], [3, "09:00", "16:30"], [4, "09:40", null]] as const) {
    await owner.ok("POST", "/attendance", { employeeId, date: day(d), checkIn, checkOut, lateApproved: approved, earlyApproved: approved });
  }
};

const lineOf = async (owner: Client, employeeId: string) => {
  const run = await owner.ok("POST", "/payroll-run", { month, employeeIds: [employeeId] });
  return run.employees[0];
};

const run = async (rules: Record<string, unknown>, approved = false) => {
  const owner = await newTenant();
  await policy(owner, rules);
  const id = await employeeOn(owner);
  await mark(owner, id, approved);
  const line = await lineOf(owner, id);
  return [line.lateMinutes, line.lateDeduction];
};

describe("late and early minutes in salary", () => {
  it("charges each minute beyond grace at the policy's rate", async () => {
    assert.deepEqual(await run({ deductionPerMinute: 10 }), [75, 750]);
    assert.deepEqual(await run({ deductionPerMinute: 0.5 }), [75, 37.5]);
  });
  it("prices a minute from each employee's own basic", async () => {
    // 75 minutes of an 8-hour duty, 30 salary days.
    const owner = await newTenant();
    await policy(owner, { deductionMode: "salary", deductionPerMinute: 10 });
    for (const [basic, expected] of [[30000, 156.25], [60000, 312.5]] as const) {
      const id = await employeeOn(owner, basic);
      await mark(owner, id);
      assert.equal((await lineOf(owner, id)).lateDeduction, expected);
    }
  });
  it("honours the chosen way and refuses an unknown one", async () => {
    assert.equal((await run({ deductionMode: "none", deductionPerMinute: 10 }))[1], 0);
    assert.equal((await run({ deductionMode: "fixed", deductionPerMinute: 10 }))[1], 750);
    const owner = await newTenant();
    await owner.refused("POST", "/attendance-policy", { name: "Bad", implementedDate: daysAgo(10), rules: { deductionMode: "double" } }, /./);
  });
  it("takes nothing when the rate is zero or everyone is always present", async () => {
    assert.equal((await run({ deductionPerMinute: 0 }))[1], 0);
    assert.deepEqual(await run({ deductionPerMinute: 10, alwaysPresent: true }), [0, 0]);
  });
  it("excuses approved days only when the policy says so", async () => {
    const on = { deductionPerMinute: 10, managerApprovalEnabled: true };
    assert.deepEqual(await run({ ...on, managerLateFullDay: true, managerEarlyFullDay: true }, true), [0, 0]);
    assert.deepEqual(await run({ ...on, managerLateFullDay: true }, true), [25, 250]);
    assert.deepEqual(await run({ ...on }, true), [75, 750]);
    assert.deepEqual(await run({ deductionPerMinute: 10, managerLateFullDay: true }, true), [75, 750]);
  });
  it("keeps the old rate for days before a rate change", async () => {
    const owner = await newTenant();
    const first = await policy(owner, { deductionPerMinute: 10 });
    const id = await employeeOn(owner);
    await mark(owner, id);
    await owner.ok("PUT", `/attendance-policy/${idOf(first)}`, { name: "Late rules", rules: { lateGraceMinutes: 10, earlyGraceMinutes: 5, deductionPerMinute: 99 } });
    assert.equal((await lineOf(owner, id)).lateDeduction, 750);
  });
  it("stops at the pay, shows what was left, and does not block the run", async () => {
    const owner = await newTenant();
    await policy(owner, { deductionPerMinute: 1000 });
    const late = await employeeOn(owner, 3000);
    const other = await employeeOn(owner);
    await mark(owner, late);
    const run = await owner.ok("POST", "/payroll-run", { month, employeeIds: [late, other] });
    const line = run.employees.find((e: any) => String(e.employeeId) === late);
    assert.equal(line.netPay, 0);
    assert.equal(line.attendanceDeduction + line.lateDeduction, line.grossEarnings);
    assert.ok(line.uncollectedDeduction > 0);
    assert.equal(run.employees.length, 2);
  });

  it("leaves room for tax and fixed deductions when capping", async () => {
    const owner = await newTenant();
    await policy(owner, { deductionPerMinute: 1000 });
    const id = await employeeOn(owner, 3000);
    await owner.ok("POST", "/salary", { employeeId: id, basic_salary: 3000, tax_percentage: 7, pf_percentage: 10, effective_from: `${month}-02` });
    await mark(owner, id);
    const line = await lineOf(owner, id);
    assert.ok(line.netPay >= 0 && line.netPay < 0.02, `net ${line.netPay}`);
    assert.ok(line.lateDeduction + line.attendanceDeduction < line.grossEarnings);
  });
});
