import assert from "node:assert/strict";
import { randomBytes } from "crypto";
import { before, describe, it } from "node:test";
import { Client, client, idOf, login, newTenant, today } from "./helpers/api";
import { accountBalance, assertBalanced, newEmployee } from "./helpers/books";

describe("assets", () => {
  let owner: Client;
  let categoryId: string;

  before(async () => {
    owner = await newTenant();
    categoryId = idOf(await owner.ok("POST", "/asset-category", { code: "IT", name: "Computers" }));
  });

  it("registers an opening asset and keeps the books balanced", async () => {
    const asset = await owner.ok("POST", "/asset", {
      name: "Laptop",
      categoryId,
      acquisitionType: "opening",
      purchaseDate: today(),
      purchaseCost: 3000,
      currentValue: 3000,
      usefulLifeYears: 3,
    });
    assert.equal(asset.purchaseCost, 3000);
    await assertBalanced(owner);
  });

  it("keeps an employee who still holds an asset from being deleted", async () => {
    const employeeId = await newEmployee(owner);
    const asset = await owner.ok("POST", "/asset", { name: "Phone", categoryId, acquisitionType: "opening", purchaseDate: today(), purchaseCost: 500, currentValue: 500, usefulLifeYears: 3 });
    await owner.ok("POST", `/asset/${idOf(asset)}/assign`, { employeeId, assignedDate: today() });
    await owner.refused("DELETE", `/employee/${employeeId}`, undefined, /company assets assigned/);
    await owner.ok("POST", `/asset/${idOf(asset)}/return`, { returnDate: today() });
    await owner.ok("DELETE", `/employee/${employeeId}`);
  });

  it("refuses a negative cost", async () => {
    const reply = await owner.send("POST", "/asset", { name: "Desk", categoryId, acquisitionType: "opening", purchaseDate: today(), purchaseCost: -1 });
    assert.equal(reply.success, false);
  });
});

describe("leave", () => {
  let owner: Client;
  let employeeId: string;
  let leaveTypeId: string;

  before(async () => {
    owner = await newTenant();
    employeeId = await newEmployee(owner);
    leaveTypeId = idOf(await owner.ok("POST", "/leave-type", { name: "Annual", daysPerYear: 2 }));
  });

  // Seven calendar days always hold more working days than the two allowed.
  const year = new Date().getFullYear() + (new Date().getMonth() === 11 ? 1 : 0);
  const apply = (fromDate: string, toDate: string) => ({ employeeId, leaveTypeId, fromDate, toDate, appliedVia: "hr" });

  it("refuses more days than the balance", async () => {
    await owner.refused("POST", "/leave", apply(`${year}-03-01`, `${year}-03-07`), /balance|exceed|days|enough/i);
  });

  it("refuses a range that ends before it starts", async () => {
    const reply = await owner.send("POST", "/leave", apply(`${year}-03-05`, `${year}-03-01`));
    assert.equal(reply.success, false);
  });
});

describe("sub-user permissions", () => {
  let owner: Client;
  let staff: Client;
  let userId: string;

  before(async () => {
    owner = await newTenant();
    const role = await owner.ok("POST", "/role", { role_name: "Viewer", permissions: ["sales-customer.view"], status: "active" });
    const email = "viewer@autotest.local";
    const password = `Aa1!${randomBytes(9).toString("hex")}`;
    userId = idOf(await owner.ok("POST", "/user", { first_name: "Viewer", email, password, roleId: idOf(role), status: "active" }));
    staff = client(await login(email, password));
  });

  it("allows what the role grants and refuses the rest", async () => {
    const list = await staff.send("GET", "/sales/customer");
    assert.doesNotMatch(String(list.message), /permission|denied/i);
    await staff.refused("POST", "/sales/customer", { name: "Nope", phone: "+923300000999", address: "x" }, /permission|denied|access/i);
    await staff.refused("GET", "/finance/reports/trial-balance", undefined, /permission|denied|access/i);
    await staff.refused("POST", "/finance/business-expense", { amount: 1 }, /permission|denied|access/i);
    assert.equal(await accountBalance(owner, "1000"), 10000);
  });

  it("applies the same rules under the versioned address", async () => {
    await owner.ok("GET", "/v1/finance/reports/trial-balance");
    for (const path of ["/v1/finance/reports/trial-balance", "/V1/finance/reports/trial-balance"]) {
      await staff.refused("GET", path, undefined, /permission|denied|access/i);
    }
    await staff.refused("POST", "/v1/sales/customer", { name: "Nope", phone: "+923300000998", address: "x" }, /permission|denied|access/i);
  });

  it("locks the user out as soon as they are deactivated", async () => {
    await owner.ok("PATCH", `/user/${userId}/deactivate`, {});
    const reply = await staff.send("GET", "/sales/customer");
    assert.equal(reply.success, false);
    assert.match(String(reply.message), /deactivat|inactive/i);
  });
});
