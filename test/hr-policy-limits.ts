import { before, describe, it } from "node:test";
import { Client, newTenant } from "./helpers/api";
import { rejects } from "./helpers/hr";

describe("attendance policy limits", () => {
  let owner: Client;
  const policy = (extra: Record<string, unknown> = {}, rules: Record<string, unknown> = {}) => ({ name: "Office", implementedDate: "2026-01-01", salaryCalculationDays: 30, rules, ...extra });
  before(async () => {
    owner = await newTenant();
  });

  it("negative and boundary: bad names, notes and numbers are refused", async () => {
    for (const body of [policy({ name: "x".repeat(101) }), policy({ notes: "x".repeat(1001) }), policy({}, { lateGraceMinutes: 1441 }), policy({}, { earlyGraceMinutes: -1 }),
      policy({}, { deductionPerMinute: 1_000_000_000 }), policy({}, { halfDayBelowHours: 25 }), policy({ salaryCalculationDays: 32 }), policy({ implementedDate: "junk" })]) {
      await rejects(owner, "POST", "/attendance-policy", body);
    }
  });

  it("positive: the largest allowed values are saved", async () => {
    await owner.ok("POST", "/attendance-policy", policy({ name: "x".repeat(100) }, { lateGraceMinutes: 1440 }));
  });
});
