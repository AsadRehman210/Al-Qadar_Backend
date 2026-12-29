import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

describe("employee exit", () => {
  it("keeps the notice period it was started with", async () => {
    const owner = await newTenant();
    const employeeId = await newEmployee(owner);
    const lastWorkingDay = `${new Date().getFullYear() + 1}-01-31`;
    const exit = await owner.ok("POST", "/offboarding", { employeeId, exitType: "Resignation", reason: "Leaving", noticePeriodDays: 30, lastWorkingDay });
    assert.equal((await owner.ok("GET", `/offboarding/${exit.id}`)).noticePeriodDays, 30);
  });
});
