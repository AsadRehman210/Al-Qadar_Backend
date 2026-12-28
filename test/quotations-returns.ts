import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, today, rowsOf } from "./helpers/api";
import { accountBalance, assertBalanced, newShop, purchase, sale, Shop, stockOf } from "./helpers/books";

describe("quotations", () => {
  let owner: Client;
  let shop: Shop;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    await purchase(owner, shop, 10);
  });

  it("totals a quotation without touching stock or the books", async () => {
    const receivable = await accountBalance(owner, "1100");
    const quote = await owner.ok("POST", "/sales/quotation", {
      customerId: shop.customerId,
      warehouseId: shop.warehouseId,
      taxPercent: 15,
      lines: [{ variantId: shop.variantId, qty: 4, price: 100 }],
    });
    assert.equal(quote.total, 460);
    assert.deepEqual(await stockOf(owner, shop), { onHand: 10, reserved: 0, available: 10 });
    assert.equal(await accountBalance(owner, "1100"), receivable);
  });
});

describe("credit and debit notes", () => {
  let owner: Client;
  let shop: Shop;
  let purchaseId: string;
  let saleId: string;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    purchaseId = idOf(await purchase(owner, shop, 10));
    saleId = idOf(await sale(owner, shop, 4));
    await owner.ok("PATCH", `/sales/sale-invoice/${saleId}/delivery-status`, { status: "Delivered" });
  });

  const creditNote = (qty: number) => ({
    customerId: shop.customerId,
    originalInvoiceId: saleId,
    warehouseId: shop.warehouseId,
    date: today(),
    reason: "Customer return",
    taxPercent: 15,
    products: [{ variantId: shop.variantId, qty, price: 100 }],
  });

  it("refuses to credit more than was sold", async () => {
    await owner.refused("POST", "/sales/credit-note", creditNote(5), /return|exceed|more|quantity/i);
  });

  it("returns goods and lowers the receivable only when applied, and only once", async () => {
    const note = await owner.ok("POST", "/sales/credit-note", creditNote(1));
    assert.equal((await stockOf(owner, shop)).onHand, 6);
    await owner.ok("PATCH", `/sales/credit-note/${idOf(note)}/status`, { status: "Approved" });
    await owner.ok("PATCH", `/sales/credit-note/${idOf(note)}/status`, { status: "Applied" });
    await owner.send("PATCH", `/sales/credit-note/${idOf(note)}/status`, { status: "Applied" });
    assert.equal((await stockOf(owner, shop)).onHand, 7);
    assert.equal(await accountBalance(owner, "1100"), 345);
    await assertBalanced(owner);
  });

  it("keeps damaged returns out of sellable stock", async () => {
    const note = await owner.ok("POST", "/sales/credit-note", { ...creditNote(1), reason: "Damaged goods" });
    await owner.ok("PATCH", `/sales/credit-note/${idOf(note)}/status`, { status: "Approved" });
    await owner.ok("PATCH", `/sales/credit-note/${idOf(note)}/status`, { status: "Applied" });
    assert.equal((await stockOf(owner, shop)).onHand, 7);
    await assertBalanced(owner);
  });

  it("sends goods back to the supplier and lowers the payable when applied", async () => {
    const note = await owner.ok("POST", "/purchase/debit-note", {
      supplierId: shop.supplierId,
      originalInvoiceId: purchaseId,
      warehouseId: shop.warehouseId,
      date: today(),
      taxPercent: 15,
      products: [{ variantId: shop.variantId, qty: 2, price: 40 }],
    });
    await owner.ok("PATCH", `/purchase/debit-note/${idOf(note)}/status`, { status: "Approved" });
    await owner.ok("PATCH", `/purchase/debit-note/${idOf(note)}/status`, { status: "Applied" });
    assert.equal((await stockOf(owner, shop)).onHand, 5);
    assert.equal(await accountBalance(owner, "2000"), -368); // 460 owed less 80 + VAT returned
    await assertBalanced(owner);
  });
});

describe("fully returned bills and discarded returns", () => {
  it("shows Returned, and books a disposed lot as a loss", async () => {
    const owner = await newTenant();
    const shop = await newShop(owner);
    const invoiceId = idOf(await purchase(owner, shop, 10));
    const saleId = idOf(await sale(owner, shop, 4));
    await owner.ok("PATCH", `/sales/sale-invoice/${saleId}/delivery-status`, { status: "Delivered" });
    const apply = async (path: string, note: unknown) => {
      const id = idOf(await owner.ok("POST", path, note));
      for (const status of ["Approved", "Applied"]) await owner.ok("PATCH", `${path}/${id}/status`, { status });
    };

    await apply("/sales/credit-note", { customerId: shop.customerId, originalInvoiceId: saleId, warehouseId: shop.warehouseId, date: today(), reason: "Expired", taxPercent: 15, products: [{ variantId: shop.variantId, qty: 4, price: 100 }] });
    assert.equal((await owner.ok("GET", `/sales/sale-invoice/${saleId}`)).paymentStatus, "Returned");
    assert.equal(rowsOf(await owner.ok("GET", "/sales/sale-invoice?paymentStatus=Returned")).length, 1);

    const lot = rowsOf(await owner.ok("GET", "/inventory/quarantine-lot"))[0];
    const [cogs, loss] = [await accountBalance(owner, "5300"), await accountBalance(owner, "5310")];
    await owner.ok("POST", `/inventory/quarantine-lot/${idOf(lot)}/dispose`, { reason: "Unusable" });
    assert.equal(await accountBalance(owner, "5310"), loss + 160);
    assert.equal(await accountBalance(owner, "5300"), cogs - 160);
    await assertBalanced(owner);

    await apply("/purchase/debit-note", { supplierId: shop.supplierId, originalInvoiceId: invoiceId, warehouseId: shop.warehouseId, date: today(), reason: "Wrong entry", taxPercent: 15, products: [{ variantId: shop.variantId, qty: 10, price: 40 }] });
    assert.equal((await owner.ok("GET", `/purchase/purchase-invoice/${invoiceId}`)).paymentStatus, "Returned");
    assert.equal(rowsOf(await owner.ok("GET", "/purchase/purchase-invoice?paymentStatus=Returned")).length, 1);
  });
});
