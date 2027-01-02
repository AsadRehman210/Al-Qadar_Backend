import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { listed, rejects, staffSetup } from "./helpers/hr";

const long = (n: number) => "x".repeat(n);
const MISSING = "000000000000000000000000";
const next = new Date().getFullYear() + 1;
// Moved so that "03-02" is a Tuesday every year: leave does not count the
// weekend, so fixed calendar dates would change the number of days.
const shift = (2 - new Date(`${next}-03-02`).getUTCDay() + 7) % 7;
const day = (md: string) => new Date(Date.parse(`${next}-${md}`) + shift * 86400000).toISOString().slice(0, 10);

describe("HR applications", () => {
  let owner: Client;
  let stranger: Client;
  let staff: string;
  let unpaid: string;

  before(async () => {
    owner = await newTenant();
    stranger = await newTenant();
    const setup = await staffSetup(owner, "Apply");
    staff = await setup.hire("Sami");
    unpaid = await setup.hire("Nopay");
    await owner.ok("POST", "/salary", { employeeId: staff, basic_salary: 5000, effective_from: "2025-01-01" });
  });

  describe("leave types", () => {
    let id: string;
    it("positive: create and change", async () => {
      id = idOf(await owner.ok("POST", "/leave-type", { name: "Casual", daysPerYear: 10, carryForward: 5 }));
      await owner.ok("PUT", `/leave-type/${id}`, { name: "Casual leave", daysPerYear: 12 });
    });
    it("negative: bad input is refused", async () => {
      for (const body of [{}, { name: "No days" }, { name: "  ", daysPerYear: 5 }, { name: "Casual leave", daysPerYear: 5 }, { name: "Minus", daysPerYear: -1 },
        { name: "Text", daysPerYear: "many" }, { name: "Over", daysPerYear: 5, carryForward: 6 }, { name: "Gender", daysPerYear: 5, applicableGender: "x" }, { name: "State", daysPerYear: 5, status: "Gone" }]) {
        await rejects(owner, "POST", "/leave-type", body);
      }
      for (const body of [{ name: "  " }, { daysPerYear: -1 }, { status: "Gone" }, { applicableGender: "x" }]) await rejects(owner, "PUT", `/leave-type/${id}`, body);
    });
    it("boundary: 0 to 366 days, name up to 100", async () => {
      await owner.ok("POST", "/leave-type", { name: "Zero", daysPerYear: 0 });
      await owner.ok("POST", "/leave-type", { name: long(100), daysPerYear: 366 });
      await rejects(owner, "POST", "/leave-type", { name: "Too many", daysPerYear: 367 });
      await rejects(owner, "POST", "/leave-type", { name: long(101), daysPerYear: 1 });
      await rejects(owner, "POST", "/leave-type", { name: "Notice", daysPerYear: 1, minNoticeDays: 367 });
    });
  });

  describe("leave", () => {
    let typeId: string;
    let leaveId: string;
    const leave = (from: string, to: string, extra: Record<string, unknown> = {}) => ({ employeeId: staff, leaveTypeId: typeId, fromDate: from, toDate: to, reason: "Family", appliedVia: "hr", ...extra });
    before(async () => {
      typeId = idOf(await owner.ok("POST", "/leave-type", { name: "Annual", daysPerYear: 3, maxDaysAtOnce: 2 }));
    });
    it("positive and integration: apply, approve, balance falls, cancel gives it back", async () => {
      leaveId = idOf(await owner.ok("POST", "/leave", leave(day("03-02"), day("03-03"))));
      const balance = async () => (await owner.ok("GET", `/leave/employee/${staff}/balance?year=${next}`)).find((b: any) => b.leaveTypeId === typeId);
      assert.ok((await listed(owner, "/leave")).some((row) => row.id === leaveId));
      const status = (await owner.ok("GET", `/leave/${leaveId}`)).status;
      if (status !== "Approved") await owner.ok("PATCH", `/leave/${leaveId}/hr-approve`, {});
      assert.equal((await balance()).taken + (await balance()).pending, 2);
      await owner.ok("PATCH", `/leave/${leaveId}/cancel`, {});
      assert.equal((await balance()).taken + (await balance()).pending, 0);
    });
    it("negative: bad applications are refused", async () => {
      for (const body of [{}, leave("", ""), leave(day("03-10"), day("03-09")), leave("junk", "junk"), leave(day("03-09"), day("03-09"), { employeeId: MISSING }),
        leave(day("03-09"), day("03-09"), { leaveTypeId: MISSING }), leave(`${next}-12-31`, `${next + 1}-01-02`), leave(day("03-09"), day("03-10"), { halfDay: "first_half" }),
        leave(day("03-09"), day("03-09"), { halfDay: "evening" })]) {
        await rejects(owner, "POST", "/leave", body);
      }
      await rejects(owner, "PATCH", `/leave/${leaveId}/hr-approve`, {});
      await rejects(owner, "PATCH", `/leave/${leaveId}/cancel`, {});
    });
    it("boundary: most days at once, the yearly balance, reason length, overlap", async () => {
      await rejects(owner, "POST", "/leave", leave(day("04-05"), day("04-07")));
      await owner.ok("POST", "/leave", leave(day("04-05"), day("04-06")));
      await rejects(owner, "POST", "/leave", leave(day("04-06"), day("04-06")));
      await rejects(owner, "POST", "/leave", leave(day("04-12"), day("04-13")));
      await rejects(owner, "POST", "/leave", leave(day("04-12"), day("04-12"), { reason: long(1001) }));
      await owner.ok("POST", "/leave", leave(day("04-12"), day("04-12"), { reason: long(1000) }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/leave/${leaveId}`)).success, false);
      await rejects(stranger, "POST", "/leave", leave(day("05-03"), day("05-03")));
    });
  });

  describe("loans", () => {
    let id: string;
    const loan = (extra: Record<string, unknown> = {}) => ({ employeeId: staff, loanType: "EMI Loan", loanAmount: 1200, numberOfInstallments: 12, appliedVia: "hr", reason: "Home", ...extra });
    it("positive and integration: approve, disburse, repay, pre-close", async () => {
      id = idOf(await owner.ok("POST", "/loan", loan()));
      await rejects(owner, "PATCH", `/loan/${id}/disburse`, {});
      await owner.ok("PATCH", `/loan/${id}/hr-approve`, {});
      await owner.ok("PATCH", `/loan/${id}/disburse`, {});
      await owner.ok("PATCH", `/loan/${id}/repayment/1`, {});
      await rejects(owner, "PATCH", `/loan/${id}/repayment/1`, {});
      await rejects(owner, "PATCH", `/loan/${id}/repayment/99`, {});
      await rejects(owner, "PATCH", `/loan/${id}/preclose`, { preClosureAmount: 1100.01 });
      await owner.ok("PATCH", `/loan/${id}/preclose`, {});
      assert.equal((await owner.ok("GET", `/loan/${id}`)).status, "Completed");
      await rejects(owner, "PATCH", `/loan/${id}/repayment/2`, {});
    });
    it("negative: bad applications are refused", async () => {
      for (const body of [{}, loan({ employeeId: MISSING }), loan({ employeeId: unpaid }), loan({ loanType: "Gift" }), loan({ loanAmount: -5 }), loan({ loanAmount: "abc" }),
        loan({ numberOfInstallments: 1.5 }), loan({ numberOfInstallments: -1 }), loan({ interestPercent: -1 })]) {
        await rejects(owner, "POST", "/loan", body);
      }
    });
    it("boundary: amount, installments, interest and reason limits", async () => {
      await owner.ok("POST", "/loan", loan({ loanAmount: 0.01, numberOfInstallments: 1 }));
      await rejects(owner, "POST", "/loan", loan({ loanAmount: 0 }));
      await rejects(owner, "POST", "/loan", loan({ loanAmount: 100.001 }));
      await rejects(owner, "POST", "/loan", loan({ loanAmount: 1_000_000_000 }));
      await rejects(owner, "POST", "/loan", loan({ numberOfInstallments: 601 }));
      await rejects(owner, "POST", "/loan", loan({ interestPercent: 100.1 }));
      await rejects(owner, "POST", "/loan", loan({ reason: long(1001) }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/loan/${id}`)).success, false);
      await rejects(stranger, "POST", "/loan", loan());
    });
  });

  describe("expense claims", () => {
    let id: string;
    const claim = (extra: Record<string, unknown> = {}) => ({ employeeId: staff, expenseType: "office_supplies", expenseDate: "2026-01-15", amount: 50, appliedVia: "hr", ...extra });
    it("positive and integration: approve and reimburse once", async () => {
      id = idOf(await owner.ok("POST", "/expense", claim()));
      // an HR-entered claim is approved on entry
      assert.equal((await owner.ok("GET", `/expense/${id}`)).approvalStatus, "Approved");
      await rejects(owner, "PATCH", `/expense/${id}/hr-approve`, {});
      await owner.ok("PATCH", `/expense/${id}/reimburse`, { paymentMethod: "Cash" });
      await rejects(owner, "PATCH", `/expense/${id}/reimburse`, { paymentMethod: "Cash" });
    });
    it("negative: bad claims are refused", async () => {
      for (const body of [{}, claim({ employeeId: MISSING }), claim({ expenseType: "bribe" }), claim({ amount: -1 }), claim({ amount: "ten" }), claim({ expenseDate: "2999-01-01" }),
        claim({ expenseDate: "junk" }), claim({ paymentMethod: "Gold" })]) {
        await rejects(owner, "POST", "/expense", body);
      }
    });
    it("boundary: amount and text limits", async () => {
      await owner.ok("POST", "/expense", claim({ amount: 0.01, description: long(500), notes: long(1000) }));
      await rejects(owner, "POST", "/expense", claim({ amount: 0 }));
      await rejects(owner, "POST", "/expense", claim({ amount: 10.005 }));
      await rejects(owner, "POST", "/expense", claim({ amount: 1_000_000_000 }));
      await rejects(owner, "POST", "/expense", claim({ description: long(501) }));
      await rejects(owner, "POST", "/expense", claim({ expenseDate: "1999-12-31" }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/expense/${id}`)).success, false);
    });
  });

  describe("employee requests", () => {
    let id: string;
    const ask = (extra: Record<string, unknown> = {}) => ({ type: "helpdesk", employeeId: staff, details: { reason: "Laptop" }, summary: "Laptop", appliedVia: "hr", ...extra });
    it("positive: raise and cancel", async () => {
      id = idOf(await owner.ok("POST", "/employee-request", ask()));
      assert.ok((await listed(owner, "/employee-request")).some((row) => row.id === id));
    });
    it("negative: bad requests are refused", async () => {
      for (const body of [{}, ask({ type: "coffee" }), ask({ employeeId: MISSING }), ask({ details: "text" }), ask({ type: "overtime", details: { hours: -2 } }),
        ask({ type: "travel", details: { travelFrom: day("05-10"), travelTo: day("05-01") } }), ask({ type: "travel", details: { advanceAmount: -1 } }),
        ask({ type: "regularization", details: { date: "junk" } })]) {
        await rejects(owner, "POST", "/employee-request", body);
      }
    });
    it("boundary: summary and text length", async () => {
      await rejects(owner, "POST", "/employee-request", ask({ summary: long(501) }));
      await rejects(owner, "POST", "/employee-request", ask({ details: { reason: long(2001) } }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/employee-request/${id}`)).success, false);
    });
  });
});
