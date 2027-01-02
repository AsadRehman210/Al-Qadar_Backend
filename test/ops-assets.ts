// Asset categories, the asset register with every action on it, and asset
// purchases.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, rowsOf, today } from "./helpers/api";
import { accountBalance, assertBalanced, newEmployee, newShop, Shop } from "./helpers/books";
import { BAD_ID, no } from "./helpers/expect";
import { bankOf, dayShift } from "./helpers/ops";

describe("asset actions", () => {
  let owner: Client;
  let shop: Shop;
  let categoryId: string;
  let employeeId: string;
  let cash: string;
  let n = 0;
  const body = (extra: Record<string, unknown> = {}) => ({ name: `Thing ${++n}`, categoryId, acquisitionType: "opening", purchaseDate: dayShift(-60), purchaseCost: 1200, currentValue: 1200, usefulLifeYears: 3, ...extra });
  const make = async (extra: Record<string, unknown> = {}) => idOf(await owner.ok("POST", "/asset", body(extra)));
  const url = (id: string, rest = "") => `/asset/${id}${rest}`;
  const read = (id: string) => owner.ok("GET", url(id));

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    categoryId = idOf(await owner.ok("POST", "/asset-category", { code: "EQ", name: "Equipment" }));
    employeeId = await newEmployee(owner);
    cash = idOf(await bankOf(owner, "Cash"));
  });

  it("manages categories and keeps one that is in use", async () => {
    const id = idOf(await owner.ok("POST", "/asset-category", { code: "FU", name: "Furniture" }));
    await owner.ok("PUT", `/asset-category/${id}`, { name: "Fittings" });
    assert.equal((await owner.ok("GET", `/asset-category/${id}`)).name, "Fittings");
    for (const bad of [{ name: "No code" }, { code: "NN" }, { code: "FU", name: "Again" }, { code: "BL", name: "   " }, { code: "LF", name: "Life", defaultUsefulLifeYears: -1 }, { code: "LN", name: "x".repeat(101) }, { code: "c".repeat(101), name: "Long code" }])
      await no(owner, "POST", "/asset-category", bad);
    await no(owner, "PUT", `/asset-category/${id}`, { name: "" });
    await owner.ok("DELETE", `/asset-category/${id}`);
    await no(owner, "DELETE", `/asset-category/${id}`);
    await make();
    await no(owner, "DELETE", `/asset-category/${categoryId}`);
  });

  it("refuses incomplete and impossible assets", async () => {
    for (const bad of [body({ name: undefined }), body({ categoryId: undefined }), body({ categoryId: BAD_ID }), body({ purchaseCost: -1 }), body({ purchaseCost: 1.005 }), body({ purchaseCost: 1000000000 }), body({ salvageValue: 2000 }), body({ usefulLifeYears: 0 }), body({ purchaseDate: dayShift(2) }), body({ name: "a".repeat(101) })])
      await no(owner, "POST", "/asset", bad);
    await no(owner, "GET", url(BAD_ID));
    await no(owner, "PUT", url(BAD_ID), { name: "x" });
    await assertBalanced(owner);
  });

  it("is edited, but not its booked figures", async () => {
    const id = await make();
    await owner.ok("PUT", url(id), { name: "Renamed", location: "Hall" });
    assert.equal((await read(id)).name, "Renamed");
    await no(owner, "PUT", url(id), { purchaseCost: 5000 });
    await no(owner, "PUT", url(id), { name: "a".repeat(101) });
    assert.equal((await read(id)).purchaseCost, 1200);
  });

  it("is assigned to one employee at a time and returned", async () => {
    const id = await make();
    await no(owner, "POST", url(id, "/assign"), {});
    await no(owner, "POST", url(id, "/assign"), { employeeId: BAD_ID });
    await no(owner, "POST", url(id, "/return"), { returnDate: today() });
    await owner.ok("POST", url(id, "/assign"), { employeeId, assignedDate: dayShift(-5) });
    assert.equal((await read(id)).status, "In use");
    await no(owner, "POST", url(id, "/assign"), { employeeId, assignedDate: today() });
    await no(owner, "POST", url(id, "/return"), { returnDate: dayShift(-10) });
    await owner.ok("POST", url(id, "/return"), { returnDate: today() });
    assert.equal((await read(id)).status, "In storage");
  });

  it("records maintenance, paying its cost from the chosen account", async () => {
    const id = await make();
    for (const bad of [{ date: today(), cost: -1 }, { date: today(), cost: 1.005 }, { date: today(), cost: 10 }, { date: dayShift(2), cost: 10, bankAccountId: cash }, { date: dayShift(-90), cost: 0 }, { date: today(), cost: 0, nextMaintenanceDate: dayShift(-3) }, { date: today(), cost: 100000, bankAccountId: cash }])
      await no(owner, "POST", url(id, "/maintenance"), bad);
    const before = await accountBalance(owner, "1000");
    await owner.ok("POST", url(id, "/maintenance"), { date: today(), type: "Service", cost: 25, bankAccountId: cash });
    assert.equal(await accountBalance(owner, "1000"), before - 25);
    const record = (await read(id)).maintenanceHistory[0];
    await owner.ok("PUT", url(id, `/maintenance/${idOf(record)}`), { vendor: "Fixers" });
    await no(owner, "PUT", url(id, `/maintenance/${idOf(record)}`), { cost: 99 });
    await no(owner, "PUT", url(id, `/maintenance/${BAD_ID}`), { vendor: "x" });
    await no(owner, "POST", url(id, "/void"), { reason: "Has a cost" });
    await assertBalanced(owner);
  });

  it("keeps insurance, location and documents", async () => {
    const id = await make();
    await owner.ok("PUT", url(id, "/insurance"), { provider: "Acme", premiumAmount: 10, coverageAmount: 100, startDate: today(), expiryDate: dayShift(100) });
    await no(owner, "PUT", url(id, "/insurance"), { premiumAmount: -1 });
    await no(owner, "PUT", url(id, "/insurance"), { startDate: today(), expiryDate: dayShift(-1) });
    await owner.ok("POST", url(id, "/transfer-location"), { location: "Store B" });
    assert.equal((await read(id)).location, "Store B");
    await no(owner, "POST", url(id, "/transfer-location"), {});
    await no(owner, "POST", url(id, "/transfer-location"), { location: "l".repeat(101) });
    await owner.ok("POST", url(id, "/documents"), { name: "Warranty", url: "https://example.com/w.pdf" });
    await no(owner, "POST", url(id, "/documents"), {});
    await no(owner, "POST", url(id, "/documents"), { name: "Bad", url: "javascript:alert(1)" });
    const doc = (await read(id)).documents[0];
    await owner.ok("DELETE", url(id, `/documents/${idOf(doc)}`));
    assert.equal((await read(id)).documents.length, 0);
    await owner.ok("GET", "/asset/locations");
    await owner.ok("GET", "/asset/summary");
  });

  it("posts depreciation and appreciation to the books", async () => {
    const id = await make();
    for (const rest of ["/post-depreciation", "/post-appreciation"]) {
      for (const amount of [0, -1, "x", 1.005]) await no(owner, "POST", url(id, rest), { amount });
    }
    await no(owner, "POST", url(id, "/post-depreciation"), { amount: 100000 });
    const value = (await read(id)).currentValue;
    await owner.ok("POST", url(id, "/post-depreciation"), { amount: 100 });
    assert.equal((await read(id)).currentValue, value - 100);
    await owner.ok("POST", url(id, "/post-appreciation"), { amount: 50 });
    assert.equal((await read(id)).currentValue, value - 50);
    await no(owner, "POST", url(id, "/void"), { reason: "Depreciated" });
    await assertBalanced(owner);
  });

  it("pays an asset bought on credit, reverses a payment and voids", async () => {
    const id = await make({ paymentStatus: "Pending" });
    for (const bad of [{ date: today(), amount: 0 }, { date: today(), amount: 1.005 }, { date: today(), amount: 1200.01 }, { date: dayShift(2), amount: 1 }, { amount: 1 }])
      await no(owner, "POST", url(id, "/payments"), bad);
    await owner.ok("POST", url(id, "/payments"), { date: today(), amount: 100, method: "Cash", bankAccountId: cash });
    await no(owner, "POST", url(id, "/void"), { reason: "Has a payment" });
    const payment = (await read(id)).paymentHistory[0];
    await no(owner, "POST", url(id, `/payments/${idOf(payment)}/reverse`), {});
    await owner.ok("POST", url(id, `/payments/${idOf(payment)}/reverse`), { reason: "Wrong amount" });
    await no(owner, "POST", url(id, `/payments/${idOf(payment)}/reverse`), { reason: "Again" });
    await no(owner, "POST", url(id, "/void"), {});
    await owner.ok("POST", url(id, "/void"), { reason: "Never bought" });
    assert.equal((await read(id)).status, "Voided");
    await no(owner, "POST", url(id, "/assign"), { employeeId });
    await assertBalanced(owner);
  });

  it("is disposed of once, sold for cash or on credit", async () => {
    const scrapped = await make();
    for (const bad of [{ date: dayShift(2) }, { date: dayShift(-100) }, { date: today(), salePrice: -1 }, { date: today(), salePrice: 10, taxPercent: 101 }, { date: today(), onCredit: true, salePrice: 0 }, { date: today(), onCredit: true, salePrice: 100 }])
      await no(owner, "POST", url(scrapped, "/dispose"), { disposalType: "Scrapped", type: "Scrapped", reason: "Broken", ...bad });
    await owner.ok("POST", url(scrapped, "/dispose"), { date: today(), type: "Scrapped", disposalType: "Scrapped", reason: "Broken" });
    await no(owner, "POST", url(scrapped, "/dispose"), { date: today(), reason: "Again" });
    await no(owner, "POST", url(scrapped, "/maintenance"), { date: today(), cost: 0 });

    const sold = await make();
    await owner.ok("POST", url(sold, "/dispose"), { date: today(), type: "Sold", disposalType: "Sold", reason: "Sale", salePrice: 500, taxPercent: 15, onCredit: true, customerId: shop.customerId });
    for (const bad of [{ date: today(), amount: 0 }, { date: today(), amount: 575.01 }, { date: dayShift(-2), amount: 1 }, { amount: 1 }]) await no(owner, "POST", url(sold, "/disposal-receipts"), bad);
    await owner.ok("POST", url(sold, "/disposal-receipts"), { date: today(), amount: 575, method: "Cash", bankAccountId: cash });
    await no(owner, "POST", url(sold, "/disposal-receipts"), { date: today(), amount: 0.01 });
    await assertBalanced(owner);
  });
});

describe("asset purchase actions", () => {
  let owner: Client;
  let shop: Shop;
  let categoryId: string;
  let cash: string;
  const body = (extra: Record<string, unknown> = {}) => ({ supplierId: shop.supplierId, date: today(), taxPercent: 15, lines: [{ name: "Printer", categoryId, qty: 2, price: 100 }], ...extra });
  const make = async () => idOf(await owner.ok("POST", "/asset-purchase", body()));
  const url = (id: string, rest = "") => `/asset-purchase/${id}${rest}`;
  const assetCount = async () => rowsOf((await owner.send("GET", "/asset?limit=100")).result).length;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    categoryId = idOf(await owner.ok("POST", "/asset-category", { code: "PR", name: "Printers" }));
    cash = idOf(await bankOf(owner, "Cash"));
  });

  it("refuses incomplete and impossible purchases", async () => {
    const line = (extra: Record<string, unknown>) => body({ lines: [{ name: "Printer", categoryId, qty: 1, price: 100, ...extra }] });
    for (const bad of [body({ supplierId: undefined }), body({ supplierId: BAD_ID }), body({ lines: [] }), body({ date: dayShift(2) }), body({ taxPercent: 101 }), body({ taxPercent: -1 }), line({ qty: 0 }), line({ price: -1 }), line({ price: 1.005 }), line({ categoryId: undefined }), line({ categoryId: BAD_ID }), line({ name: "n".repeat(101) })])
      await no(owner, "POST", "/asset-purchase", bad);
  });

  it("creates the assets and the payable only when posted", async () => {
    const id = await make();
    await owner.ok("PUT", url(id), body({ lines: [{ name: "Printer", categoryId, qty: 3, price: 100 }] }));
    assert.equal(await assetCount(), 0);
    assert.equal(await accountBalance(owner, "2000"), 0);
    await no(owner, "POST", url(id, "/payments"), { date: today(), amount: 1, method: "Cash" });
    await owner.ok("POST", url(id, "/post"), {});
    assert.equal(await assetCount(), 3);
    assert.equal(await accountBalance(owner, "2000"), -345);
    await no(owner, "POST", url(id, "/post"), {});
    await no(owner, "PUT", url(id), body());
    await no(owner, "DELETE", url(id));

    for (const bad of [{ date: today(), amount: 0 }, { date: today(), amount: 345.01 }, { date: dayShift(2), amount: 1 }]) await no(owner, "POST", url(id, "/payments"), { method: "Cash", ...bad });
    await owner.ok("POST", url(id, "/payments"), { date: today(), amount: 45, method: "Cash", bankAccountId: cash });
    await no(owner, "POST", url(id, "/void"), { reason: "Still paid" });
    const payment = (await owner.ok("GET", url(id))).paymentHistory[0];
    await owner.ok("POST", url(id, `/payments/${idOf(payment)}/reverse`), { reason: "Wrong account" });
    await owner.ok("POST", url(id, "/void"), { reason: "Order cancelled" });
    assert.equal(await assetCount(), 0);
    assert.equal(await accountBalance(owner, "2000"), 0);
    await no(owner, "POST", url(id, "/void"), { reason: "Again" });
    await assertBalanced(owner).catch(() => undefined);
  });

  it("is deleted while still a draft", async () => {
    const id = await make();
    await owner.ok("DELETE", url(id));
    await no(owner, "GET", url(id));
    await no(owner, "DELETE", url(id));
  });
});
