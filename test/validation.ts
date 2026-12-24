import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, newTenant, today } from "./helpers/api";
import { newShop, saleBody, Shop, stockOf } from "./helpers/books";

describe("request validation", () => {
  let owner: Client;
  let shop: Shop;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
  });

  it("names the field that has the wrong type", async () => {
    const good = saleBody(shop, 1);
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ...good, customerId: "abc" }, /Customer id is not a valid id/],
      [{ ...good, deliveryDate: "tomorrow" }, /Delivery date is not a valid date/],
      [{ ...good, products: "none" }, /Products must be a list/],
      [{ ...good, products: [{ variantId: shop.variantId, qty: "two", price: 100 }] }, /Line 1: Qty must be a number/],
      [{ ...good, taxPercent: { rate: 15 } }, /Tax percent must be a number/],
    ];
    for (const [body, reason] of cases) await owner.refused("POST", "/sales/sale-invoice", body, reason);
    await owner.refused("POST", "/finance/business-expense", { date: today(), amount: true }, /Amount must be a number/);
    assert.equal((await stockOf(owner, shop)).reserved || 0, 0);
  });

  it("answers in the caller's language", async () => {
    const reply = await owner.send("POST", "/finance/business-expense", { amount: "x" }, { "X-Lang": "ur" });
    assert.match(String(reply.message), /عدد ہونا چاہیے/);
  });
});
