import assert from "node:assert/strict";
import mongoose from "mongoose";
import { describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";
import { DB_ADDRESS } from "./helpers/server";

const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const d = (value: unknown) => String(value).slice(0, 10);

const company = async (rules: Record<string, unknown> = { lateGraceMinutes: 10 }, start = day(-90)) => {
  const owner = await newTenant();
  const first = await owner.ok("POST", "/attendance-policy", { name: "A", implementedDate: start, rules });
  return { owner, first: idOf(first) };
};
const put = (owner: Client, id: string, body: Record<string, unknown>) => owner.ok("PUT", `/attendance-policy/${id}`, body);
const all = async (owner: Client): Promise<any[]> =>
  [...(await owner.ok("GET", "/attendance-policy"))].sort((a, b) => d(a.implementedDate).localeCompare(d(b.implementedDate)));

// One open version, and each closed one ends the day before the next begins.
const assertChain = async (owner: Client) => {
  const list = await all(owner);
  assert.equal(list.filter((p) => !p.endDate).length, 1, `one open version: ${JSON.stringify(list.map((p) => [d(p.implementedDate), d(p.endDate)]))}`);
  list.slice(0, -1).forEach((p, i) => {
    const next = new Date(new Date(d(p.endDate)).getTime() + 86400000).toISOString().slice(0, 10);
    assert.equal(next, d(list[i + 1].implementedDate), "no gap and no overlap");
  });
};

describe("attendance policy: dates", () => {
  it("edits a running version only from tomorrow, or any later date", async () => {
    const { owner, first } = await company();
    for (const implementedDate of [day(0), day(-1), day(-200)]) {
      await owner.refused("PUT", `/attendance-policy/${first}`, { implementedDate, rules: { lateGraceMinutes: 1 } }, /tomorrow/i);
    }
    const made = await put(owner, first, { implementedDate: day(40), rules: { lateGraceMinutes: 1 } });
    assert.equal(d(made.implementedDate), day(40));
    await assertChain(owner);
  });

  it("moves a waiting version earlier or later, never to today or before", async () => {
    const { owner, first } = await company();
    const waiting = idOf(await put(owner, first, { implementedDate: day(10), rules: { lateGraceMinutes: 1 } }));
    for (const implementedDate of [day(0), day(-5), day(-200)]) {
      await owner.refused("PUT", `/attendance-policy/${waiting}`, { implementedDate }, /tomorrow/i);
    }
    for (const implementedDate of [day(30), day(1), day(5)]) {
      assert.equal(d((await put(owner, waiting, { implementedDate })).implementedDate), implementedDate);
      await assertChain(owner);
    }
  });

  it("keeps a running version's start date on a rename", async () => {
    const { owner, first } = await company();
    const renamed = await put(owner, first, { name: "Renamed", implementedDate: day(1) });
    assert.equal(idOf(renamed), first);
    assert.equal(d(renamed.implementedDate), day(-90));
    await assertChain(owner);
  });

  it("replaces only from tomorrow, and after a waiting version", async () => {
    const { owner } = await company();
    const body = (implementedDate: string) => ({ name: "B", implementedDate, rules: {} });
    for (const date of [day(0), day(-30)]) await owner.refused("POST", "/attendance-policy", body(date), /tomorrow/i);
    await owner.ok("POST", "/attendance-policy", body(day(5)));
    await owner.refused("POST", "/attendance-policy", body(day(5)), /after/i);
    await owner.refused("POST", "/attendance-policy", body(day(3)), /after/i);
    await owner.ok("POST", "/attendance-policy", body(day(6)));
    await assertChain(owner);
  });

  it("refuses dates that are not real, with a clear reason", async () => {
    const { owner, first } = await company();
    for (const implementedDate of ["abc", "2027-02-30", "2027-13-01"]) {
      for (const [method, path] of [["POST", "/attendance-policy"], ["PUT", `/attendance-policy/${first}`]] as const) {
        const message = await owner.refused(method, path, { name: "X", implementedDate, rules: { lateGraceMinutes: 2 } }, /./);
        assert.doesNotMatch(String(JSON.stringify(message)), /unexpected|something went wrong/i, `${method} ${implementedDate}`);
      }
    }
    await assertChain(owner);
  });
});

describe("attendance policy: rules", () => {
  it("starts a new version for every rule that can be changed", async () => {
    const changes: Record<string, unknown>[] = [
      { alwaysPresent: true }, { lateGraceMinutes: 3 }, { earlyGraceMinutes: 4 }, { deductionMode: "salary" },
      { deductionPerMinute: 7 }, { managerApprovalEnabled: true }, { managerLateFullDay: true }, { managerEarlyFullDay: true },
      { halfDayBelowHours: 4 }, { absentBelowHours: 2 }, { requestBackDays: 9 },
    ];
    for (const rules of [...changes, null]) {
      const { owner, first } = await company({ lateGraceMinutes: 10 });
      const made = await put(owner, first, rules ? { rules } : { salaryCalculationDays: 26 });
      assert.notEqual(idOf(made), first, JSON.stringify(rules));
      assert.equal(d(made.implementedDate), day(1));
      const old = await owner.ok("GET", `/attendance-policy/${first}`);
      assert.equal(old.rules.lateGraceMinutes, 10);
      assert.equal(old.salaryCalculationDays, 30);
      await assertChain(owner);
    }
  });

  it("adds nothing when the same values are saved again", async () => {
    const { owner, first } = await company({ lateGraceMinutes: 10 });
    await put(owner, first, { name: "A", implementedDate: day(1), salaryCalculationDays: 30, rules: { lateGraceMinutes: 10 } });
    assert.equal((await all(owner)).length, 1);
  });

  it("refuses impossible numbers and leaves the policy alone", async () => {
    const { owner, first } = await company();
    for (const body of [
      { rules: { lateGraceMinutes: -1 } }, { rules: { deductionPerMinute: -5 } }, { rules: { halfDayBelowHours: 25 } },
      { rules: { halfDayBelowHours: 2, absentBelowHours: 4 } }, { rules: { requestBackDays: 32 } }, { rules: { requestBackDays: 1.5 } },
      { rules: { deductionMode: "twice" } }, { salaryCalculationDays: 0 }, { salaryCalculationDays: 32 },
    ]) {
      await owner.refused("PUT", `/attendance-policy/${first}`, body, /./);
    }
    assert.equal((await all(owner)).length, 1);
  });

  it("keeps another company out", async () => {
    const { owner, first } = await company();
    const stranger = await newTenant();
    await stranger.refused("PUT", `/attendance-policy/${first}`, { rules: { lateGraceMinutes: 0 } }, /./);
    await stranger.refused("GET", `/attendance-policy/${first}`, undefined, /./);
    assert.equal((await all(owner)).length, 1);
  });

  it("keeps one open version when several saves arrive together", async () => {
    const { owner, first } = await company();
    await Promise.allSettled([1, 2, 3, 4].map((n) => owner.ok("PUT", `/attendance-policy/${first}`, { rules: { lateGraceMinutes: n } })));
    await assertChain(owner);
    const other = await company();
    await Promise.allSettled([1, 2, 3, 4].map((n) => other.owner.ok("POST", "/attendance-policy", { name: `N${n}`, implementedDate: day(1), rules: {} })));
    await assertChain(other.owner);
  });
});

describe("attendance policy: versions and salary", () => {
  it("prices each day of a month by the version in force on it", async () => {
    const end = new Date();
    end.setUTCDate(0);
    const month = end.toISOString().slice(0, 7);
    const { owner, first } = await company({ deductionMode: "fixed", deductionPerMinute: 10 });
    const employeeId = await newEmployee(owner);
    await owner.ok("POST", "/salary", { employeeId, basic_salary: 300000, effective_from: `${month}-01` });
    const second = idOf(await put(owner, first, { rules: { deductionPerMinute: 20 } }));

    // What time passing would do: the second version began on the 15th.
    const db = await mongoose.createConnection(DB_ADDRESS).asPromise();
    const set = (id: string, value: Record<string, unknown>) =>
      db.collection("attendance_policy").updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: value });
    await set(second, { implementedDate: new Date(`${month}-15`) });
    await set(first, { endDate: new Date(`${month}-14`) });
    await db.close();

    const employee = await owner.ok("GET", `/employee/${employeeId}`);
    const working = (from: number) => {
      for (let n = from; ; n += 1) {
        const date = `${month}-${String(n).padStart(2, "0")}`;
        const key = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(date).getUTCDay()];
        if (employee.weekly_schedule.find((w: any) => w.day === key)?.isWorking) return date;
      }
    };
    for (const date of [working(5), working(20)]) {
      const marked = await owner.ok("POST", "/attendance", { employeeId, date, checkIn: "09:30", checkOut: "18:00" });
      assert.equal(marked.lateMinutes, 30);
    }
    const run = await owner.ok("POST", "/payroll-run", { month, employeeIds: [employeeId] });
    assert.equal(run.employees[0].lateDeduction, 30 * 10 + 30 * 20);
  });
});
