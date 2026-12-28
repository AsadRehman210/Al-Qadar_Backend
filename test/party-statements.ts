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

  it("puts an asset bought on credit, and its payments, on the supplier's statement", async () => {
    const supplier = await owner.ok("POST", "/purchase/supplier", { name: "Asset vendor", phone: "+923399999993", address: "Road 4" });
    const categoryId = idOf(await owner.ok("POST", "/asset-category", { code: "PU", name: "Bought assets" }));
    const purchase = await owner.ok("POST", "/asset-purchase", { supplierId: idOf(supplier), date: today(), lines: [{ name: "Printer", categoryId, qty: 1, price: 300 }] });
    const base = `/purchase/supplier/${idOf(supplier)}`;
    assert.equal((await owner.ok("GET", `${base}/balance`)).balance, 0, "a draft is not a debt");

    await owner.ok("POST", `/asset-purchase/${idOf(purchase)}/post`);
    await owner.ok("POST", `/asset-purchase/${idOf(purchase)}/payments`, { date: today(), amount: 120, method: "Cash" });

    const balance = (await owner.ok("GET", `${base}/balance`)).balance;
    assert.equal(balance, 180);
    assert.equal((await owner.ok("GET", base)).currentBalance, 180);
    const ledger = rowsOf(await owner.ok("GET", `${base}/ledger`));
    assert.equal(ledger.length, 2);
    assert.equal(ledger[ledger.length - 1].runningBalance, balance);
    assert.deepEqual(rowsOf(await owner.ok("GET", `${base}/payments`)).map((p: any) => p.amount), [120]);
    assert.equal((await owner.ok("GET", `${base}/debit-credit-balance`)).totalPaid, 120);
    await owner.refused("DELETE", base, undefined, /asset purchases/);
  });

  it("shows an asset's input VAT under its own supplier only", async () => {
    const make = (name: string, phone: string) => owner.ok("POST", "/purchase/supplier", { name, phone, address: "Road 5" });
    const [mine, other] = [idOf(await make("Taxed vendor", "+923399999994")), idOf(await make("Other vendor", "+923399999995"))];
    const categoryId = idOf(await owner.ok("POST", "/asset-category", { code: "TX", name: "Taxed assets" }));
    const purchase = await owner.ok("POST", "/asset-purchase", { supplierId: mine, date: today(), taxPercent: 15, lines: [{ name: "Scanner", categoryId, qty: 1, price: 200 }] });
    await owner.ok("POST", `/asset-purchase/${idOf(purchase)}/post`);
    const report = (supplierId: string) => owner.send("GET", `/purchase/purchase-invoice/recoverable-tax-report?supplierId=${supplierId}`);
    assert.equal((await report(mine)).result.totalTaxAmount, 30);
    assert.equal((await report(other)).result?.totalTaxAmount || 0, 0);
  });
});
