import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, today } from "./helpers/api";
import { accountBalance, assertBalanced, newShop, purchase, sale, saleBody, Shop, stockOf } from "./helpers/books";

describe("sales", () => {
  let owner: Client;
  let shop: Shop;
  let invoiceId: string;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    await purchase(owner, shop, 20);
  });

  it("totals an invoice with VAT and reserves the stock without removing it", async () => {
    const invoice = await sale(owner, shop, 5);
    invoiceId = idOf(invoice);
    assert.equal(invoice.subtotal, 500);
    assert.equal(invoice.taxAmount, 75);
    assert.equal(invoice.total, 575);
    assert.deepEqual(await stockOf(owner, shop), { onHand: 20, reserved: 5, available: 15 });
    assert.equal(await accountBalance(owner, "1100"), 575);
    await assertBalanced(owner);
  });

  it("refuses to sell more than is available", async () => {
    await owner.refused("POST", "/sales/sale-invoice", saleBody(shop, 16), /stock|available|insufficient/i);
    assert.deepEqual(await stockOf(owner, shop), { onHand: 20, reserved: 5, available: 15 });
  });

  it("refuses quantities and prices that make no sense", async () => {
    for (const [qty, price] of [[0, 100], [-1, 100], [0.0001, 100], [1, -100], [1, 10.005]]) {
      const reply = await owner.send("POST", "/sales/sale-invoice", saleBody(shop, qty, price));
      assert.equal(reply.success, false, `qty ${qty} at price ${price} was accepted`);
    }
  });

  it("removes stock once on delivery", async () => {
    await owner.ok("PATCH", `/sales/sale-invoice/${invoiceId}/delivery-status`, { status: "Delivered" });
    await owner.send("PATCH", `/sales/sale-invoice/${invoiceId}/delivery-status`, { status: "Delivered" });
    assert.deepEqual(await stockOf(owner, shop), { onHand: 15, reserved: 0, available: 15 });
    await assertBalanced(owner);
  });

  it("takes payments up to the balance and no further", async () => {
    const pay = (amount: number) => ({ date: today(), amount, method: "Cash" });
    await owner.ok("POST", `/sales/sale-invoice/${invoiceId}/payments`, pay(200));
    assert.equal(await accountBalance(owner, "1100"), 375);
    await owner.refused("POST", `/sales/sale-invoice/${invoiceId}/payments`, pay(375.01), /balance|exceed|more than/i);
    const paid = await owner.ok("POST", `/sales/sale-invoice/${invoiceId}/payments`, pay(375));
    assert.equal(paid.paymentStatus, "Paid");
    assert.equal(await accountBalance(owner, "1100"), 0);
    assert.equal(await accountBalance(owner, "1000"), 10575);
    await assertBalanced(owner);
  });

  it("does not sell to an inactive customer", async () => {
    const other = await newShop(owner);
    await owner.ok("PUT", `/sales/customer/${other.customerId}`, { status: "Inactive" });
    await owner.refused("POST", "/sales/sale-invoice", saleBody({ ...shop, customerId: other.customerId }, 1), /inactive/i);
  });

  it("keeps one company's records from another", async () => {
    const stranger = await newTenant();
    const reply = await stranger.send("GET", `/sales/sale-invoice/${invoiceId}`);
    assert.equal(reply.success, false);
    assert.equal(reply.result ?? null, null);
    const attempt = await stranger.send("POST", `/sales/sale-invoice/${invoiceId}/payments`, { date: today(), amount: 1, method: "Cash" });
    assert.equal(attempt.success, false);
  });

  it("gives simultaneous invoices different numbers and never oversells", async () => {
    const replies = await Promise.all(Array.from({ length: 8 }, () => owner.send("POST", "/sales/sale-invoice", saleBody(shop, 3))));
    const made = replies.filter((r) => r.success);
    assert.equal(made.length, 5, "15 in stock allows exactly five invoices of 3");
    assert.equal(new Set(made.map((r) => r.result.invoiceNumber)).size, 5);
    assert.equal((await stockOf(owner, shop)).available, 0);
    await assertBalanced(owner);
  });
});

describe("expired stock", () => {
  it("can't be sold, even when the line picks no batch", async () => {
    const owner = await newTenant();
    const shop = await newShop(owner);
    const past = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const line = (qty: number, expiryDate?: string) => ({ products: [{ variantId: shop.variantId, qty, price: 40, ...(expiryDate ? { expiryDate } : {}) }] });
    await purchase(owner, shop, 5, 40, line(5, past));
    await owner.refused("POST", "/sales/sale-invoice", saleBody(shop, 1), /stock|available/i);

    await purchase(owner, shop, 3);
    await owner.refused("POST", "/sales/sale-invoice", saleBody(shop, 4), /stock|available/i);
    const invoice = await owner.ok("POST", "/sales/sale-invoice", saleBody(shop, 3));
    await owner.ok("PATCH", `/sales/sale-invoice/${idOf(invoice)}/delivery-status`, { status: "Delivered" });
    assert.equal((await stockOf(owner, shop)).onHand, 5);
  });
});
