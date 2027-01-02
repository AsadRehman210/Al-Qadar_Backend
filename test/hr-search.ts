import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client, idOf, newTenant } from "./helpers/api";

// Every HR search box that says "employee" must find a person by their full name.
describe("HR lists search by the employee's full name", () => {
  let owner: Client;
  let fullName: string;
  const year = new Date().getFullYear();

  const count = async (url: string, search: string): Promise<number> => {
    const reply = (await owner.send("GET", `${url}?page=1&limit=10&search=${encodeURIComponent(search)}`)) as any;
    return reply.success ? reply.result.length : 0;
  };

  before(async () => {
    owner = await newTenant();
    const department = idOf(await owner.ok("POST", "/department", { name: "Search Dept", code: "SRCH" }));
    const designation = idOf(await owner.ok("POST", "/designation", { level: "Staff", grade: "G-1", title: "Searcher", departmentId: department }));
    const employeeId = idOf(await owner.ok("POST", "/employee", {
      first_name: "Ahmed", last_name: "Siddiqui", departmentId: department, designationId: designation, joining_date: `${year - 2}-01-01`,
    }));
    fullName = "Ahmed Siddiqui";
    const leaveTypeId = idOf(await owner.ok("POST", "/leave-type", { name: "Casual", daysPerYear: 10 }));
    await owner.ok("POST", "/leave", { employeeId, leaveTypeId, fromDate: `${year + 1}-02-08`, toDate: `${year + 1}-02-08`, reason: "Family", appliedVia: "hr" });
    await owner.ok("POST", "/attendance", { employeeId, date: `${year - 1}-03-02`, status: "Present", checkIn: "09:00", checkOut: "17:00" });
    await owner.ok("POST", "/onboarding", { employeeId });
    await owner.ok("POST", "/pf-policy", { employeeRate: 5, employerRate: 5 });
    await owner.ok("POST", "/salary", { employeeId, basic_salary: 5000, pf_percentage: 5, effective_from: `${year - 1}-01-01` });
    await owner.ok("POST", "/pf-contribution", { employeeId, month: `${year - 1}-04` });
    await owner.ok("POST", "/offboarding", { employeeId, exitType: "Resignation", reason: "Leaving", noticePeriodDays: 30, lastWorkingDay: new Date(Date.now() + 300 * 86400000).toISOString().slice(0, 10) });
  });

  for (const url of ["/leave", "/attendance", "/onboarding", "/offboarding", "/pf-account"]) {
    it(url, async () => {
      assert.ok((await count(url, fullName)) >= 1, `"${fullName}" finds nothing`);
      assert.equal(await count(url, "Nobody At All"), 0);
    });
  }
});
