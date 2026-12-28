import assert from "node:assert/strict";
import { randomBytes } from "crypto";
import { before, describe, it } from "node:test";
import { Client, client, idOf, login, request, today } from "./helpers/api";
import { SUPER_ADMIN } from "./helpers/server";

describe("wrong password lock", () => {
  const stamp = Date.now();
  const password = `Aa1!${randomBytes(9).toString("hex")}`;
  const merchantEmail = `lock-m${stamp}@autotest.local`;
  const staff = [`lock-a${stamp}@autotest.local`, `lock-b${stamp}@autotest.local`];
  const staffIds: string[] = [];
  let superAdmin: Client;
  let merchant: Client;
  let merchantId: string;

  const attempt = (email: string, secret = password) =>
    request("POST", "/auth/login", undefined, { email, password: secret });
  const lockOut = async (email: string) => {
    for (let i = 0; i < 5; i++) await attempt(email, "Wrong-pass-1!");
  };

  before(async () => {
    superAdmin = client(await login(SUPER_ADMIN.email, SUPER_ADMIN.password));
    merchantId = idOf(
      await superAdmin.ok("POST", "/merchant", {
        name: "Lock Shop",
        companyName: "Lock Shop",
        email: merchantEmail,
        password,
        currency: "SAR",
        country: "Saudi Arabia",
        businessCategory: "Retail",
        portalExpiryDate: `${new Date().getFullYear() + 1}-12-31`,
      })
    );
    merchant = client(await login(merchantEmail, password));
    await merchant.ok("POST", "/setup/complete", { openingDate: today(), cashOpeningBalance: 0, bankOpeningBalance: 0, vat: { vatRegistered: false } });
    const role = await merchant.ok("POST", "/role", { role_name: "Staff", permissions: ["sales-customer.view"], status: "active" });
    for (const email of staff) {
      staffIds.push(idOf(await merchant.ok("POST", "/user", { first_name: "Staff", email, password, roleId: idOf(role), status: "active" })));
    }
  });

  it("locks only the merchant, not the merchant's users", async () => {
    await lockOut(merchantEmail);
    assert.equal((await attempt(merchantEmail)).success, false, "owner is locked");
    for (const email of staff) assert.equal((await attempt(email)).success, true, "staff still sign in");
  });

  it("lets the super admin unlock the merchant", async () => {
    await superAdmin.ok("PATCH", `/merchant/${merchantId}/unlock`, { reason: "Checked" });
    assert.equal((await attempt(merchantEmail)).success, true);
  });

  it("locks one user alone and lets the owner unlock them", async () => {
    await lockOut(staff[0]);
    assert.equal((await attempt(staff[0])).success, false, "this user is locked");
    assert.equal((await attempt(staff[1])).success, true);
    assert.equal((await attempt(merchantEmail)).success, true);
    await merchant.ok("PATCH", `/user/${staffIds[0]}/unlock`, {});
    assert.equal((await attempt(staff[0])).success, true);
  });

  it("says so when there is nothing to unlock", async () => {
    await merchant.refused("PATCH", `/user/${staffIds[1]}/unlock`, {}, /not locked/i);
  });
});
