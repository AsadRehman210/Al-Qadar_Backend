import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { Client, client, idOf, login, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

describe("attendance requests", () => {
  let owner: Client;
  let worker: string;
  let boss: string;

  const listed = async (id: string) => (await owner.ok("GET", "/attendance-request?limit=100")).find((r: any) => r.id === id);
  const ask = (body: Record<string, unknown>) =>
    owner.ok("POST", "/attendance-request", { employeeId: worker, date: daysAgo(1), checkIn: "09:00", checkOut: "17:00", reason: "Forgot", ...body });
  const recordOn = async (date: string) =>
    (await owner.send("GET", `/attendance?employeeId=${worker}&startDate=${date}&endDate=${date}`)).result?.[0];

  before(async () => {
    owner = await newTenant();
    worker = await newEmployee(owner);
    boss = await newEmployee(owner);
    const weekly_schedule = DAYS.map((day) => ({ day, isWorking: true, start: "09:00", end: "17:00" }));
    await owner.ok("PUT", `/employee/${worker}`, { weekly_schedule, managerEmployeeId: boss });
  });

  it("changes attendance only after the manager and then HR approve", async () => {
    const id = idOf(await ask({}));
    assert.equal((await listed(id)).status, "Pending Manager");
    await owner.refused("PATCH", `/attendance-request/${id}/hr-approve`, {}, /not waiting for HR/);
    await owner.ok("PATCH", `/attendance-request/${id}/manager-approve`, {});
    assert.equal((await listed(id)).status, "Pending HR");
    assert.equal(await recordOn(daysAgo(1)), undefined);
    await owner.ok("PATCH", `/attendance-request/${id}/hr-approve`, {});
    assert.equal((await listed(id)).status, "Approved");
    assert.equal((await recordOn(daysAgo(1))).status, "Present");
  });

  it("keeps the time already on record when only the other one is requested", async () => {
    await owner.ok("POST", "/attendance", { employeeId: worker, date: daysAgo(2), checkIn: "09:00" });
    const id = idOf(await ask({ date: daysAgo(2), checkIn: null }));
    await owner.ok("PATCH", `/attendance-request/${id}/manager-approve`, {});
    await owner.ok("PATCH", `/attendance-request/${id}/hr-approve`, {});
    const record = await recordOn(daysAgo(2));
    assert.deepEqual([record.checkIn, record.checkOut, record.status], ["09:00", "17:00", "Present"]);
  });

  it("stops at the back-date limit, which the policy can change", async () => {
    await owner.refused("POST", "/attendance-request", { employeeId: worker, date: daysAgo(8), checkIn: "09:00", reason: "Forgot" }, /last 3 working days/);
    await owner.ok("POST", "/attendance-policy", { name: "Longer", implementedDate: daysAgo(30), rules: { requestBackDays: 31 } });
    await ask({ date: daysAgo(8) });
  });

  it("refuses a second request for a day, and lets a rejected or cancelled one be made again", async () => {
    const id = idOf(await ask({ date: daysAgo(3) }));
    await owner.refused("POST", "/attendance-request", { employeeId: worker, date: daysAgo(3), checkIn: "09:00", reason: "Again" }, /already waiting/);
    await owner.ok("PATCH", `/attendance-request/${id}/manager-reject`, { comments: "Not at work" });
    assert.equal((await listed(id)).status, "Rejected");
    const next = idOf(await ask({ date: daysAgo(3) }));
    await owner.ok("PATCH", `/attendance-request/${next}/cancel`, {});
    assert.equal(await recordOn(daysAgo(3)), undefined);
  });

  it("lets an employee ask only for themself and a manager decide only their own team", async () => {
    const signIn = async (name: string, employeeId: string) => {
      const role = await owner.ok("POST", "/role", {
        role_name: name,
        permissions: ["attendance-request.view", "attendance-request.create"],
        status: "active",
      });
      const email = `${name.toLowerCase()}@autotest.local`;
      const password = `Aa1!${randomBytes(9).toString("hex")}`;
      await owner.ok("POST", "/user", { first_name: name, email, password, roleId: idOf(role), status: "active", employeeId });
      return client(await login(email, password));
    };
    const me = await signIn("Worker", worker);
    const lead = await signIn("Lead", boss);

    await me.refused("POST", "/attendance-request", { employeeId: boss, date: daysAgo(1), checkIn: "09:00", reason: "Theirs" }, /your own/);
    const id = idOf(await me.ok("POST", "/attendance-request", { date: daysAgo(1), checkIn: "09:00", reason: "Mine" }));
    const seenBy = async (who: Client) => (await who.ok("GET", "/attendance-request?limit=100")).find((r: any) => r.id === id);

    assert.equal((await seenBy(me)).canManagerDecide, false);
    await me.refused("PATCH", `/attendance-request/${id}/manager-approve`, {}, /own/i);
    assert.equal((await seenBy(lead)).canManagerDecide, true);
    await lead.ok("PATCH", `/attendance-request/${id}/manager-approve`, {});
    await lead.refused("PATCH", `/attendance-request/${id}/hr-approve`, {}, /permission|denied/i);
    assert.equal((await seenBy(lead)).canHrDecide, false);
  });

  it("keeps another company out", async () => {
    const stranger = await newTenant();
    const id = idOf(await ask({ date: daysAgo(0) }));
    await stranger.refused("PATCH", `/attendance-request/${id}/manager-approve`, {}, /not found/i);
    await stranger.refused("POST", "/attendance-request", { employeeId: worker, date: daysAgo(1), checkIn: "09:00", reason: "Mine" }, /.*/);
  });
});
