import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, rowsOf, today } from "./helpers/api";
import { newShop, Shop } from "./helpers/books";

describe("customer and supplier statements", () => {
  let owner: Client;
  let shop: Shop;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
  });

  it("puts an asset sold on credit, and its receipts, on the customer's statement", async () => {
    const categoryId = idOf(await owner.ok("POST", "/asset-category", { code: "ST", name: "Statement assets" }));
    const asset = await owner.ok("POST", "/asset", { name: "Van", categoryId, acquisitionType: "opening", purchaseDate: today(), purchaseCost: 500, currentValue: 500, usefulLifeYears: 3 });
    await owner.ok("POST", `/asset/${idOf(asset)}/dispose`, { date: today(), type: "Sold", disposalType: "Sold", reason: "Sale", salePrice: 250, taxPercent: 0, onCredit: true, customerId: shop.customerId });
    await owner.ok("POST", `/asset/${idOf(asset)}/disposal-receipts`, { date: today(), amount: 100, method: "Cash" });

    const balance = (await owner.ok("GET", `/sales/customer/${shop.customerId}/balance`)).balance;
    assert.equal(balance, 150);
    const ledger = rowsOf(await owner.ok("GET", `/sales/customer/${shop.customerId}/ledger`));
    assert.equal(ledger[ledger.length - 1].runningBalance, balance);
    const payments = rowsOf(await owner.ok("GET", `/sales/customer/${shop.customerId}/payments`));
    assert.deepEqual(payments.map((p: any) => p.amount), [100]);
    const summary = await owner.ok("GET", `/sales/customer/${shop.customerId}/debit-credit-balance`);
    assert.equal(summary.totalPaid, 100);
  });

  it("leaves the reference of an opening-balance payment empty when none was given", async () => {
    for (const [base, extra] of [["/sales/customer", { name: "Ob customer", phone: "+923399999991" }], ["/purchase/supplier", { name: "Ob supplier", phone: "+923399999992" }]] as const) {
      const party = await owner.ok("POST", base, { ...extra, address: "Road 3", openingBalance: 100 });
      await owner.ok("POST", `${base}/${idOf(party)}/opening-balance/payments`, { date: today(), amount: 40, method: "Cash" });
      const [payment] = rowsOf(await owner.ok("GET", `${base}/${idOf(party)}/payments`));
      assert.equal(payment.reference, null);
    }
  });
});
