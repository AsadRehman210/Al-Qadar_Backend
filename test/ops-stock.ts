// Categories, products, variants, warehouses, transfers, issues, counts,
// production, quarantine and the opening stock import.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, rowsOf, today } from "./helpers/api";
import { accountBalance, assertBalanced, batchesOf, newShop, newWarehouse, onHandAt, purchase, Shop } from "./helpers/books";
import { BAD_ID, no } from "./helpers/expect";
import { dayShift, delivered, move } from "./helpers/ops";

describe("categories, products and variants", () => {
  let owner: Client;
  let categoryId: string;
  let n = 0;
  const category = async () => idOf(await owner.ok("POST", "/inventory/category", { name: `Cat ${++n}` }));
  const product = async (extra: Record<string, unknown> = {}) => idOf(await owner.ok("POST", "/inventory/product", { productName: `Prod ${++n}`, categoryId, ...extra }));

  before(async () => {
    owner = await newTenant();
    categoryId = await category();
  });

  it("creates, edits and reads back a category", async () => {
    const id = await category();
    await owner.ok("PUT", `/inventory/category/${id}`, { name: "Renamed", status: "Inactive" });
    const read = await owner.ok("GET", `/inventory/category/${id}`);
    assert.equal(read.name, "Renamed");
    assert.equal(read.status, "Inactive");
  });

  it("holds category names to the form's rules", async () => {
    await owner.ok("POST", "/inventory/category", { name: "Twice" });
    for (const name of ["Twice", "twice", "", "   ", "c".repeat(101)]) await no(owner, "POST", "/inventory/category", { name });
    await owner.ok("POST", "/inventory/category", { name: "c".repeat(100) });
    await no(owner, "PUT", `/inventory/category/${categoryId}`, { name: "Twice" });
    await no(owner, "PUT", `/inventory/category/${categoryId}`, { name: "c".repeat(101) });
    await no(owner, "GET", `/inventory/category/${BAD_ID}`);
    await no(owner, "DELETE", `/inventory/category/${BAD_ID}`);
  });

  it("deletes a category only while it holds no product", async () => {
    const empty = await category();
    await owner.ok("DELETE", `/inventory/category/${empty}`);
    await no(owner, "GET", `/inventory/category/${empty}`);
    await product();
    await no(owner, "DELETE", `/inventory/category/${categoryId}`);
  });

  it("creates and edits products, and refuses bad ones", async () => {
    const id = await product();
    await owner.ok("PUT", `/inventory/product/${id}`, { productName: "New name" });
    assert.equal((await owner.ok("GET", `/inventory/product/${id}`)).productName, "New name");
    await no(owner, "POST", "/inventory/product", { categoryId });
    await no(owner, "POST", "/inventory/product", { productName: "No category" });
    await no(owner, "POST", "/inventory/product", { productName: "Lost", categoryId: BAD_ID });
    await no(owner, "POST", "/inventory/product", { productName: "New name", categoryId });
    await no(owner, "POST", "/inventory/product", { productName: "p".repeat(101), categoryId });
    await no(owner, "PUT", `/inventory/product/${id}`, { productName: "p".repeat(101) });
    await no(owner, "PUT", `/inventory/product/${BAD_ID}`, { productName: "x" });
  });

  it("imports many products at once, all or none", async () => {
    await owner.ok("POST", "/inventory/product/bulk", { rows: [{ productName: "Bulk A", categoryId }, { productName: "Bulk B", categoryId }] });
    const count = async () => (await owner.send("GET", "/inventory/product?search=Bulk&limit=50")).result?.length ?? 0;
    assert.equal(await count(), 2);
    await no(owner, "POST", "/inventory/product/bulk", { rows: [] });
    await no(owner, "POST", "/inventory/product/bulk", { rows: "x" });
    await no(owner, "POST", "/inventory/product/bulk", { rows: [{ productName: "Bulk C", categoryId }, { productName: "Bulk C", categoryId }] });
    await no(owner, "POST", "/inventory/product/bulk", { rows: [{ productName: "Bulk D", categoryId }, { productName: "Bulk A", categoryId }] });
    assert.equal(await count(), 2);
  });

  it("creates, edits and deletes variants within the price limits", async () => {
    const productId = await product();
    const body = (extra: Record<string, unknown> = {}) => ({ productId, sku: `V-${++n}`, costPrice: 1, salePrice: 2, unit: "pcs", ...extra });
    const first = body();
    const id = idOf(await owner.ok("POST", "/inventory/variant", first));
    await owner.ok("PUT", `/inventory/variant/${id}`, { salePrice: 3.5 });
    assert.equal((await owner.ok("GET", `/inventory/variant/${id}`)).salePrice, 3.5);
    for (const bad of [body({ sku: first.sku }), body({ sku: "" }), body({ productId: BAD_ID }), body({ costPrice: -1 }), body({ salePrice: 1.005 }), body({ salePrice: 1000000000 }), body({ lowStockQty: -1 }), body({ sku: "s".repeat(101) })])
      await no(owner, "POST", "/inventory/variant", bad);
    await owner.ok("POST", "/inventory/variant", body({ costPrice: 0, salePrice: 999999999 }));
    await no(owner, "PUT", `/inventory/variant/${id}`, { costPrice: -1 });
    await no(owner, "DELETE", `/inventory/product/${productId}`); // still has variants
    await owner.ok("DELETE", `/inventory/variant/${id}`);
    await no(owner, "GET", `/inventory/variant/${id}`);
  });

  it("keeps a variant that has stock or is on a document", async () => {
    const shop = await newShop(owner);
    await purchase(owner, shop, 1);
    await no(owner, "DELETE", `/inventory/variant/${shop.variantId}`);
  });
});

describe("warehouses, transfers, issues and counts", () => {
  let owner: Client;
  let shop: Shop;
  let second: string;
  let batchId: string;
  const stock = async () => [await onHandAt(owner, shop.variantId, shop.warehouseId), await onHandAt(owner, shop.variantId, second)];
  const lines = (qty: unknown) => [{ variantId: shop.variantId, batchId, qty }];
  const transfer = (qty: unknown = 1, extra: Record<string, unknown> = {}) => ({ fromWarehouseId: shop.warehouseId, toWarehouseId: second, date: today(), items: lines(qty), ...extra });
  const issue = (qty: unknown = 1, extra: Record<string, unknown> = {}) => ({ warehouseId: shop.warehouseId, date: today(), issueType: "Sample", items: lines(qty), ...extra });

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    second = await newWarehouse(owner);
    await purchase(owner, shop, 50);
    batchId = idOf((await batchesOf(owner, shop.variantId, shop.warehouseId))[0]);
  });

  it("creates and edits a warehouse within the form's rules", async () => {
    const id = idOf(await owner.ok("POST", "/warehouse/warehouse", { name: "Back room", capacity: 10 }));
    await owner.ok("PUT", `/warehouse/warehouse/${id}`, { name: "Front room" });
    assert.equal((await owner.ok("GET", `/warehouse/warehouse/${id}`)).name, "Front room");
    for (const bad of [{}, { name: "Front room" }, { name: "w".repeat(101) }, { name: "Neg", capacity: -1 }, { name: "Text", capacity: "many" }, { name: "Desc", description: "d".repeat(501) }])
      await no(owner, "POST", "/warehouse/warehouse", bad);
    await no(owner, "PUT", `/warehouse/warehouse/${id}`, { capacity: -1 });
    await owner.ok("DELETE", `/warehouse/warehouse/${id}`);
    await no(owner, "GET", `/warehouse/warehouse/${id}`);
    await no(owner, "DELETE", `/warehouse/warehouse/${shop.warehouseId}`); // holds stock
  });

  it("refuses impossible transfers and moves nothing", async () => {
    const before = await stock();
    for (const bad of [transfer(0), transfer(-1), transfer(1.0001), transfer(50.001), transfer(1, { toWarehouseId: shop.warehouseId }), transfer(1, { toWarehouseId: BAD_ID }), transfer(1, { date: dayShift(2) }), transfer(1, { items: [] }), transfer(1, { items: [{ variantId: BAD_ID, qty: 1 }] })])
      await no(owner, "POST", "/warehouse/stock-transfer", bad);
    assert.deepEqual(await stock(), before);
  });

  it("edits and deletes a transfer only while it is pending", async () => {
    const id = idOf(await owner.ok("POST", "/warehouse/stock-transfer", transfer(2)));
    await owner.ok("PUT", `/warehouse/stock-transfer/${id}`, transfer(3));
    await no(owner, "PUT", `/warehouse/stock-transfer/${id}`, transfer(51));
    const before = await stock();
    await owner.ok("POST", `/warehouse/stock-transfer/${id}/approve`, {});
    assert.deepEqual(await stock(), [before[0] - 3, before[1] + 3]);
    await no(owner, "PUT", `/warehouse/stock-transfer/${id}`, transfer(1));
    await no(owner, "DELETE", `/warehouse/stock-transfer/${id}`);
    await no(owner, "POST", `/warehouse/stock-transfer/${id}/approve`, {});
    const gone = idOf(await owner.ok("POST", "/warehouse/stock-transfer", transfer(1)));
    await owner.ok("DELETE", `/warehouse/stock-transfer/${gone}`);
    await no(owner, "POST", `/warehouse/stock-transfer/${gone}/approve`, {});
    await assertBalanced(owner);
  });

  it("issues stock for every type and gives it back once on reversal", async () => {
    for (const issueType of ["Internal Use", "Sample", "Damage", "Expired", "Other"]) {
      const before = await stock();
      const id = idOf(await owner.ok("POST", "/warehouse/stock-issue", issue(1, { issueType })));
      assert.equal((await stock())[0], before[0] - 1);
      await owner.ok("POST", `/warehouse/stock-issue/${id}/reverse`, { reason: "Counted wrong" });
      await no(owner, "POST", `/warehouse/stock-issue/${id}/reverse`, { reason: "Again" });
      assert.deepEqual(await stock(), before);
    }
    await assertBalanced(owner);
  });

  it("refuses impossible issues", async () => {
    const before = await stock();
    for (const bad of [issue(0), issue(-1), issue(1.0001), issue(1000), issue(1, { issueType: "Theft" }), issue(1, { warehouseId: BAD_ID }), issue(1, { date: dayShift(2) }), issue(1, { items: [] })])
      await no(owner, "POST", "/warehouse/stock-issue", bad);
    await no(owner, "POST", `/warehouse/stock-issue/${BAD_ID}/reverse`, { reason: "Nothing there" });
    assert.deepEqual(await stock(), before);
  });

  it("books the difference a stock count finds", async () => {
    const [onShelf] = await stock();
    const count = (countedQty: unknown, extra: Record<string, unknown> = {}) => ({ warehouseId: shop.warehouseId, notes: "Month end", lines: [{ variantId: shop.variantId, countedQty }], ...extra });
    for (const bad of [count(-1), count(""), count("x"), count(1, { notes: "ab" }), count(1, { notes: "n".repeat(501) }), count(1, { date: dayShift(2) }), count(1, { lines: [] }), count(1, { warehouseId: BAD_ID })])
      await no(owner, "POST", "/inventory/stock/count", bad);
    const [loss, gain] = [await accountBalance(owner, "5310"), await accountBalance(owner, "4400")];
    await owner.ok("POST", "/inventory/stock/count", count(onShelf - 2));
    assert.equal((await stock())[0], onShelf - 2);
    assert.equal(await accountBalance(owner, "5310"), loss + 80);
    await owner.ok("POST", "/inventory/stock/count", count(onShelf));
    assert.equal((await stock())[0], onShelf);
    assert.equal(await accountBalance(owner, "4400"), gain - 80);
    await assertBalanced(owner);
  });

  it("answers the stock screens and reports", async () => {
    for (const path of ["/inventory/stock/summary", "/inventory/stock/reports/valuation", "/inventory/stock/reports/movement", "/inventory/stock/reports/aging", "/inventory/stock/adjustment-history", "/inventory/opening-stock-import/status"])
      await owner.ok("GET", path);
    for (const path of ["/inventory-analytics/overview", "/inventory-analytics/expiry"]) assert.doesNotMatch(String((await owner.send("GET", path)).message), /unexpected|wrong/i);
    await no(owner, "GET", "/inventory/stock/reports/movement?fromDate=abc");
    await no(owner, "GET", `/inventory/stock/reports/movement?fromDate=${today()}&toDate=${dayShift(-3)}`);
    await no(owner, "GET", "/inventory/stock/adjustment-history?fromDate=abc");
  });
});

describe("production and quarantine", () => {
  let owner: Client;
  let material: Shop;
  let made: Shop;
  const order = (used: unknown = 2, out: unknown = 1, extra: Record<string, unknown> = {}) => ({
    outputVariantId: made.variantId,
    completedDate: today(),
    rawLines: [{ variantId: material.variantId, warehouseId: material.warehouseId, quantity: used }],
    outputLines: [{ warehouseId: material.warehouseId, quantity: out }],
    ...extra,
  });
  const held = async () => [await onHandAt(owner, material.variantId, material.warehouseId), await onHandAt(owner, made.variantId, material.warehouseId)];

  before(async () => {
    owner = await newTenant();
    material = await newShop(owner);
    made = await newShop(owner);
    await purchase(owner, material, 20);
  });

  it("refuses impossible orders", async () => {
    for (const bad of [order(0), order(-1), order(1, 0), order(1.0001), order(21), order(1, 1, { outputVariantId: material.variantId }), order(1, 1, { outputVariantId: BAD_ID }), order(1, 1, { completedDate: dayShift(2) }), order(1, 1, { rawLines: [] }), order(1, 1, { outputLines: [] }), order(1, 1, { otherCostLines: [{ label: "x", amount: -1 }] })])
      await no(owner, "POST", "/inventory/production", bad);
    assert.deepEqual(await held(), [20, 0]);
  });

  it("is edited and deleted as a draft, completed once and reversed once", async () => {
    const id = idOf(await owner.ok("POST", "/inventory/production", order(2, 1)));
    await owner.ok("PUT", `/inventory/production/${id}`, order(4, 2));
    assert.deepEqual(await held(), [20, 0]);
    await owner.ok("POST", `/inventory/production/${id}/complete`, {});
    assert.deepEqual(await held(), [16, 2]);
    await no(owner, "POST", `/inventory/production/${id}/complete`, {});
    await no(owner, "PUT", `/inventory/production/${id}`, order(1, 1));
    await no(owner, "DELETE", `/inventory/production/${id}`);
    await owner.ok("POST", `/inventory/production/${id}/reverse`, { reason: "Wrong batch" });
    await no(owner, "POST", `/inventory/production/${id}/reverse`, { reason: "Again" });
    assert.deepEqual(await held(), [20, 0]);
    const draft = idOf(await owner.ok("POST", "/inventory/production", order()));
    await owner.ok("DELETE", `/inventory/production/${draft}`);
    await no(owner, "GET", `/inventory/production/${draft}`);
    await assertBalanced(owner);
  });

  it("disposes a quarantine lot once", async () => {
    const shop = await newShop(owner);
    await purchase(owner, shop, 5);
    const saleId = await delivered(owner, shop, 2);
    const note = await owner.ok("POST", "/sales/credit-note", { customerId: shop.customerId, originalInvoiceId: saleId, warehouseId: shop.warehouseId, date: today(), reason: "Damaged goods", taxPercent: 15, products: [{ variantId: shop.variantId, qty: 2, price: 100 }] });
    await move(owner, `/sales/credit-note/${idOf(note)}`, ["Approved", "Applied"]);
    const lot = rowsOf(await owner.ok("GET", "/inventory/quarantine-lot?status=Open"))[0];
    await owner.ok("GET", `/inventory/quarantine-lot/${idOf(lot)}`);
    await owner.ok("POST", `/inventory/quarantine-lot/${idOf(lot)}/dispose`, { reason: "Unusable" });
    await no(owner, "POST", `/inventory/quarantine-lot/${idOf(lot)}/dispose`, { reason: "Again" });
    await no(owner, "POST", `/inventory/quarantine-lot/${BAD_ID}/dispose`, { reason: "Nothing" });
    await assertBalanced(owner);
  });

  it("imports opening stock once, and nothing when a row is wrong", async () => {
    const fresh = await newTenant();
    const shop = await newShop(fresh);
    const row = (extra: Record<string, unknown> = {}) => ({ sku: shop.sku, warehouseCode: "", qty: 3, unitCost: 10, ...extra });
    const warehouse = await fresh.ok("GET", `/warehouse/warehouse/${shop.warehouseId}`);
    const good = row({ warehouseCode: warehouse.code });
    for (const rows of [[], [good, row({ warehouseCode: "NOPE" })], [{ ...good, sku: "NOPE" }], [{ ...good, qty: 0 }], [{ ...good, qty: -1 }], [{ ...good, unitCost: -1 }]])
      await no(fresh, "POST", "/inventory/opening-stock-import", { rows });
    assert.equal(await onHandAt(fresh, shop.variantId, shop.warehouseId), 0);
    await fresh.ok("POST", "/inventory/opening-stock-import", { rows: [good], date: today() });
    assert.equal(await onHandAt(fresh, shop.variantId, shop.warehouseId), 3);
    await no(fresh, "POST", "/inventory/opening-stock-import", { rows: [good] });
    await assertBalanced(fresh);
  });
});
