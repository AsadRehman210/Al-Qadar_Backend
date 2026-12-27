import assert from "node:assert/strict";
import { randomBytes } from "crypto";
import { describe, it } from "node:test";
import { client, login, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";
import { baseUrl, SUPER_ADMIN } from "./helpers/server";

const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const raw = async (method: string, path: string, body?: string, type = "text/plain", headers: Record<string, string> = {}) => {
  const res = await fetch(`${baseUrl}${path}`, { method, body, headers: { ...(body !== undefined ? { "Content-Type": type } : {}), ...headers } });
  return { status: res.status, text: await res.text() };
};

describe("attendance machines", () => {
  it("takes a ZKTeco push and keeps unknown numbers until the employee has them", async () => {
    const owner = await newTenant();
    const worker = await newEmployee(owner);
    const superAdmin = client(await login(SUPER_ADMIN.email, SUPER_ADMIN.password));
    const email = `shop${randomBytes(4).toString("hex")}@autotest.local`;
    const password = `Aa1!${randomBytes(9).toString("hex")}`;
    const merchant = await owner.ok("POST", "/merchant", { name: "Shop", companyName: "Shop Co", email, password, portalExpiryDate: `${new Date().getFullYear() + 1}-12-31` });
    const shop = client(await login(email, password));
    const merchantId = merchant.id || merchant._id;
    await shop.ok("POST", "/setup/complete", { openingDate: daysAgo(0), cashOpeningBalance: 0, bankOpeningBalance: 0, vat: { vatRegistered: false } });

    // An Admin sets up a merchant's machine, never their own; a merchant sets up none.
    await owner.refused("POST", "/attendance-device", { name: "HQ", connection: "zkteco", serialNumber: "HQ0001" }, /company this machine/);
    await shop.refused("POST", "/attendance-device", { name: "Door", connection: "zkteco", serialNumber: "SH0001" }, /only available/);
    await owner.ok("POST", "/attendance-device", { name: "Shop door", connection: "zkteco", serialNumber: "SH0001", merchantId });
    assert.equal((await shop.ok("GET", "/attendance-device"))[0].canEdit, false);

    const adminId = (await superAdmin.ok("GET", "/attendance-device")).find((d: any) => d.serialNumber === "SH0001").adminId;
    await superAdmin.ok("POST", "/attendance-device", { name: "HQ door", connection: "zkteco", serialNumber: "HQ0001", adminId });
    const hq = (await owner.ok("GET", "/attendance-device")).find((d: any) => d.serialNumber === "HQ0001");
    assert.equal(hq.canEdit, false);
    await owner.refused("DELETE", `/attendance-device/${hq.id}`, undefined, /Super Admin/);

    assert.equal((await raw("GET", "/iclock/cdata?SN=NOPE9999&options=all")).status, 403);
    assert.match((await raw("GET", "/iclock/cdata?SN=HQ0001&options=all")).text, /^GET OPTION FROM: HQ0001/);
    const lines = `31\t${daysAgo(1)} 09:00:12\t0\t1\n31\t${daysAgo(1)} 17:30:00\t1\t1\n`;
    assert.equal((await raw("POST", "/iclock/cdata?SN=HQ0001&table=ATTLOG&Stamp=1", lines)).text, "OK: 2");
    assert.equal((await raw("GET", "/iclock/getrequest?SN=HQ0001")).text, "OK");

    const waiting = await owner.ok("GET", `/attendance-device/${hq.id}/unmatched`);
    assert.deepEqual([waiting[0].code, waiting[0].punches], ["31", 2]);
    await owner.ok("PUT", `/employee/${worker}`, { biometricId: "31" });
    assert.equal((await owner.ok("POST", `/attendance-device/${hq.id}/retry`)).accepted, 2);
    const [record] = await owner.ok("GET", "/attendance?limit=5");
    assert.deepEqual([record.checkIn, record.checkOut], ["09:00", "17:30"]);
  });

  it("takes JSON from any sender that has the key, with its own field names", async () => {
    const owner = await newTenant();
    const worker = await newEmployee(owner);
    await owner.ok("PUT", `/employee/${worker}`, { biometricId: "5" });
    const superAdmin = client(await login(SUPER_ADMIN.email, SUPER_ADMIN.password));
    const email = `shop${randomBytes(4).toString("hex")}@autotest.local`;
    const merchant = await owner.ok("POST", "/merchant", { name: "Depot", companyName: "Depot Co", email, password: `Aa1!${randomBytes(9).toString("hex")}`, portalExpiryDate: `${new Date().getFullYear() + 1}-12-31` });
    await owner.ok("POST", "/attendance-device", { name: "Gate", connection: "http", merchantId: merchant.id || merchant._id });
    const adminId = (await superAdmin.ok("GET", "/attendance-device")).find((d: any) => d.name === "Gate").adminId;
    const made = await superAdmin.ok("POST", "/attendance-device", { name: "API", connection: "http", adminId, codeField: "emp.no", timeField: "at" });

    const body = JSON.stringify({ records: [{ emp: { no: 5 }, at: `${daysAgo(1)}T08:58:00+05:00` }, { emp: { no: 5 }, at: "bad" }] });
    assert.equal((await raw("POST", "/device/punches", body, "application/json", { "X-Device-Key": "wrong" })).status, 403);
    const reply = JSON.parse((await raw("POST", "/device/punches", body, "application/json", { "X-Device-Key": made.key })).text);
    assert.deepEqual([reply.success, reply.accepted, reply.unmatched, reply.unreadable], [true, 1, 0, 1]);
    const [record] = await owner.ok("GET", "/attendance?limit=5");
    assert.deepEqual([record.checkIn, record.status], ["08:58", "Incomplete"]);
  });
});
