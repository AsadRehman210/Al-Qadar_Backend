import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, today } from "./helpers/api";
import { assertBalanced, batchesOf, newShop, newWarehouse, onHandAt, purchase, Shop } from "./helpers/books";

describe("stock transfers and issues", () => {
  let owner: Client;
  let shop: Shop;
  let second: string;
  let batchId: string;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    second = await newWarehouse(owner);
    await purchase(owner, shop, 10);
    batchId = idOf((await batchesOf(owner, shop.variantId, shop.warehouseId))[0]);
  });

  const transfer = (qty: number) => ({
    fromWarehouseId: shop.warehouseId,
    toWarehouseId: second,
    date: today(),
    items: [{ variantId: shop.variantId, batchId, qty }],
  });
  const stock = async () => [await onHandAt(owner, shop.variantId, shop.warehouseId), await onHandAt(owner, shop.variantId, second)];

  it("refuses to move more than the warehouse holds", async () => {
    const reply = await owner.send("POST", "/warehouse/stock-transfer", transfer(11));
    assert.equal(reply.success, false);
    assert.deepEqual(await stock(), [10, 0]);
  });

  it("moves stock once, when the transfer is approved", async () => {
    const made = await owner.ok("POST", "/warehouse/stock-transfer", transfer(4));
    await owner.ok("POST", `/warehouse/stock-transfer/${idOf(made)}/approve`, {});
    await owner.send("POST", `/warehouse/stock-transfer/${idOf(made)}/approve`, {});
    assert.deepEqual(await stock(), [6, 4]);
    await assertBalanced(owner);
  });

  it("writes damaged stock off and brings it back on reversal", async () => {
    const issue = await owner.ok("POST", "/warehouse/stock-issue", {
      warehouseId: shop.warehouseId,
      date: today(),
      issueType: "Damage",
      items: [{ variantId: shop.variantId, batchId, qty: 2 }],
    });
    assert.deepEqual(await stock(), [4, 4]);
    await assertBalanced(owner);
    await owner.ok("POST", `/warehouse/stock-issue/${idOf(issue)}/reverse`, { reason: "Counted wrong" });
    assert.deepEqual(await stock(), [6, 4]);
    await assertBalanced(owner);
  });
});

describe("production", () => {
  let owner: Client;
  let material: Shop;
  let product: Shop;

  before(async () => {
    owner = await newTenant();
    material = await newShop(owner);
    product = await newShop(owner);
    await purchase(owner, material, 10);
  });

  const order = (used: number) => ({
    outputVariantId: product.variantId,
    completedDate: today(),
    rawLines: [{ variantId: material.variantId, warehouseId: material.warehouseId, quantity: used }],
    outputLines: [{ warehouseId: material.warehouseId, quantity: 2 }],
  });

  it("turns raw material into finished goods when completed", async () => {
    const made = await owner.ok("POST", "/inventory/production", order(6));
    await owner.ok("POST", `/inventory/production/${idOf(made)}/complete`, {});
    assert.equal(await onHandAt(owner, material.variantId, material.warehouseId), 4);
    assert.equal(await onHandAt(owner, product.variantId, material.warehouseId), 2);
    await assertBalanced(owner);
  });

  it("does not use material that is not there", async () => {
    const made = await owner.send("POST", "/inventory/production", order(100));
    if (made.success) {
      const done = await owner.send("POST", `/inventory/production/${idOf(made.result)}/complete`, {});
      assert.equal(done.success, false);
    }
    assert.equal(await onHandAt(owner, material.variantId, material.warehouseId), 4);
  });
});
