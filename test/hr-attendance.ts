import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { listed, rejects, staffSetup } from "./helpers/hr";

const iso = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => iso(new Date(Date.now() - n * 864e5));
// The default week is off on Friday and Saturday.
const working = Array.from({ length: 60 }, (_, i) => daysAgo(i + 1)).filter((d) => ![5, 6].includes(new Date(d).getUTCDay()));
const id24 = "0123456789abcdef01234567";

describe("attendance screens: refusals, limits and totals", () => {
  let owner: Client;
  let stranger: Client;
  let employeeId: string;

  before(async () => {
    owner = await newTenant();
    stranger = await newTenant();
    const staff = await staffSetup(owner, "Att");
    employeeId = await staff.hire("Asim");
  });

  const day = (date: string, extra: Record<string, unknown> = {}) => ({ employeeId, date, checkIn: "09:00", checkOut: "18:00", ...extra });

  it("refuses times and dates that are not real", async () => {
    for (const bad of [
      day(working[0], { checkIn: "25:00" }),
      day(working[0], { checkIn: "9am" }),
      day(working[0], { checkOut: "18:75" }),
      day("2025-02-30"),
      day("not-a-date"),
      day(daysAgo(-2)),
      day("2024-12-31"),
      day(working[0], { employeeId: id24 }),
      day(working[0], { employeeId: "abc" }),
      day(working[0], { notes: "x".repeat(1001) }),
      day(working[0], { shiftType: "Sometimes" }),
      day(working[0], { checkIn: "18:00", checkOut: "09:00" }),
    ]) {
      await rejects(owner, "POST", "/attendance", bad);
    }
    assert.equal((await listed(owner, `/attendance?employeeId=${employeeId}`)).length, 0);
  });

  it("refuses a bulk mark with a reversed, unreadable or endless range", async () => {
    const bulk = (startDate: string, endDate: string) => ({ employeeIds: [employeeId], startDate, endDate, checkIn: "09:00", checkOut: "18:00" });
    await rejects(owner, "POST", "/attendance/bulk", bulk(working[0], working[3]));
    await rejects(owner, "POST", "/attendance/bulk", bulk("soon", working[0]));
    await rejects(owner, "POST", "/attendance/bulk", bulk("1900-01-01", working[0]));
    await rejects(owner, "POST", "/attendance/bulk", { ...bulk(working[3], working[0]), checkIn: "99:99" });
  });

  it("counts a marked day in the month summary and lets it be deleted", async () => {
    const date = working[1];
    const saved = await owner.ok("POST", "/attendance", day(date, { notes: "x".repeat(1000) }));
    const [year, month] = date.split("-");
    const summary = await owner.ok("GET", `/attendance/summary/${employeeId}?month=${month}&year=${year}`);
    assert.ok(Number(summary.present ?? summary.presentDays ?? summary.Present) >= 1, JSON.stringify(summary));
    await rejects(owner, "GET", `/attendance/summary/${employeeId}?month=13&year=${year}`);
    await rejects(owner, "GET", `/attendance/summary/${employeeId}?month=${month}&year=abc`);
    await owner.ok("GET", "/attendance/today-stats");

    for (const bad of [{ checkIn: "24:00" }, { notes: "x".repeat(1001) }, { date: daysAgo(-1) }, { date: "junk" }]) {
      await rejects(owner, "PUT", `/attendance/${idOf(saved)}`, bad);
    }
    await rejects(stranger, "GET", `/attendance/${idOf(saved)}`);
    await rejects(stranger, "PUT", `/attendance/${idOf(saved)}`, { notes: "mine now" });
    await rejects(stranger, "DELETE", `/attendance/${idOf(saved)}`);
    await rejects(owner, "GET", "/attendance/abc");
    await owner.ok("DELETE", `/attendance/${idOf(saved)}`);
    await rejects(owner, "DELETE", `/attendance/${idOf(saved)}`);
    // The day is free again after a delete.
    await owner.ok("POST", "/attendance", day(date));
  });

  it("refuses bad requests and lets HR turn one down", async () => {
    const ask = (extra: Record<string, unknown> = {}) => ({ employeeId, date: working[0], checkIn: "09:00", reason: "Forgot to check in", ...extra });
    for (const bad of [{ reason: "ab" }, { reason: "x".repeat(501) }, { checkIn: "7pm" }, { date: "junk" }, { date: daysAgo(-1) }, { checkIn: "" }]) {
      await rejects(owner, "POST", "/attendance-request", ask(bad));
    }
    const made = idOf(await owner.ok("POST", "/attendance-request", ask({ reason: "x".repeat(500) })));
    await rejects(owner, "POST", "/attendance-request", ask());
    await rejects(stranger, "PATCH", `/attendance-request/${made}/manager-approve`, {});
    // Entered by HR for someone with no manager, so it waits for HR only.
    await rejects(owner, "PATCH", `/attendance-request/${made}/manager-approve`, {});
    await owner.ok("PATCH", `/attendance-request/${made}/hr-reject`, { reason: "No proof", comments: "No proof" });
    await rejects(owner, "PATCH", `/attendance-request/${made}/hr-approve`, {});
    await rejects(owner, "PATCH", `/attendance-request/${made}/cancel`, {});
  });
});
