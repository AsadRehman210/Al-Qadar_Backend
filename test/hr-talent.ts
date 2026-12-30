import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, today } from "./helpers/api";
import { listed, rejects, staffSetup } from "./helpers/hr";

const long = (n: number) => "x".repeat(n);
const MISSING = "000000000000000000000000";
const year = new Date().getFullYear();
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe("HR talent and exits", () => {
  let owner: Client;
  let stranger: Client;
  let setup: Awaited<ReturnType<typeof staffSetup>>;
  let staff: string;
  let boss: string;

  before(async () => {
    owner = await newTenant();
    stranger = await newTenant();
    setup = await staffSetup(owner, "Talent");
    boss = await setup.hire("Bilal");
    staff = await setup.hire("Tara");
    await owner.ok("POST", "/salary", { employeeId: staff, basic_salary: 3000, effective_from: "2025-01-01" });
  });

  describe("recruitment", () => {
    let jobId: string;
    let candidate: string;
    const job = (extra: Record<string, unknown> = {}) => ({ departmentId: setup.departmentId, designationId: setup.designationId, openings: 1, deadline: inDays(30), description: "Keeps records", requirements: "Careful", ...extra });
    const person = (extra: Record<string, unknown> = {}) => ({ jobId, name: "Ahmed Khan", email: "ahmed@autotest.local", ...extra });
    it("positive and integration: post, apply, move, hire once", async () => {
      jobId = idOf(await owner.ok("POST", "/recruitment/job", job()));
      candidate = idOf(await owner.ok("POST", "/recruitment/candidate", person()));
      await owner.ok("PATCH", `/recruitment/candidate/${candidate}/stage`, { stage: "Offer" });
      const first = await owner.ok("PATCH", `/recruitment/candidate/${candidate}/hire`, { joiningDate: today() });
      // pressing Hire again must not create a second employee
      const again = await owner.ok("PATCH", `/recruitment/candidate/${candidate}/hire`, { joiningDate: today() });
      assert.equal(again.employeeId, first.employeeId);
    });
    it("negative: bad jobs and candidates are refused", async () => {
      for (const body of [{}, job({ departmentId: MISSING }), job({ designationId: MISSING }), job({ status: "Gone" }), job({ openings: 1.5 }), job({ deadline: "2000-01-01" }), job({ deadline: "junk" })]) {
        await rejects(owner, "POST", "/recruitment/job", body);
      }
      await rejects(owner, "PUT", `/recruitment/job/${jobId}`, { status: "Gone" });
      for (const body of [{}, person({ jobId: MISSING }), person({ name: "  " }), person({ email: "nope" }), person({ phone: "abc" }), person()]) {
        await rejects(owner, "POST", "/recruitment/candidate", body);
      }
      await rejects(owner, "PATCH", `/recruitment/candidate/${candidate}/stage`, { stage: "Dancing" });
    });
    it("boundary: openings 1 to 100, text limits", async () => {
      await rejects(owner, "POST", "/recruitment/job", job({ openings: 0 }));
      await rejects(owner, "POST", "/recruitment/job", job({ openings: 101 }));
      await rejects(owner, "POST", "/recruitment/job", job({ experience: long(101) }));
      const second = idOf(await owner.ok("POST", "/recruitment/job", job({ openings: 100, deadline: today() })));
      await rejects(owner, "POST", "/recruitment/candidate", { jobId: second, name: "a" });
      await rejects(owner, "POST", "/recruitment/candidate", { jobId: second, name: long(101) });
      await rejects(owner, "POST", "/recruitment/candidate", { jobId: second, name: "Note", notes: long(2001) });
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/recruitment/job/${jobId}`)).success, false);
      await rejects(stranger, "POST", "/recruitment/candidate", person({ email: "x@autotest.local" }));
    });
  });

  describe("onboarding", () => {
    let taskId: string;
    let id: string;
    it("positive and integration: task list, checklist, tick", async () => {
      taskId = idOf(await owner.ok("POST", "/onboarding-template", { label: "Issue laptop" }));
      id = idOf(await owner.ok("POST", "/onboarding", { employeeId: boss }));
      const record = await owner.ok("GET", `/onboarding/${id}`);
      await owner.ok("PATCH", `/onboarding/${id}/task/${record.tasks[0].templateId}`, {});
    });
    it("negative: bad input is refused", async () => {
      for (const body of [{}, { label: "  " }, { label: "Issue laptop" }, { label: "Cat", category: "Nope" }, { label: "Flag", required: "yes" }]) {
        await rejects(owner, "POST", "/onboarding-template", body);
      }
      for (const body of [{}, { employeeId: MISSING }, { employeeId: boss }, { employeeId: staff, joiningDate: "junk" }, { employeeId: staff, joiningDate: inDays(800) }]) {
        await rejects(owner, "POST", "/onboarding", body);
      }
      await rejects(owner, "PATCH", `/onboarding/${id}/task/${MISSING}`, {});
    });
    it("boundary: task name 2 to 100", async () => {
      await rejects(owner, "POST", "/onboarding-template", { label: "a" });
      await rejects(owner, "POST", "/onboarding-template", { label: long(101) });
      await owner.ok("POST", "/onboarding-template", { label: long(100) });
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/onboarding/${id}`)).success, false);
      assert.equal((await stranger.send("DELETE", `/onboarding-template/${taskId}`)).success, false);
    });
  });

  describe("performance", () => {
    let id: string;
    const kpi = (extra: Record<string, unknown> = {}) => ({ id: "k1", goal: "Close the books on time", weight: 100, targetScore: 4, achievedScore: 3, ...extra });
    const appraisal = (extra: Record<string, unknown> = {}) => ({ employeeId: staff, reviewerId: boss, year, cycle: "Annual", kpis: [kpi()], ...extra });
    it("positive: create and move through review", async () => {
      id = idOf(await owner.ok("POST", "/performance", appraisal()));
      await owner.ok("POST", `/performance/${id}/submit`, {});
      await owner.ok("POST", `/performance/${id}/start-review`, {});
      await owner.ok("POST", `/performance/${id}/finalize`, {});
      await rejects(owner, "POST", `/performance/${id}/finalize`, {});
      await rejects(owner, "PUT", `/performance/${id}`, { managerComment: "late change" });
    });
    it("negative: bad appraisals are refused", async () => {
      for (const body of [{}, appraisal(), appraisal({ year: year - 1, reviewerId: staff }), appraisal({ year: year - 1, employeeId: MISSING }), appraisal({ year: year - 1, reviewerId: MISSING }),
        appraisal({ year: year - 1, cycle: "Weekly" }), appraisal({ year: year - 1, kpis: [] }), appraisal({ year: year - 1, kpis: [kpi({ weight: 90 })] }),
        appraisal({ year: year - 1, kpis: [kpi({ goal: "abc" })] }), appraisal({ year: year - 1, kpis: [kpi({ achievedScore: 6 })] }), appraisal({ year: year - 1, kpis: [kpi({ weight: -100 })] })]) {
        await rejects(owner, "POST", "/performance", body);
      }
    });
    it("boundary: year and text limits", async () => {
      await rejects(owner, "POST", "/performance", appraisal({ year: 1999 }));
      await rejects(owner, "POST", "/performance", appraisal({ year: year + 2 }));
      await rejects(owner, "POST", "/performance", appraisal({ year: year - 1, selfComment: long(2001) }));
      await rejects(owner, "POST", "/performance", appraisal({ year: year - 1, kpis: [kpi({ goal: long(201) })] }));
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/performance/${id}`)).success, false);
    });
  });

  describe("offboarding", () => {
    let id: string;
    let leaver: string;
    const exit = (extra: Record<string, unknown> = {}) => ({ employeeId: leaver, exitType: "Resignation", lastWorkingDay: inDays(20), ...extra });
    before(async () => {
      leaver = await setup.hire("Lina");
      await owner.ok("POST", "/salary", { employeeId: leaver, basic_salary: 3000, effective_from: "2025-01-01" });
    });
    it("negative: bad exits are refused", async () => {
      for (const body of [{}, exit({ employeeId: MISSING }), exit({ exitType: "Holiday" }), exit({ lastWorkingDay: "junk" }), exit({ lastWorkingDay: "2024-12-31" }),
        exit({ resignationDate: inDays(30) }), exit({ reason: 5 })]) {
        await rejects(owner, "POST", "/offboarding", body);
      }
    });
    it("boundary: notice days, dates and text", async () => {
      await rejects(owner, "POST", "/offboarding", exit({ noticePeriodDays: -1 }));
      await rejects(owner, "POST", "/offboarding", exit({ noticePeriodDays: 366 }));
      await rejects(owner, "POST", "/offboarding", exit({ noticePeriodDays: 1.5 }));
      await rejects(owner, "POST", "/offboarding", exit({ lastWorkingDay: inDays(400) }));
      await rejects(owner, "POST", "/offboarding", exit({ reason: long(2001) }));
    });
    it("positive and integration: start, clear, settle only after clearance", async () => {
      id = idOf(await owner.ok("POST", "/offboarding", exit({ noticePeriodDays: 20 })));
      await rejects(owner, "POST", "/offboarding", exit());
      await rejects(owner, "PATCH", `/offboarding/${id}/process-settlement`, {});
      await rejects(owner, "PATCH", `/offboarding/${id}/clearance/kitchen`, { status: "Cleared" });
      await rejects(owner, "PATCH", `/offboarding/${id}/clearance/it`, { status: "Maybe" });
      for (const section of ["assets", "finance", "it", "manager"]) await owner.ok("PATCH", `/offboarding/${id}/clearance/${section}`, { status: "Cleared" });
      await owner.ok("PATCH", `/offboarding/${id}/cancel`, {});
      await rejects(owner, "PATCH", `/offboarding/${id}/cancel`, {});
      assert.ok((await listed(owner, "/offboarding")).length >= 1);
    });
    it("is private to its company", async () => {
      assert.equal((await stranger.send("GET", `/offboarding/${id}`)).success, false);
      await rejects(stranger, "POST", "/offboarding", exit());
    });
  });
});
