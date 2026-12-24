import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, today } from "./helpers/api";
import { accountBalance, assertBalanced, newShop, purchase, Shop, stockOf } from "./helpers/books";

describe("purchases", () => {
  let owner: Client;
  let shop: Shop;
  let invoiceId: string;
  const pay = (amount: number) => ({ date: today(), amount, method: "Cash" });

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
  });

  it("adds stock and books inventory, VAT and the supplier's balance", async () => {
    const invoice = await purchase(owner, shop, 10);
    invoiceId = idOf(invoice);
    assert.equal(invoice.total, 460);
    assert.equal((await stockOf(owner, shop)).onHand, 10);
    assert.equal(await accountBalance(owner, "1300"), 400);
    assert.equal(await accountBalance(owner, "1150"), 60);
    assert.equal(await accountBalance(owner, "2000"), -460);
    await assertBalanced(owner);
  });

  it("does not receive the same goods twice", async () => {
    await owner.send("PATCH", `/purchase/purchase-invoice/${invoiceId}/status`, { status: "Received" });
    assert.equal((await stockOf(owner, shop)).onHand, 10);
    assert.equal(await accountBalance(owner, "2000"), -460);
  });

  it("takes payments up to the balance and no further", async () => {
    await owner.ok("POST", `/purchase/purchase-invoice/${invoiceId}/payments`, pay(100));
    await owner.refused("POST", `/purchase/purchase-invoice/${invoiceId}/payments`, pay(360.01), /balance|exceed|more than/i);
    await owner.ok("POST", `/purchase/purchase-invoice/${invoiceId}/payments`, pay(360));
    assert.equal(await accountBalance(owner, "2000"), 0);
    assert.equal(await accountBalance(owner, "1000"), 9540);
    await assertBalanced(owner);
  });

  it("does not let an account go below zero", async () => {
    const big = await purchase(owner, shop, 1000);
    await owner.refused("POST", `/purchase/purchase-invoice/${idOf(big)}/payments`, pay(20000), /balance|insufficient|overdraw|enough/i);
    assert.equal(await accountBalance(owner, "1000"), 9540);
  });

  it("books nothing for a draft and refuses to pay it", async () => {
    const before = { stock: (await stockOf(owner, shop)).onHand, payable: await accountBalance(owner, "2000") };
    const draft = await purchase(owner, shop, 3, 40, { status: "Draft" });
    await owner.refused("POST", `/purchase/purchase-invoice/${idOf(draft)}/payments`, pay(10), /draft/i);
    assert.equal((await stockOf(owner, shop)).onHand, before.stock);
    assert.equal(await accountBalance(owner, "2000"), before.payable);
  });
});
