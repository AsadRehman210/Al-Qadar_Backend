// Customers, suppliers, sales, quotations, purchases and the notes against them:
// every action, the good cases, the bad ones, the edges and what each one does to
// stock and the books.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, rowsOf, today } from "./helpers/api";
import { accountBalance, assertBalanced, newShop, purchase, sale, saleBody, Shop, stockOf } from "./helpers/books";
import { BAD_ID, no } from "./helpers/expect";
import { dayShift, move } from "./helpers/ops";

const pay = (amount: unknown, extra: Record<string, unknown> = {}) => ({ date: today(), amount, method: "Cash", ...extra });

for (const party of ["customer", "supplier"] as const) {
  const base = party === "customer" ? "/sales/customer" : "/purchase/supplier";

  describe(`${party}s`, () => {
    let owner: Client;
    let n = 0;
    const body = (extra: Record<string, unknown> = {}) => ({ name: `Party ${++n}`, phone: `+9665000000${String(n).padStart(2, "0")}`, address: "Street 1", ...extra });

    before(async () => {
      owner = await newTenant();
    });

    it("is created, read back and edited", async () => {
      const made = await owner.ok("POST", base, body({ email: "a@b.co", openingBalance: 100 }));
      await owner.ok("PUT", `${base}/${idOf(made)}`, { name: "Renamed", address: "Street 2" });
      const after = await owner.ok("GET", `${base}/${idOf(made)}`);
      assert.equal(after.name, "Renamed");
      assert.equal(after.address, "Street 2");
      await assertBalanced(owner);
    });

    it("refuses missing, duplicate and malformed details", async () => {
      const first = body();
      await owner.ok("POST", base, first);
      for (const bad of [
        { phone: "+966511111111", address: "x" },
        { name: "No phone", address: "x" },
        body({ phone: first.phone }),
        body({ email: "not-an-email" }),
        body({ openingBalance: -1 }),
        body({ openingBalance: 10.005 }),
        body({ openingBalance: "abc" }),
      ]) await no(owner, "POST", base, bad);
      if (party === "customer") {
        await no(owner, "POST", base, body({ creditLimit: -1 }));
        await no(owner, "POST", base, body({ creditDays: -1 }));
      }
      await no(owner, "GET", `${base}/${BAD_ID}`);
      await no(owner, "GET", `${base}/not-an-id`);
      await no(owner, "PUT", `${base}/${BAD_ID}`, { name: "x" });
      await no(owner, "DELETE", `${base}/${BAD_ID}`);
    });

    it("holds the opening balance to its limits", async () => {
      await owner.ok("POST", base, body({ openingBalance: 0 }));
      await owner.ok("POST", base, body({ openingBalance: 0.01 }));
      await owner.ok("POST", base, body({ openingBalance: 999999999 }));
      await no(owner, "POST", base, body({ openingBalance: 1000000000 }));
    });

    it("holds text fields to their limits", async () => {
      await owner.ok("POST", base, body({ name: "n".repeat(100), address: "a".repeat(250) }));
      await no(owner, "POST", base, body({ name: "n".repeat(101) }));
      await no(owner, "POST", base, body({ address: "a".repeat(251) }));
      await no(owner, "POST", base, body({ name: "   " }));
    });

    it("takes payments against the opening balance, up to what is owed", async () => {
      const made = await owner.ok("POST", base, body({ openingBalance: 100 }));
      const url = `${base}/${idOf(made)}/opening-balance/payments`;
      // Money out to a supplier needs cash; the company starts with 10,000.
      for (const amount of [0, -1, 1.005, 100.01]) await no(owner, "POST", url, pay(amount));
      await no(owner, "POST", url, pay(10, { date: dayShift(2) }));
      await owner.ok("POST", url, pay(40));
      await no(owner, "PUT", `${base}/${idOf(made)}`, { openingBalance: 30 });
      await owner.ok("POST", url, pay(60));
      await no(owner, "POST", url, pay(0.01));
      await assertBalanced(owner);
    });

    it("is deleted only while nothing hangs on it", async () => {
      const clean = await owner.ok("POST", base, body());
      await owner.ok("DELETE", `${base}/${idOf(clean)}`);
      await no(owner, "GET", `${base}/${idOf(clean)}`);
      const owing = await owner.ok("POST", base, body({ openingBalance: 5 }));
      await no(owner, "DELETE", `${base}/${idOf(owing)}`);
    });

    it("shows its invoices, payments and balance on the statement", async () => {
      const shop = await newShop(owner);
      const id = party === "customer" ? shop.customerId : shop.supplierId;
      const invoice = party === "customer"
        ? (await purchase(owner, shop, 10), await sale(owner, shop, 2))
        : await purchase(owner, shop, 10);
      const path = party === "customer" ? "/sales/sale-invoice" : "/purchase/purchase-invoice";
      await owner.ok("POST", `${path}/${idOf(invoice)}/payments`, pay(100));
      assert.equal(rowsOf(await owner.ok("GET", `${base}/${id}/invoices`)).length, 1);
      assert.equal(rowsOf(await owner.ok("GET", `${base}/${id}/payments`)).length, 1);
      assert.ok(rowsOf(await owner.ok("GET", `${base}/${id}/ledger?limit=50`)).length >= 2);
      const balance = await owner.ok("GET", `${base}/${id}/balance`);
      const due = invoice.total - 100;
      assert.ok(JSON.stringify(balance).includes(String(due)), `balance ${JSON.stringify(balance)} does not show ${due}`);
      await owner.ok("GET", `${base}/${id}/debit-credit-balance`);
      for (const what of ["invoices", "payments"]) {
        await no(owner, "GET", `${base}/${id}/${what}?fromDate=abc`);
        await no(owner, "GET", `${base}/${id}/${what}?fromDate=${today()}&toDate=${dayShift(-3)}`);
      }
      await no(owner, "DELETE", `${base}/${id}`);
    });
  });
}

describe("sale invoice actions", () => {
  let owner: Client;
  let shop: Shop;
  const make = async (qty = 2) => idOf(await sale(owner, shop, qty));
  const get = (id: string) => owner.ok("GET", `/sales/sale-invoice/${id}`);
  const delivery = (id: string, status: string) => owner.send("PATCH", `/sales/sale-invoice/${id}/delivery-status`, { status });
  const url = (id: string, rest = "") => `/sales/sale-invoice/${id}${rest}`;
  const WHY = { reason: "Entered by mistake" };
  const remove = (id: string) => `/sales/sale-invoice/${id}?reason=Entered%20by%20mistake`;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    await purchase(owner, shop, 100);
  });

  it("refuses incomplete and impossible invoices", async () => {
    const good = saleBody(shop, 1);
    for (const bad of [
      { ...good, customerId: undefined },
      { ...good, warehouseId: undefined },
      { ...good, deliveryDate: undefined },
      { ...good, products: [] },
      { ...good, customerId: BAD_ID },
      { ...good, warehouseId: BAD_ID },
      { ...good, customerId: "abc" },
      { ...good, deliveryDate: "31-31-2026" },
      { ...good, taxPercent: -1 },
      { ...good, taxPercent: 101 },
      { ...good, invoiceDate: dayShift(2) },
      { ...good, products: [{ variantId: BAD_ID, qty: 1, price: 1 }] },
      { ...good, products: [{ variantId: shop.variantId, qty: "two", price: 1 }] },
      { ...good, products: [{ variantId: shop.variantId, qty: 1, price: 0 }] },
      { ...good, products: [{ variantId: shop.variantId, qty: 2, price: 999999999 }] },
      { ...good, products: "no" },
    ]) await no(owner, "POST", "/sales/sale-invoice", bad);
  });

  it("accepts the smallest quantity and the tax limits", async () => {
    const small = await sale(owner, shop, 0.001);
    await owner.ok("DELETE", remove(idOf(small)));
    for (const taxPercent of [0, 100]) {
      const made = await owner.ok("POST", "/sales/sale-invoice", { ...saleBody(shop, 1), taxPercent });
      assert.equal(made.total, taxPercent ? 200 : 100);
      await owner.ok("DELETE", remove(idOf(made)));
    }
    await assertBalanced(owner);
  });

  it("edits a pending invoice, moving its reservation and receivable with it", async () => {
    const id = await make(2);
    const owed = await accountBalance(owner, "1100");
    await owner.ok("PUT", url(id), { products: [{ variantId: shop.variantId, qty: 5, price: 100 }] });
    assert.equal((await get(id)).total, 575);
    assert.equal((await stockOf(owner, shop)).reserved, 5);
    assert.equal(await accountBalance(owner, "1100"), owed + 345);
    await no(owner, "PUT", url(id), { products: [{ variantId: shop.variantId, qty: 101, price: 100 }] });
    await no(owner, "PUT", url(id), { products: [] });
    await no(owner, "PUT", url(BAD_ID), { notes: "x" });
    await owner.ok("POST", url(id, "/payments"), pay(500));
    await no(owner, "PUT", url(id), { products: [{ variantId: shop.variantId, qty: 1, price: 100 }] });
    await assertBalanced(owner);
  });

  it("goes Pending, In transit, Delivered and never backwards", async () => {
    const id = await make();
    const before = await stockOf(owner, shop);
    assert.equal((await delivery(id, "InTransit")).success, true);
    assert.equal((await stockOf(owner, shop)).onHand, before.onHand);
    assert.equal((await delivery(id, "Delivered")).success, true);
    assert.equal((await stockOf(owner, shop)).onHand, before.onHand - 2);
    for (const status of ["Pending", "InTransit", "Cancelled", "Nonsense", ""]) assert.equal((await delivery(id, status)).success, false, `Delivered → ${status}`);
    await no(owner, "PATCH", url(BAD_ID, "/delivery-status"), { status: "Delivered" });
    await assertBalanced(owner);
  });

  it("frees the stock and the receivable when cancelled, and takes no money after", async () => {
    const before = [await stockOf(owner, shop), await accountBalance(owner, "1100")];
    const id = await make(3);
    await owner.ok("PATCH", url(id, "/delivery-status"), { status: "Cancelled", ...WHY });
    assert.deepEqual([await stockOf(owner, shop), await accountBalance(owner, "1100")], before);
    assert.equal((await get(id)).balanceDue, 0);
    await no(owner, "POST", url(id, "/payments"), pay(10));
    assert.equal((await delivery(id, "Delivered")).success, false);
    await assertBalanced(owner);
  });

  it("checks every payment and refund", async () => {
    const id = await make(1);
    for (const bad of [pay(0), pay(-1), pay(1.005), pay("abc"), pay(115.01), pay(10, { date: dayShift(2) }), pay(10, { date: dayShift(-5) }), pay(10, { date: undefined }), pay(10, { method: "Bank", bankAccountId: BAD_ID })])
      await no(owner, "POST", url(id, "/payments"), bad);
    await owner.ok("POST", url(id, "/payments"), pay(0.01));
    await owner.ok("POST", url(id, "/payments"), pay(114.99));
    await no(owner, "POST", url(id, "/payments"), pay(0.01));
    await no(owner, "POST", url(id, "/refunds"), pay(1)); // nothing over-paid
    await no(owner, "DELETE", remove(id));
    await no(owner, "PATCH", url(id, "/delivery-status"), { status: "Cancelled" }); // no reason given
    await owner.ok("PATCH", url(id, "/delivery-status"), { status: "Cancelled", ...WHY });
    for (const bad of [pay(115.01), pay(0), pay(10, { date: dayShift(2) })]) await no(owner, "POST", url(id, "/refunds"), bad);
    await owner.ok("POST", url(id, "/refunds"), pay(115));
    await no(owner, "POST", url(id, "/refunds"), pay(0.01));
    await assertBalanced(owner);
  });

  it("is deleted while pending and unpaid, giving everything back", async () => {
    const before = [await stockOf(owner, shop), await accountBalance(owner, "1100")];
    const id = await make(4);
    await no(owner, "DELETE", url(id)); // no reason given
    await owner.ok("DELETE", remove(id));
    await no(owner, "GET", url(id));
    await no(owner, "DELETE", remove(id));
    assert.deepEqual([await stockOf(owner, shop), await accountBalance(owner, "1100")], before);
    const sent = await make(1);
    await owner.ok("PATCH", url(sent, "/delivery-status"), { status: "Delivered" });
    await no(owner, "DELETE", remove(sent));
    await assertBalanced(owner);
  });
});

describe("quotation actions", () => {
  let owner: Client;
  let shop: Shop;
  const body = (extra: Record<string, unknown> = {}) => ({ customerId: shop.customerId, warehouseId: shop.warehouseId, taxPercent: 15, lines: [{ variantId: shop.variantId, qty: 2, price: 100 }], ...extra });
  const make = async () => idOf(await owner.ok("POST", "/sales/quotation", body()));
  const url = (id: string, rest = "") => `/sales/quotation/${id}${rest}`;

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
    await purchase(owner, shop, 10);
  });

  it("refuses incomplete and impossible quotations", async () => {
    for (const bad of [
      body({ customerId: undefined }),
      body({ lines: [] }),
      body({ customerId: BAD_ID }),
      body({ validUntil: dayShift(-1) }),
      body({ taxPercent: 101 }),
      body({ lines: [{ variantId: shop.variantId, qty: 0, price: 1 }] }),
      body({ lines: [{ variantId: shop.variantId, qty: 1, price: 1.005 }] }),
    ]) await no(owner, "POST", "/sales/quotation", bad);
    await owner.ok("POST", "/sales/quotation", body({ validUntil: today() }));
  });

  it("is edited only while a draft, and moves through its statuses", async () => {
    const id = await make();
    await owner.ok("PUT", url(id), { lines: [{ variantId: shop.variantId, qty: 3, price: 100 }] });
    assert.equal((await owner.ok("GET", url(id))).total, 345);
    await owner.ok("PATCH", url(id, "/status"), { status: "Sent" });
    await no(owner, "PUT", url(id), { notes: "late change" });
    await owner.ok("PATCH", url(id, "/status"), { status: "Accepted" });
    await no(owner, "PATCH", url(id, "/status"), { status: "Nonsense" });
    await no(owner, "PATCH", url(id, "/status"), {});
    await no(owner, "PATCH", url(id, "/status"), { status: "Converted" });
    await no(owner, "PATCH", url(BAD_ID, "/status"), { status: "Sent" });
  });

  it("converts into one invoice only", async () => {
    const id = await make();
    const invoice = await owner.ok("POST", "/sales/sale-invoice", { ...saleBody(shop, 2), convertedFromQuotationId: id });
    await owner.send("PATCH", url(id, "/mark-converted"), { invoiceId: idOf(invoice) });
    assert.equal((await owner.ok("GET", url(id))).status, "Converted");
    await no(owner, "POST", "/sales/sale-invoice", { ...saleBody(shop, 1), convertedFromQuotationId: id });
    await no(owner, "PATCH", url(id, "/status"), { status: "Draft" });
    await no(owner, "DELETE", url(id));
  });

  it("is not converted once rejected", async () => {
    const id = await make();
    await owner.ok("PATCH", url(id, "/status"), { status: "Rejected" });
    await no(owner, "POST", "/sales/sale-invoice", { ...saleBody(shop, 1), convertedFromQuotationId: id });
  });

  it("can be deleted", async () => {
    const id = await make();
    await owner.ok("DELETE", url(id));
    await no(owner, "GET", url(id));
    await no(owner, "DELETE", url(id));
  });
});

describe("purchase invoice actions", () => {
  let owner: Client;
  let shop: Shop;
  const url = (id: string, rest = "") => `/purchase/purchase-invoice/${id}${rest}`;
  const body = (extra: Record<string, unknown> = {}) => ({ supplierId: shop.supplierId, warehouseId: shop.warehouseId, date: today(), taxPercent: 15, status: "Draft", products: [{ variantId: shop.variantId, qty: 10, price: 40 }], ...extra });
  const make = async (extra: Record<string, unknown> = {}) => idOf(await owner.ok("POST", "/purchase/purchase-invoice", body(extra)));
  const status = (id: string, value: string) => owner.send("PATCH", url(id, "/status"), { status: value });

  before(async () => {
    owner = await newTenant();
    shop = await newShop(owner);
  });

  it("refuses incomplete and impossible invoices", async () => {
    for (const bad of [
      body({ supplierId: undefined }),
      body({ warehouseId: undefined }),
      body({ products: [] }),
      body({ supplierId: BAD_ID }),
      body({ date: dayShift(2) }),
      body({ date: "abc" }),
      body({ taxPercent: 101 }),
      body({ status: "Cancelled" }),
      body({ status: "Nonsense" }),
      body({ products: [{ variantId: shop.variantId, qty: -1, price: 40 }] }),
      body({ products: [{ variantId: shop.variantId, qty: 1.0001, price: 40 }] }),
      body({ products: [{ variantId: shop.variantId, qty: 1, price: 40.005 }] }),
      body({ products: [{ variantId: BAD_ID, qty: 1, price: 40 }] }),
    ]) await no(owner, "POST", "/purchase/purchase-invoice", bad);
  });

  it("adds stock and books only when received, then locks the goods", async () => {
    const id = await make();
    await owner.ok("PUT", url(id), { products: [{ variantId: shop.variantId, qty: 8, price: 40 }] });
    for (const step of ["Ordered", "Transit"]) {
      assert.equal((await status(id, step)).success, true, step);
      assert.equal((await stockOf(owner, shop)).onHand, 0);
      assert.equal(await accountBalance(owner, "2000"), 0);
    }
    assert.equal((await status(id, "Received")).success, true);
    assert.equal((await stockOf(owner, shop)).onHand, 8);
    assert.equal(await accountBalance(owner, "2000"), -368);
    for (const step of ["Draft", "Ordered", "Cancelled", "Nonsense"]) assert.equal((await status(id, step)).success, false, `Received → ${step}`);
    await no(owner, "PUT", url(id), { products: [{ variantId: shop.variantId, qty: 1, price: 40 }] });
    await no(owner, "PUT", url(id), { taxPercent: 0 });
    await assertBalanced(owner);
  });

  it("checks every payment and refund", async () => {
    const id = await make({ status: "Ordered" });
    for (const bad of [pay(0), pay(1.005), pay(460.01), pay(10, { date: dayShift(2) }), pay(10, { date: dayShift(-3) }), pay(10, { method: "Bank", bankAccountId: BAD_ID })])
      await no(owner, "POST", url(id, "/payments"), bad);
    await owner.ok("POST", url(id, "/payments"), pay(100));
    assert.equal((await status(id, "Draft")).success, false);
    await no(owner, "PUT", url(id), { products: [{ variantId: shop.variantId, qty: 1, price: 40 }] });
    await no(owner, "DELETE", url(id));
    await no(owner, "POST", url(id, "/refunds"), pay(1));
    assert.equal((await status(id, "Cancelled")).success, true);
    await no(owner, "POST", url(id, "/payments"), pay(1));
    await no(owner, "POST", url(id, "/refunds"), pay(100.01));
    await owner.ok("POST", url(id, "/refunds"), pay(100));
    assert.equal((await status(id, "Ordered")).success, false);
    await assertBalanced(owner);
  });

  it("is deleted while nothing was received or paid", async () => {
    const id = await make();
    await owner.ok("DELETE", url(id));
    await no(owner, "GET", url(id));
    await no(owner, "DELETE", url(id));
    const received = await make({ status: "Received" });
    await no(owner, "DELETE", url(received));
  });
});

for (const kind of ["credit", "debit"] as const) {
  describe(`${kind} note actions`, () => {
    const kindReason = kind === "credit" ? "Customer return" : "Wrong items received";
    let owner: Client;
    let shop: Shop;
    let invoiceId: string;
    const base = kind === "credit" ? "/sales/credit-note" : "/purchase/debit-note";
    const price = kind === "credit" ? 100 : 40;
    const note = (qty: number, extra: Record<string, unknown> = {}) => ({
      ...(kind === "credit" ? { customerId: shop.customerId } : { supplierId: shop.supplierId }),
      originalInvoiceId: invoiceId,
      warehouseId: shop.warehouseId,
      date: today(),
      reason: kindReason,
      taxPercent: 15,
      products: [{ variantId: shop.variantId, qty, price }],
      ...extra,
    });
    const make = async (qty: number) => idOf(await owner.ok("POST", base, note(qty)));
    const status = (id: string, value: string) => owner.send("PATCH", `${base}/${id}/status`, { status: value });

    before(async () => {
      owner = await newTenant();
      shop = await newShop(owner);
      const bought = idOf(await purchase(owner, shop, 10));
      if (kind === "credit") {
        invoiceId = idOf(await sale(owner, shop, 5));
      } else invoiceId = bought;
    });

    it("is raised only against delivered or received goods", async () => {
      if (kind === "credit") {
        await no(owner, "POST", base, note(1));
        await owner.ok("PATCH", `/sales/sale-invoice/${invoiceId}/delivery-status`, { status: "Delivered" });
      } else {
        const draft = idOf(await purchase(owner, shop, 1, 40, { status: "Draft" }));
        await no(owner, "POST", base, note(1, { originalInvoiceId: draft }));
      }
      const lines = await owner.ok("GET", `${base}/returnable/${invoiceId}`);
      assert.ok(JSON.stringify(lines).includes(shop.variantId));
      await no(owner, "GET", `${base}/returnable/${BAD_ID}`);
    });

    it("refuses incomplete and impossible notes", async () => {
      for (const bad of [
        note(1, { originalInvoiceId: BAD_ID }),
        note(1, { originalInvoiceId: undefined }),
        note(1, { products: [] }),
        note(1, kind === "credit" ? { customerId: BAD_ID } : { supplierId: BAD_ID }),
        note(1, { date: dayShift(2) }),
        note(1, { date: dayShift(-3) }),
        note(1, { discount: -1 }),
        note(1, { discount: 100000 }),
        ...(kind === "credit" ? [note(1, { reason: undefined }), note(1, { reason: "Because" })] : []),
        note(0),
        note(100),
      ]) await no(owner, "POST", base, bad);
    });

    it("moves Draft, Approved, Applied, once, and changes stock and books only then", async () => {
      const before = (await stockOf(owner, shop)).onHand;
      const id = await make(2);
      assert.equal((await stockOf(owner, shop)).onHand, before);
      assert.equal((await status(id, "Applied")).success, false, "Draft → Applied skipped approval");
      assert.equal((await status(id, "Approved")).success, true);
      assert.equal((await status(id, "Applied")).success, true);
      assert.equal((await stockOf(owner, shop)).onHand, before + (kind === "credit" ? 2 : -2));
      assert.equal((await status(id, "Applied")).success, true); // asking again changes nothing
      assert.equal((await stockOf(owner, shop)).onHand, before + (kind === "credit" ? 2 : -2));
      for (const value of ["Draft", "Approved", "Voided", "Nonsense"]) assert.equal((await status(id, value)).success, false, `Applied → ${value}`);
      await assertBalanced(owner);
    });

    it("counts earlier notes against what can still be returned, and a voided one not", async () => {
      // 2 of the goods are already returned.
      const rest = kind === "credit" ? 3 : 8;
      await no(owner, "POST", base, note(rest + 0.001));
      const id = await make(rest);
      await no(owner, "POST", base, note(1));
      assert.equal((await status(id, "Voided")).success, true);
      assert.equal((await status(id, "Approved")).success, false, "a voided note was approved");
      await make(rest);
      await assertBalanced(owner);
    });
  });
}

describe("quotation to money, end to end", () => {
  it("keeps stock and books right from purchase to refund", async () => {
    const owner = await newTenant();
    const shop = await newShop(owner);
    await purchase(owner, shop, 10);
    const quote = await owner.ok("POST", "/sales/quotation", { customerId: shop.customerId, warehouseId: shop.warehouseId, taxPercent: 15, lines: [{ variantId: shop.variantId, qty: 4, price: 100 }] });
    await move(owner, `/sales/quotation/${idOf(quote)}`, ["Sent", "Accepted"]);
    const invoice = await owner.ok("POST", "/sales/sale-invoice", { ...saleBody(shop, 4), convertedFromQuotationId: idOf(quote) });
    await owner.ok("POST", `/sales/sale-invoice/${idOf(invoice)}/payments`, pay(460));
    await owner.ok("PATCH", `/sales/sale-invoice/${idOf(invoice)}/delivery-status`, { status: "Delivered" });
    const note = await owner.ok("POST", "/sales/credit-note", { customerId: shop.customerId, originalInvoiceId: idOf(invoice), warehouseId: shop.warehouseId, date: today(), reason: "Customer return", taxPercent: 15, products: [{ variantId: shop.variantId, qty: 1, price: 100 }] });
    await move(owner, `/sales/credit-note/${idOf(note)}`, ["Approved", "Applied"]);
    await owner.ok("POST", `/sales/sale-invoice/${idOf(invoice)}/refunds`, pay(115));
    assert.deepEqual(await stockOf(owner, shop), { onHand: 7, reserved: 0, available: 7 });
    assert.equal(await accountBalance(owner, "1100"), 0);
    assert.equal(await accountBalance(owner, "1000"), 10345);
    await assertBalanced(owner);
  });
});
