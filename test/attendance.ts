import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const keyOf = (date: string) => DAY_KEYS[new Date(date).getUTCDay()];
const daysAgo = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

describe("attendance", () => {
  let owner: Client;
  let employeeId: string;
  let workingDays: string[];
  let offDay: string;

  before(async () => {
    owner = await newTenant();
    employeeId = await newEmployee(owner); // default week: 09:00-18:00, Fri and Sat off
    const past = Array.from({ length: 30 }, (_, i) => daysAgo(i + 1));
    workingDays = past.filter((d) => !["fri", "sat"].includes(keyOf(d)));
    offDay = past.find((d) => keyOf(d) === "fri")!;
    await owner.ok("POST", "/attendance-policy", {
      name: "Office",
      implementedDate: daysAgo(200),
      rules: { lateGraceMinutes: 15, earlyGraceMinutes: 15 },
    });
  });

  const mark = (date: string, times: Record<string, unknown>) =>
    owner.ok("POST", "/attendance", { employeeId, date, status: "Present", ...times });

  it("counts lateness even when there is no check-out", async () => {
    const day = await mark(workingDays[0], { checkIn: "11:00" });
    assert.equal(day.lateMinutes, 105);
    assert.equal(day.earlyLeaveMinutes, 0);
  });

  it("forgets the lateness when the times are cleared", async () => {
    const day = await mark(workingDays[1], { checkIn: "10:00", checkOut: "18:00" });
    const edited = await owner.ok("PUT", `/attendance/${idOf(day)}`, { status: "Absent", checkIn: null, checkOut: null });
    assert.equal(edited.lateMinutes, 0);
  });

  it("measures a night shift across midnight", async () => {
    // Hired with night hours: a later schedule change only applies from that day.
    const other = await owner.ok("GET", `/employee/${employeeId}`);
    const nightWorker = idOf(
      await owner.ok("POST", "/employee", {
        first_name: "Night",
        departmentId: other.departmentId,
        designationId: other.designationId,
        joining_date: daysAgo(100),
        weekly_schedule: DAY_KEYS.map((day) => ({ day, isWorking: true, start: "22:00", end: "06:00" })),
      }),
    );
    const body = { employeeId: nightWorker, status: "Present", shiftType: "Night" };
    const late = await owner.ok("POST", "/attendance", { ...body, date: daysAgo(1), checkIn: "00:30", checkOut: "06:00" });
    assert.equal(late.lateMinutes, 135);
    const early = await owner.ok("POST", "/attendance", { ...body, date: daysAgo(2), checkIn: "21:50", checkOut: "04:00" });
    assert.equal(early.lateMinutes, 0);
    assert.equal(early.earlyLeaveMinutes, 105);
  });

  it("skips days off in bulk, keeps own times and says what was skipped", async () => {
    const other = await newEmployee(owner);
    const reply = await owner.send("POST", "/attendance/bulk", {
      employeeIds: [other],
      startDate: offDay,
      endDate: offDay,
      status: "Present",
      employeeTimes: { [other]: { checkIn: "09:00", checkOut: "18:00" } },
    });
    assert.match(String(reply.message), /saved: 0\. Skipped: 0 already marked, 1 weekly off/);

    const body = { employeeIds: [other], startDate: workingDays[2], endDate: workingDays[2], status: "Present" };
    const first = await owner.send("POST", "/attendance/bulk", { ...body, employeeTimes: { [other]: { checkIn: "09:40", checkOut: "18:00" } } });
    assert.match(String(first.message), /saved: 1\./);
    assert.equal(first.result[0].lateMinutes, 25);
    const again = await owner.send("POST", "/attendance/bulk", body);
    assert.match(String(again.message), /saved: 0\. Skipped: 1 already marked/);
  });
});

describe("attendance policy history", () => {
  let owner: Client;
  let employeeId: string;
  let firstId: string;

  before(async () => {
    owner = await newTenant();
    employeeId = await newEmployee(owner);
    firstId = idOf(
      await owner.ok("POST", "/attendance-policy", {
        name: "Office",
        implementedDate: daysAgo(100),
        rules: { lateGraceMinutes: 15, deductionPerMinute: 2 },
      }),
    );
  });

  it("keeps the old rules when a rule changes, and records what changed", async () => {
    const edited = await owner.ok("PUT", `/attendance-policy/${firstId}`, {
      name: "Office",
      implementedDate: daysAgo(100),
      rules: { lateGraceMinutes: 10 },
    });
    assert.notEqual(idOf(edited), firstId);
    assert.equal(edited.rules.lateGraceMinutes, 10);
    assert.equal(edited.rules.deductionPerMinute, 2, "a rule that was not sent keeps its value");

    const old = await owner.ok("GET", `/attendance-policy/${firstId}`);
    assert.equal(old.rules.lateGraceMinutes, 15);
    assert.ok(old.endDate, "the old version is closed");

    const [entry] = edited.changeLog;
    assert.ok(entry.byName);
    assert.deepEqual(entry.changes.find((c: any) => c.field === "lateGraceMinutes"), { field: "lateGraceMinutes", from: 15, to: 10 });
    await owner.refused("PUT", `/attendance-policy/${firstId}`, { name: "Old" }, /superseded/i);
  });

  it("never lets an edit reach today or an earlier day", async () => {
    const current = await owner.ok("GET", "/attendance-policy/current");
    assert.equal(String(current.implementedDate).slice(0, 10), daysAgo(-1), "a rule change starts tomorrow");
    for (const implementedDate of [daysAgo(0), daysAgo(30)]) {
      await owner.refused("PUT", `/attendance-policy/${idOf(current)}`, { implementedDate, rules: { lateGraceMinutes: 0 } }, /tomorrow/i);
    }
  });

  it("replaces a policy from tomorrow only", async () => {
    const stranger = await newTenant();
    await stranger.ok("POST", "/attendance-policy", { name: "First", implementedDate: daysAgo(30), rules: {} });
    for (const implementedDate of [daysAgo(0), daysAgo(5)]) {
      await stranger.refused("POST", "/attendance-policy", { name: "Second", implementedDate, rules: {} }, /tomorrow/i);
    }
    await stranger.ok("POST", "/attendance-policy", { name: "Second", implementedDate: daysAgo(-1), rules: {} });
  });

  it("edits a version that has not started in place and a rename without a new version", async () => {
    const current = await owner.ok("GET", "/attendance-policy/current");
    const again = await owner.ok("PUT", `/attendance-policy/${idOf(current)}`, { rules: { lateGraceMinutes: 5 } });
    assert.equal(idOf(again), idOf(current));
    assert.equal(again.changeLog.length, 2);
    const renamed = await owner.ok("PUT", `/attendance-policy/${idOf(current)}`, { name: "Head office" });
    assert.equal(idOf(renamed), idOf(current));
    const unchanged = await owner.ok("PUT", `/attendance-policy/${idOf(current)}`, { name: "Head office" });
    assert.equal(unchanged.changeLog.length, 3, "saving nothing new adds no entry");
  });

  it("measures each day with the version in force on it", async () => {
    const monthBack = Array.from({ length: 10 }, (_, i) => daysAgo(i + 1)).find((d) => !["fri", "sat"].includes(keyOf(d)))!;
    const past = await owner.ok("POST", "/attendance", { employeeId, date: monthBack, status: "Present", checkIn: "09:30", checkOut: "18:00" });
    assert.equal(past.lateMinutes, 15, "yesterday's rules allowed 15 minutes");
  });
});
