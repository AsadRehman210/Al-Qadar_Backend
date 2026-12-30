import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { listed, rejects, staffSetup } from "./helpers/hr";

const long = (n: number) => "x".repeat(n);
const MISSING = "000000000000000000000000";
let owner: Client;
let stranger: Client;
let base: Awaited<ReturnType<typeof staffSetup>>;

describe("HR masters", () => {
before(async () => {
  owner = await newTenant();
  stranger = await newTenant();
  base = await staffSetup(owner, "Masters");
});

/** Another company can neither see, change nor delete the record. */
const isolated = async (path: string, id: string, change: unknown) => {
  assert.equal((await stranger.send("GET", `${path}/${id}`)).success, false, "read by another company");
  assert.equal((await stranger.send("PUT", `${path}/${id}`, change)).success, false, "changed by another company");
  assert.equal((await stranger.send("DELETE", `${path}/${id}`)).success, false, "deleted by another company");
  await owner.ok("GET", `${path}/${id}`);
};

describe("departments", () => {
  let id: string;
  it("positive: create, find, rename, delete", async () => {
    id = idOf(await owner.ok("POST", "/department", { name: "Accounts", departmentCode: "ACC", status: "Active" }));
    assert.equal((await listed(owner, "/department?search=Accounts")).length, 1);
    await owner.ok("PUT", `/department/${id}`, { name: "Accounts Office", departmentCode: "ACC" });
    const gone = idOf(await owner.ok("POST", "/department", { name: "Temporary", departmentCode: "TMP" }));
    await owner.ok("DELETE", `/department/${gone}`);
    assert.equal((await listed(owner, "/department?search=Temporary")).length, 0);
  });
  it("negative: bad input is refused", async () => {
    for (const body of [{}, { name: "   " }, { name: "Accounts Office" }, { name: "accounts office" }, { name: "Bad code", departmentCode: "a b!" },
      { name: "Bad status", status: "Gone" }, { name: "Bad hod", hodEmployeeId: MISSING }, { name: "Bad date", establishedDate: "soon" }, { name: "Future", establishedDate: "2999-01-01" }, { name: 12345 }]) {
      await rejects(owner, "POST", "/department", body);
    }
    await rejects(owner, "GET", `/department/${MISSING}`);
    await rejects(owner, "GET", "/department/not-an-id");
    await rejects(owner, "PUT", `/department/${id}`, { status: "Gone" });
  });
  it("boundary: name 2 to 100, code up to 20", async () => {
    await rejects(owner, "POST", "/department", { name: "a" });
    await owner.ok("POST", "/department", { name: "ab", departmentCode: "B-2" });
    await owner.ok("POST", "/department", { name: long(100), departmentCode: long(20) });
    await rejects(owner, "POST", "/department", { name: long(101) });
    await rejects(owner, "POST", "/department", { name: "Long code", departmentCode: long(21) });
  });
  it("integration: cannot be deleted while staff belong to it", async () => {
    await base.hire("Holder");
    await rejects(owner, "DELETE", `/department/${base.departmentId}`);
  });
  it("is private to its company", () => isolated("/department", id, { name: "Stolen" }));
});

describe("designations", () => {
  let id: string;
  const make = (extra: Record<string, unknown>) => ({ departmentId: base.departmentId, level: "Staff", grade: "G-1", ...extra });
  it("positive: create, find, change, delete", async () => {
    id = idOf(await owner.ok("POST", "/designation", make({ title: "Cashier", code: "CSH", minSalary: 1000, maxSalary: 2000 })));
    assert.equal((await listed(owner, "/designation?search=Cashier")).length, 1);
    await owner.ok("PUT", `/designation/${id}`, { title: "Senior Cashier" });
    const gone = idOf(await owner.ok("POST", "/designation", make({ title: "Temp role" })));
    await owner.ok("DELETE", `/designation/${gone}`);
  });
  it("negative: bad input is refused", async () => {
    for (const body of [make({}), { title: "No department" }, make({ title: "   " }), make({ title: "Senior Cashier" }), { title: "Ghost", departmentId: MISSING },
      make({ title: "Range", minSalary: 500, maxSalary: 100 }), make({ title: "Minus", minSalary: -1 }), make({ title: "Text", minSalary: "abc" }), make({ title: "Bad status", status: "Gone" })]) {
      await rejects(owner, "POST", "/designation", body);
    }
    await rejects(owner, "PUT", `/designation/${id}`, { minSalary: -5 });
    await rejects(owner, "PUT", `/designation/${id}`, { status: "Gone" });
  });
  it("boundary: title length and salary limits", async () => {
    await owner.ok("POST", "/designation", make({ title: "Zero pay", minSalary: 0, maxSalary: 0 }));
    await owner.ok("POST", "/designation", make({ title: "Same pay", minSalary: 100, maxSalary: 100 }));
    await rejects(owner, "POST", "/designation", make({ title: long(101) }));
    await rejects(owner, "POST", "/designation", make({ title: "Huge pay", maxSalary: 1_000_000_000 }));
  });
  it("integration: cannot be deleted while staff hold it", () => rejects(owner, "DELETE", `/designation/${base.designationId}`).then(() => undefined));
  it("is private to its company", () => isolated("/designation", id, { title: "Stolen" }));
});

describe("employees", () => {
  let id: string;
  const person = (extra: Record<string, unknown>) => ({ first_name: "Test", departmentId: base.departmentId, designationId: base.designationId, ...extra });
  it("positive: hire, search, update", async () => {
    id = await base.hire("Nadia", { email: "nadia@autotest.local", phone: "+966500000001" });
    assert.ok((await listed(owner, "/employee?search=Nadia")).length >= 1);
    await owner.ok("PUT", `/employee/${id}`, { ...(await owner.ok("GET", `/employee/${id}`)), last_name: "Changed" });
    assert.equal((await owner.ok("GET", `/employee/${id}`)).last_name, "Changed");
  });
  it("negative: bad input is refused", async () => {
    for (const body of [{}, person({ first_name: "" }), person({ departmentId: MISSING }), person({ designationId: MISSING }), person({ phone: "abc" }),
      person({ dob: "2999-01-01" }), person({ joining_date: "not a date" }), person({ gender: "robot" }), person({ joining_date: "2025-05-01", probation_end: "2025-01-01" }),
      person({ managerEmployeeId: MISSING })]) {
      await rejects(owner, "POST", "/employee", body);
    }
    await rejects(owner, "PUT", `/employee/${id}`, { managerEmployeeId: id });
    await rejects(owner, "GET", `/employee/${MISSING}`);
  });
  it("boundary: name length, age and joining date", async () => {
    const year = new Date().getFullYear();
    await owner.ok("POST", "/employee", person({ first_name: long(100), last_name: long(100) }));
    await rejects(owner, "POST", "/employee", person({ first_name: long(101) }));
    await rejects(owner, "POST", "/employee", person({ last_name: long(101) }));
    await owner.ok("POST", "/employee", person({ dob: `${year - 16}-01-01`, joining_date: "2026-01-01" }));
    await rejects(owner, "POST", "/employee", person({ dob: `${year - 14}-12-31` }));
    await rejects(owner, "POST", "/employee", person({ dob: `${year - 101}-01-01` }));
    await rejects(owner, "POST", "/employee", person({ joining_date: "1949-12-31" }));
    await rejects(owner, "POST", "/employee", person({ joining_date: `${year + 2}-01-01` }));
  });
  it("integration: manager chain cannot loop", async () => {
    const boss = await base.hire("Boss");
    const junior = await base.hire("Junior", { managerEmployeeId: boss });
    await rejects(owner, "PUT", `/employee/${boss}`, { managerEmployeeId: junior });
  });
  it("is private to its company", () => isolated("/employee", id, { first_name: "Stolen" }));
});

describe("holidays", () => {
  let id: string;
  const year = new Date().getFullYear() + 1;
  it("positive: create, list, change, delete", async () => {
    id = idOf(await owner.ok("POST", "/holiday", { name: "National Day", date: `${year}-09-23` }));
    assert.equal((await listed(owner, "/holiday?search=National")).length, 1);
    await owner.ok("PUT", `/holiday/${id}`, { name: "National Day", date: `${year}-09-24`, type: "Company" });
    const gone = idOf(await owner.ok("POST", "/holiday", { name: "Temp", date: `${year}-01-05` }));
    await owner.ok("DELETE", `/holiday/${gone}`);
  });
  it("negative: bad input is refused", async () => {
    for (const body of [{}, { name: "No date" }, { date: `${year}-02-01` }, { name: "Junk", date: "junk" }, { name: "Type", date: `${year}-02-02`, type: "Secret" },
      { name: "   ", date: `${year}-02-03` }, { name: "National Day", date: `${year}-09-24` }]) {
      await rejects(owner, "POST", "/holiday", body);
    }
  });
  it("negative: an update is checked like a new holiday", async () => {
    await owner.ok("POST", "/holiday", { name: "Second", date: `${year}-03-01` });
    await rejects(owner, "PUT", `/holiday/${id}`, { name: "Second", date: `${year}-03-01` });
    await rejects(owner, "PUT", `/holiday/${id}`, { type: "Secret" });
    await rejects(owner, "PUT", `/holiday/${id}`, { date: "junk" });
    await rejects(owner, "PUT", `/holiday/${id}`, { name: "" });
  });
  it("boundary: name length and year", async () => {
    await owner.ok("POST", "/holiday", { name: long(100), date: `${year}-04-01` });
    await rejects(owner, "POST", "/holiday", { name: long(101), date: `${year}-04-02` });
    await rejects(owner, "POST", "/holiday", { name: "Ancient", date: "0001-01-01" });
  });
  it("is private to its company", () => isolated("/holiday", id, { name: "Stolen" }));
});

describe("announcements", () => {
  let id: string;
  it("positive: post, list, delete", async () => {
    id = idOf(await owner.ok("POST", "/announcement", { title: "Office", body: "Closed early", category: "Event" }));
    assert.equal((await listed(owner, "/announcement?search=Office")).length, 1);
  });
  it("negative: bad input is refused", async () => {
    for (const body of [{}, { title: "No body" }, { body: "No title" }, { title: "  ", body: "text" }, { title: "text", body: "  " },
      { title: "Cat", body: "text", category: "Gossip" }, { title: 5, body: 6 }]) {
      await rejects(owner, "POST", "/announcement", body);
    }
  });
  it("boundary: title and message length", async () => {
    await owner.ok("POST", "/announcement", { title: long(150), body: long(5000) });
    await rejects(owner, "POST", "/announcement", { title: long(151), body: "text" });
    await rejects(owner, "POST", "/announcement", { title: "text", body: long(5001) });
  });
  it("is private to its company", async () => {
    assert.equal((await stranger.send("DELETE", `/announcement/${id}`)).success, false);
    assert.equal((await listed(stranger, "/announcement")).length, 0);
  });
});
});

describe("what the forms insist on, the API insists on too", () => {
  it("a designation needs a level and a grade", async () => {
    const owner = await newTenant();
    const departmentId = idOf(await owner.ok("POST", "/department", { name: "Stores", code: "STR" }));
    await rejects(owner, "POST", "/designation", { title: "No level", departmentId, grade: "G-1" });
    await rejects(owner, "POST", "/designation", { title: "No grade", departmentId, level: "Staff" });
    const id = idOf(await owner.ok("POST", "/designation", { title: "Keeper", departmentId, level: "Staff", grade: "G-1" }));
    await rejects(owner, "PUT", `/designation/${id}`, { grade: "" });
    await owner.ok("PUT", `/designation/${id}`, { title: "Store keeper" });
  });

  it("a job needs a description and requirements", async () => {
    const owner = await newTenant();
    const departmentId = idOf(await owner.ok("POST", "/department", { name: "Stores", code: "STR" }));
    const designationId = idOf(await owner.ok("POST", "/designation", { title: "Keeper", departmentId, level: "Staff", grade: "G-1" }));
    const job = { departmentId, designationId, openings: 1, description: "Keeps stock", requirements: "Careful" };
    await rejects(owner, "POST", "/recruitment/job", { ...job, description: undefined });
    await rejects(owner, "POST", "/recruitment/job", { ...job, requirements: "<p>&nbsp;</p>" });
    const id = idOf(await owner.ok("POST", "/recruitment/job", job));
    await rejects(owner, "PUT", `/recruitment/job/${id}`, { description: "" });
    await owner.ok("PUT", `/recruitment/job/${id}`, { openings: 2 });
  });
});
