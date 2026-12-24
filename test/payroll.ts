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
    const designation = await owner.ok("POST", "/designation", { title: "Clerk", departmentId: idOf(department) });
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
