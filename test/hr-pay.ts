import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { listed, rejects, staffSetup } from "./helpers/hr";

const long = (n: number) => "x".repeat(n);
const MISSING = "000000000000000000000000";
const now = new Date();
const monthOf = (back: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 7);

describe("HR pay", () => {
  let owner: Client;
  let stranger: Client;
  let staff: string;
  let other: string;

  before(async () => {
    owner = await newTenant();
    stranger = await newTenant();
    const setup = await staffSetup(owner, "Pay");
    staff = await setup.hire("Paula");
    other = await setup.hire("Oscar");
  });

  describe("salary", () => {
    let id: string;
    const pay = (extra: Record<string, unknown> = {}) => ({ employeeId: other, basic_salary: 3000, effective_from: "2025-01-01", ...extra });
    it("positive and integration: set, raise, history kept", async () => {
      await owner.ok("POST", "/salary", pay({ employeeId: staff, basic_salary: 4000 }));
      id = idOf(await owner.ok("POST", "/salary", pay({ employeeId: staff, basic_salary: 5000, pf_percentage: 5, effective_from: "2025-06-01" })));
      assert.equal((await owner.ok("GET", `/salary/employee/${staff}`)).basic_salary, 5000);
      assert.equal((await listed(owner, `/salary/employee/${staff}/history`)).length, 2);
    });
    it("negative: bad input is refused", async () => {
      for (const body of [{}, pay({ employeeId: MISSING }), pay({ basic_salary: -1 }), pay({ basic_salary: "abc" }), pay({ effective_from: "junk" }),
        pay({ allowances: { house_rent: -1 } }), pay({ deductions: { other: -1 } }), pay({ tax_percentage: -1 }), pay({ deductions: { other: 3001 } }),
        pay({ allowances: { house_rent: "abc" } }), pay({ employeeId: staff, effective_from: "2025-06-01" })]) {
        await rejects(owner, "POST", "/salary", body);
      }
      await rejects(owner, "PUT", `/salary/${id}`, { basic_salary: -5 });
      await rejects(owner, "PUT", `/salary/${id}`, { basic_salary: 1_000_000_000 });
      await rejects(owner, "PUT", `/salary/${MISSING}`, { basic_salary: 5 });
    });
    it("boundary: amounts, percentages and dates", async () => {
      await rejects(owner, "POST", "/salary", pay({ basic_salary: 0 }));
      await rejects(owner, "POST", "/salary", pay({ basic_salary: 1_000_000_000 }));
      await rejects(owner, "POST", "/salary", pay({ basic_salary: 1000.001 }));
      await rejects(owner, "POST", "/salary", pay({ tax_percentage: 100.01 }));
      await rejects(owner, "POST", "/salary", pay({ pf_percentage: 101 }));
      await rejects(owner, "POST", "/salary", pay({ allowances: { house_rent: 1_000_000_000 } }));
      await rejects(owner, "POST", "/salary", pay({ effective_from: "1899-01-01" }));
      await owner.ok("POST", "/salary", pay({ basic_salary: 0.01 }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/salary/employee/${staff}`)).success, false);
      await rejects(stranger, "POST", "/salary", pay({ employeeId: staff, effective_from: "2026-01-01" }));
    });
  });

  describe("payroll run", () => {
    let id: string;
    const run = (extra: Record<string, unknown> = {}) => ({ month: monthOf(1), employeeIds: [staff], ...extra });
    it("positive: create and submit", async () => {
      id = idOf(await owner.ok("POST", "/payroll-run", run()));
      await owner.ok("PATCH", `/payroll-run/${id}/submit`, {});
    });
    it("negative: bad runs are refused", async () => {
      for (const body of [{}, run({ employeeIds: [] }), run({ employeeIds: ["abc"] }), run({ employeeIds: [MISSING] }), run({ month: "2025-13" }), run({ month: "junk" }),
        run({ month: monthOf(-1) }), run(), run({ month: monthOf(2), overrides: { [staff]: { bonus: -1 } } }), run({ month: monthOf(2), overrides: "x" })]) {
        await rejects(owner, "POST", "/payroll-run", body);
      }
      await rejects(owner, "PATCH", `/payroll-run/${id}/mark-paid`, {});
      await rejects(owner, "PATCH", `/payroll-run/${id}/reverse`, {});
    });
    it("boundary: huge bonus and long notes are refused", async () => {
      await rejects(owner, "POST", "/payroll-run", run({ month: monthOf(2), overrides: { [staff]: { bonus: 1_000_000_000 } } }));
      await rejects(owner, "POST", "/payroll-run", run({ month: monthOf(2), overrides: { [staff]: { overtimeHours: 745 } } }));
      await rejects(owner, "POST", "/payroll-run", run({ month: monthOf(2), notes: long(1001) }));
      await rejects(owner, "POST", "/payroll-run", run({ month: "1999-12" }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/payroll-run/${id}`)).success, false);
      await rejects(stranger, "PATCH", `/payroll-run/${id}/approve`, {});
      await rejects(stranger, "POST", "/payroll-run", run({ month: monthOf(3) }));
    });
  });

  describe("special payment types and payments", () => {
    let typeId: string;
    let id: string;
    const type = (extra: Record<string, unknown> = {}) => ({ name: "Bonus", amountMode: "fixed", amountValue: 500, taxMode: "none", ...extra });
    const payment = (extra: Record<string, unknown> = {}) => ({ title: "Eid bonus", typeId, target: "individual", employeeId: staff, ...extra });
    it("positive: type, payment, approval", async () => {
      typeId = idOf(await owner.ok("POST", "/special-payment-type", type()));
      id = idOf(await owner.ok("POST", "/special-payment", payment()));
      assert.equal((await owner.ok("GET", `/special-payment/${id}`)).totalAmount, 500);
      await owner.ok("PATCH", `/special-payment/${id}/submit`, {});
      await owner.ok("PATCH", `/special-payment/${id}/approve`, {});
    });
    it("negative: bad types are refused", async () => {
      for (const body of [{}, type({ name: "  " }), type({ name: "Bonus" }), type({ amountValue: -1 }), type({ amountValue: "abc" }), type({ amountMode: "guess" }), type({ taxMode: "x" }),
        type({ name: "Tax", taxMode: "fixed_pct", taxPercent: 101 })]) {
        await rejects(owner, "POST", "/special-payment-type", body);
      }
      await rejects(owner, "PUT", `/special-payment-type/${typeId}`, { amountValue: -1 });
      await rejects(owner, "PUT", `/special-payment-type/${typeId}`, { name: "  " });
      await rejects(owner, "PUT", `/special-payment-type/${typeId}`, { amountMode: "guess" });
    });
    it("negative: bad payments are refused", async () => {
      for (const body of [{}, payment({ title: "  " }), payment({ typeId: MISSING }), payment({ target: "nobody" }), payment({ employeeId: MISSING }),
        payment({ target: "custom", customEmployeeIds: [] }), payment({ period: "2999-01" }), payment({ period: "junk" })]) {
        await rejects(owner, "POST", "/special-payment", body);
      }
      await rejects(owner, "PATCH", `/special-payment/${id}/approve`, {});
    });
    it("boundary: amounts and title length", async () => {
      await rejects(owner, "POST", "/special-payment-type", type({ name: "Zero", amountValue: 0 }));
      await rejects(owner, "POST", "/special-payment-type", type({ name: "Big", amountValue: 1_000_000_000 }));
      await rejects(owner, "POST", "/special-payment-type", type({ name: "Fine", amountValue: 1.001 }));
      await rejects(owner, "POST", "/special-payment-type", type({ name: long(101) }));
      await rejects(owner, "POST", "/special-payment", payment({ title: long(151) }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/special-payment/${id}`)).success, false);
      await rejects(stranger, "POST", "/special-payment", payment());
    });
  });

  describe("provident fund", () => {
    const policy = (extra: Record<string, unknown> = {}) => ({ employeeRate: 5, employerRate: 5, ...extra });
    it("positive and integration: policy, contribution, withdrawal", async () => {
      await owner.ok("POST", "/pf-policy", policy());
      await owner.ok("POST", "/pf-contribution", { employeeId: staff, month: monthOf(4) });
      const withdrawal = idOf(await owner.ok("POST", "/pf-withdrawal", { employeeId: staff, amount: 100, type: "Partial" }));
      await owner.ok("PATCH", `/pf-withdrawal/${withdrawal}/approve`, {});
      await rejects(owner, "PATCH", `/pf-withdrawal/${withdrawal}/approve`, {});
      await owner.ok("PATCH", `/pf-withdrawal/${withdrawal}/mark-paid`, {});
      await rejects(owner, "PATCH", `/pf-withdrawal/${withdrawal}/reject`, {});
    });
    it("negative: bad input is refused", async () => {
      for (const body of [{}, policy({ employeeRate: -1 }), policy({ employerRate: "abc" }), policy({ employerContributionMultiplier: -1 }), policy({ vestingYears: -1 })]) {
        await rejects(owner, "POST", "/pf-policy", body);
      }
      for (const body of [{}, { employeeId: MISSING, month: monthOf(5) }, { employeeId: staff, month: "junk" }, { employeeId: staff, month: monthOf(-1) }, { employeeId: staff, month: monthOf(4) }]) {
        await rejects(owner, "POST", "/pf-contribution", body);
      }
      for (const body of [{}, { employeeId: staff, amount: -5, type: "Partial" }, { employeeId: staff, amount: "abc", type: "Partial" }, { employeeId: staff, amount: 10, type: "Gift" },
        { employeeId: MISSING, amount: 10, type: "Partial" }]) {
        await rejects(owner, "POST", "/pf-withdrawal", body);
      }
    });
    it("boundary: rates to 100, never more than the balance", async () => {
      await rejects(owner, "POST", "/pf-policy", policy({ employeeRate: 100.1 }));
      await rejects(owner, "POST", "/pf-policy", policy({ employerRate: 101 }));
      await rejects(owner, "POST", "/pf-policy", policy({ interestRate: 101 }));
      await rejects(owner, "POST", "/pf-withdrawal", { employeeId: staff, amount: 1_000_000, type: "Partial" });
      await rejects(owner, "POST", "/pf-withdrawal", { employeeId: staff, amount: 1.001, type: "Partial" });
      await rejects(owner, "POST", "/pf-withdrawal", { employeeId: staff, amount: 0, type: "Partial" });
    });
    it("is private to its company", async () => {
      await rejects(stranger, "POST", "/pf-contribution", { employeeId: staff, month: monthOf(6) });
      await rejects(stranger, "POST", "/pf-withdrawal", { employeeId: staff, amount: 10, type: "Partial" });
    });
  });
});
