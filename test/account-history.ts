import assert from "node:assert/strict";
import { randomBytes } from "crypto";
import { before, describe, it } from "node:test";
import { Client, client, idOf, login, rowsOf, request, today } from "./helpers/api";
import { SUPER_ADMIN } from "./helpers/server";

describe("account history", () => {
  let superAdmin: Client;
  let adminId: string;
  const email = `history${Date.now()}@autotest.local`;
  const password = `Aa1!${randomBytes(9).toString("hex")}`;

  before(async () => {
    superAdmin = client(await login(SUPER_ADMIN.email, SUPER_ADMIN.password));
    const created = await superAdmin.ok("POST", "/admin", {
      name: "History Owner",
      companyName: "History Co",
      email,
      password,
      currency: "SAR",
      country: "Saudi Arabia",
      portalExpiryDate: `${new Date().getFullYear() + 1}-12-31`,
    });
    adminId = idOf(created);
  });

  const history = async (query = "") => superAdmin.ok("GET", `/admin/${adminId}/history${query}`);

  it("refuses to switch an account off without a reason", async () => {
    await superAdmin.refused("PATCH", `/admin/${adminId}/deactivate`, {}, /reason/i);
  });

  it("records what happened, why and who did it, newest first", async () => {
    await superAdmin.ok("PATCH", `/admin/${adminId}/deactivate`, { reason: "Customer asked" });
    await superAdmin.ok("PATCH", `/admin/${adminId}/activate`, { reason: "Came back" });
    for (let i = 0; i < 5; i++) await request("POST", "/auth/login", undefined, { email, password: "Wrong-pass-1!" });
    await superAdmin.ok("PATCH", `/admin/${adminId}/unlock`, { reason: "Verified by phone" });
    await superAdmin.ok("POST", `/admin/${adminId}/payment`, {
      amount: 500,
      method: "Cash",
      date: today(),
      expiryDate: `${new Date().getFullYear() + 2}-01-31`,
    });

    const rows = rowsOf(await history("?limit=50"));
    assert.deepEqual(
      rows.map((r: any) => r.type),
      ["payment", "unlocked", "locked", "activated", "deactivated", "created"]
    );
    assert.equal(rows[4].reason, "Customer asked");
    assert.ok(rows[4].actorName, "who did it");
    assert.equal(rows[2].actorName, null, "the system locked it");
    assert.ok(rows[2].lockedUntil);
    assert.equal(rows[0].amount, 500);
  });

  it("is paged", async () => {
    const second = await history("?page=2&limit=4");
    assert.equal(rowsOf(second).length, 2);
  });
});
