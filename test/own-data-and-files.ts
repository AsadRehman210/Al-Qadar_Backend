import assert from "node:assert/strict";
import { randomBytes } from "crypto";
import { before, describe, it } from "node:test";
import { Client, client, idOf, login, newTenant, rowsOf } from "./helpers/api";
import { newEmployee } from "./helpers/books";
import { baseUrl } from "./helpers/server";

const PDF = Buffer.from("%PDF-1.4\n%%EOF\n");
const year = new Date().getFullYear() + 1;
// A day that has already happened, even in early January.
const recently = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);

describe("employee self-service and private files", () => {
  let owner: Client;
  let ownerToken: string;
  let me: string;
  let other: string;
  let leaveTypeId: string;
  let staff: Client;
  let staffToken: string;
  let otherLeave: string;

  const upload = async (token: string, content: Buffer, name: string) => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(content)]), name);
    const res = await fetch(`${baseUrl}/api/file`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
    return (await res.json()) as any;
  };
  const open = (token: string, url: string) => fetch(`${baseUrl}/api${url}`, { headers: { Authorization: `Bearer ${token}` } });

  const subUser = async (permissions: string[], ownDataOnly: boolean, employeeId: string | null) => {
    const tag = randomBytes(4).toString("hex");
    const roleId = idOf(await owner.ok("POST", "/role", { role_name: `Role ${tag}`, permissions, ownDataOnly }));
    const email = `staff${tag}@autotest.local`;
    const password = `Aa1!${randomBytes(9).toString("hex")}`;
    await owner.ok("POST", "/user", { first_name: "Staff", last_name: tag, email, password, roleId, employeeId, status: "active" });
    return login(email, password);
  };

  before(async () => {
    owner = await newTenant();
    ownerToken = owner.token;
    me = await newEmployee(owner);
    other = await newEmployee(owner);
    leaveTypeId = idOf(await owner.ok("POST", "/leave-type", { name: "Annual", daysPerYear: 20 }));
    const file = (date: string, employeeId: string) => owner.ok("POST", "/leave", { employeeId, leaveTypeId, fromDate: date, toDate: date, reason: "Family", appliedVia: "hr" });
    await file(`${year}-02-08`, me);
    otherLeave = idOf(await file(`${year}-02-09`, other));
    staffToken = await subUser(["leave.view", "leave.create", "expense.view", "expense.create", "loan.view"], true, me);
    staff = client(staffToken);
  });

  it("gives a file back byte for byte", async () => {
    // Every byte value, so anything that treats the file as text shows up.
    const content = Buffer.concat([PDF, Buffer.from(Array.from({ length: 300 * 1024 }, (_, i) => i % 256))]);
    const saved = await upload(ownerToken, content, "scan.pdf");
    const back = Buffer.from(await (await open(ownerToken, saved.result.url)).arrayBuffer());
    assert.equal(back.length, content.length);
    assert.ok(back.equals(content));
  });

  it("lists and totals only its own records, whatever is asked for", async () => {
    for (const query of ["", `?employeeId=${other}`, "?departmentId=000000000000000000000000"]) {
      const rows = rowsOf(await staff.ok("GET", `/leave${query}`));
      assert.deepEqual(rows.map((r: any) => String(r.employeeId)), [me], query);
    }
    assert.equal((await staff.ok("GET", "/leave/summary")).total, 1);
  });

  it("cannot approve its own claim or mark its own attendance", async () => {
    const employeeId = await newEmployee(owner);
    const self = client(await subUser(["expense.view", "expense.create", "attendance.view", "attendance.create"], true, employeeId));
    const claim = (await self.ok("POST", "/expense", { expenseType: "travel_transportation", expenseDate: recently, amount: 100, appliedVia: "hr" })) as any;
    assert.match(claim.approvalStatus, /^Pending/);
    await self.refused("POST", "/attendance", { date: recently, status: "Present" }, /own records/i);
  });

  it("is only offered the pages it can use", async () => {
    const token = await subUser(["leave.view", "salary.view", "provident-fund.view", "performance.view"], true, await newEmployee(owner));
    const reply = (await client(token).ok("GET", "/auth/me")) as any;
    assert.deepEqual(reply.account.permissions, ["leave.view"]);
  });

  it("cannot read or file anything for someone else", async () => {
    await staff.refused("GET", `/leave/${otherLeave}`, undefined, /own records/i);
    await staff.refused("GET", `/leave/employee/${other}`, undefined, /own records/i);
    await staff.refused("GET", `/employee/${other}`, undefined, /own records/i);
    await staff.refused("GET", "/employee", undefined, /own records/i);
    await staff.refused("GET", "/payroll-run", undefined, /own records/i);
    // Another employee's leave waiting for HR is neither listed nor counted.
    await owner.ok("POST", "/leave", { employeeId: other, leaveTypeId, fromDate: `${year}-04-06`, toDate: `${year}-04-06`, appliedVia: "employee" });
    const reply = (await staff.ok("GET", "/approvals/pending?bucket=hr")) as any;
    assert.equal(rowsOf(reply).length, 0);
    assert.equal(reply.counts?.hr ?? 0, 0);
    await staff.refused("POST", "/leave", { employeeId: other, leaveTypeId, fromDate: `${year}-03-01`, toDate: `${year}-03-01`, appliedVia: "hr" }, /own records/i);
  });

  it("files for itself without naming itself, through the approval chain", async () => {
    await staff.ok("GET", `/employee/${me}`);
    const leave = await staff.ok("POST", "/leave", { leaveTypeId, fromDate: `${year}-03-02`, toDate: `${year}-03-02`, reason: "Own", appliedVia: "hr" });
    assert.equal(String(leave.employeeId), me);
    assert.match(leave.status, /^Pending/);
  });

  it("keeps uploads private and checks what the file really is", async () => {
    const bad = await upload(ownerToken, Buffer.from("<script>alert(1)</script>"), "resume.pdf");
    assert.equal(bad.success, false);

    const saved = await upload(ownerToken, PDF, "resume.pdf");
    assert.equal(saved.success, true, saved.message);
    const { url } = saved.result;
    await owner.ok("PUT", `/employee/${other}`, { documents: { resume: { name: "resume.pdf", url } } });

    assert.equal((await open(ownerToken, url)).headers.get("content-type"), "application/pdf");
    assert.equal(((await (await open(staffToken, url)).json()) as any).success, false, "another employee's paper");
    assert.equal((await fetch(`${baseUrl}/api${url}`)).headers.get("content-type")?.includes("json"), true, "no token");
    assert.equal(((await (await open((await newTenant()).token, url)).json()) as any).success, false, "another company");

    // Pointing an own claim at someone else's paper must not open it.
    await staff.refused("POST", "/expense", { expenseType: "Other", expenseDate: `${year - 1}-01-05`, amount: 5, appliedVia: "employee", receiptUrl: url }, /own records/i);

    const mine = await upload(staffToken, PDF, "receipt.pdf");
    assert.equal(mine.success, true, mine.message);
    assert.equal((await open(staffToken, mine.result.url)).headers.get("content-type"), "application/pdf");
  });
});
