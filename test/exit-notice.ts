import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

describe("employee exit", () => {
  it("keeps the notice period it was started with", async () => {
    const owner = await newTenant();
    const employeeId = await newEmployee(owner);
    // Within a year from today, whatever day this runs on.
    const lastWorkingDay = new Date(Date.now() + 300 * 86400000).toISOString().slice(0, 10);
    const exit = await owner.ok("POST", "/offboarding", { employeeId, exitType: "Resignation", reason: "Leaving", noticePeriodDays: 30, lastWorkingDay });
    assert.equal((await owner.ok("GET", `/offboarding/${exit.id}`)).noticePeriodDays, 30);
  });
});
