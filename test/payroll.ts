import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, today } from "./helpers/api";
import { accountBalance, assertBalanced } from "./helpers/books";

describe("payroll", () => {
  let owner: Client;
  let employeeId: string;
  let runId: string;
  let net: number;
  const month = today().slice(0, 7);

  before(async () => {
    owner = await newTenant({ cash: 100000, bank: 100000 });
    const department = await owner.ok("POST", "/department", { name: "Operations", code: "OPS" });
    const designation = await owner.ok("POST", "/designation", { level: "Staff", grade: "G-1", title: "Clerk", departmentId: idOf(department) });
    const employee = await owner.ok("POST", "/employee", {
      first_name: "Test",
      departmentId: idOf(department),
      designationId: idOf(designation),
      joining_date: `${Number(today().slice(0, 4)) - 1}-01-01`,
    });
    employeeId = idOf(employee);
    await owner.ok("POST", "/salary", { employeeId, basic_salary: 3000, effective_from: `${month}-01` });
  });

  const balances = async () => ({ cash: await accountBalance(owner, "1000"), bank: await accountBalance(owner, "1010") });

  it("calculates a run whose net is earnings minus deductions", async () => {
    const run = await owner.ok("POST", "/payroll-run", { month, employeeIds: [employeeId] });
    runId = idOf(run);
    const line = run.employees[0];
    net = line.netPay;
    assert.equal(line.grossEarnings, 3000);
    assert.ok(net > 0);
    assert.equal(Math.round((line.grossEarnings - line.totalDeductions) * 100), Math.round(net * 100));
  });

  it("does not create a second run for the same month and employee", async () => {
    const reply = await owner.send("POST", "/payroll-run", { month, employeeIds: [employeeId] });
    assert.equal(reply.success, false);
  });

  it("cannot be paid before it is approved", async () => {
    const before = await balances();
    const reply = await owner.send("PATCH", `/payroll-run/${runId}/mark-paid`, { payEarly: true });
    assert.equal(reply.success, false);
    assert.deepEqual(await balances(), before);
  });

  it("takes the net salary out of the books exactly once", async () => {
    const before = await balances();
    for (const step of ["submit", "approve", "process"]) await owner.ok("PATCH", `/payroll-run/${runId}/${step}`, {});
    await owner.ok("PATCH", `/payroll-run/${runId}/mark-paid`, { payEarly: true });
    const again = await owner.send("PATCH", `/payroll-run/${runId}/mark-paid`, { payEarly: true });
    assert.equal(again.success, false);
    const after = await balances();
    assert.equal(before.cash + before.bank - (after.cash + after.bank), net);
    await assertBalanced(owner);
  });

  it("returns the money when the run is reversed", async () => {
    const before = await balances();
    await owner.ok("PATCH", `/payroll-run/${runId}/reverse`, { reason: "Paid by mistake" });
    const after = await balances();
    assert.equal(after.cash + after.bank - (before.cash + before.bank), net);
    await assertBalanced(owner);
  });
});

describe("half salary paid ahead", () => {
  let owner: Client;
  let employeeId: string;
  let halfRun: string;
  const month = today().slice(0, 7);
  const lastMonthDay = () => {
    const d = new Date(`${month}-01T00:00:00Z`);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  };

  before(async () => {
    owner = await newTenant({ cash: 100000, bank: 100000 });
    const department = await owner.ok("POST", "/department", { name: "Operations", code: "OPS" });
    const designation = await owner.ok("POST", "/designation", { level: "Staff", grade: "G-1", title: "Clerk", departmentId: idOf(department) });
    employeeId = idOf(
      await owner.ok("POST", "/employee", {
        first_name: "Early",
        departmentId: idOf(department),
        designationId: idOf(designation),
        joining_date: `${Number(today().slice(0, 4)) - 1}-01-01`,
      })
    );
    await owner.ok("POST", "/salary", { employeeId, basic_salary: 3000, effective_from: `${month}-01` });
  });

  const run = (body: Record<string, unknown>) => ({ month, employeeIds: [employeeId], ...body });
  const pay = async (id: string) => {
    for (const step of ["submit", "approve", "process"]) await owner.ok("PATCH", `/payroll-run/${id}/${step}`, {});
    await owner.ok("PATCH", `/payroll-run/${id}/mark-paid`, { payEarly: true });
  };

  it("pays half with nothing deducted and books it as an advance", async () => {
    const created = await owner.ok("POST", "/payroll-run", run({ payType: "half" }));
    halfRun = idOf(created);
    assert.equal(created.employees[0].netPay, 1500);
    assert.equal(created.employees[0].totalDeductions, 0);
    const blocked = await owner.send("POST", "/payroll-run", run({}));
    assert.equal(blocked.success, false, "the advance must be paid or cancelled first");
    await pay(halfRun);
    assert.equal(await accountBalance(owner, "1210"), 1500);
    await assertBalanced(owner);
  });

  it("pays only the rest later, without deducting the days still to come", async () => {
    const created = await owner.ok("POST", "/payroll-run", run({ deductPast: false }));
    const line = created.employees[0];
    assert.equal(line.advanceRecovered, 1500);
    assert.equal(line.attendanceDeduction, 0);
    assert.equal(line.netPay, 1500);
    if (today() < lastMonthDay()) assert.ok(line.countedUntil < today());
    await pay(idOf(created));
    assert.equal(await accountBalance(owner, "1210"), 0);
    await assertBalanced(owner);
  });

  it("does not un-pay an advance already taken back", async () => {
    const reply = await owner.send("PATCH", `/payroll-run/${halfRun}/reverse`, { reason: "Mistake" });
    assert.equal(reply.success, false);
  });
});
