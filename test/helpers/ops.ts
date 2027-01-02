// One company with a little of everything in Operations and Finance, so the list,
// filter and pagination checks have real rows to work on.
import { Client, idOf, rowsOf, today } from "./api";
import { newEmployee, newShop, newWarehouse, purchase, sale, Shop, batchesOf } from "./books";

export const dayShift = (days: number): string => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
// Days ago, but never before 1 January: new books take nothing from last year.
const past = (days: number): string => {
  const first = `${new Date().getFullYear()}-01-01`;
  return dayShift(-days) < first ? first : dayShift(-days);
};

export const bankOf = async (owner: Client, type: "Cash" | "Bank"): Promise<any> =>
  rowsOf(await owner.ok("GET", "/finance/bank-account?limit=100")).find((b: any) => b.type === type);

export const chartOf = async (owner: Client): Promise<any[]> => rowsOf(await owner.ok("GET", "/finance/chart-of-account?limit=200"));

export const move = (owner: Client, path: string, statuses: string[]) =>
  statuses.reduce(async (done: Promise<any>, status) => {
    await done;
    return owner.ok("PATCH", `${path}/status`, { status });
  }, Promise.resolve(null));

export const delivered = async (owner: Client, shop: Shop, qty: number, price = 100): Promise<string> => {
  const id = idOf(await sale(owner, shop, qty, price));
  await owner.ok("PATCH", `/sales/sale-invoice/${id}/delivery-status`, { status: "Delivered" });
  return id;
};

export const seedOps = async (owner: Client) => {
  const shops: Shop[] = [];
  const purchases: string[] = [];
  const sales: string[] = [];
  for (let i = 0; i < 4; i++) {
    const shop = await newShop(owner);
    shops.push(shop);
    purchases.push(idOf(await purchase(owner, shop, 30)));
    sales.push(await delivered(owner, shop, 3));
  }
  const [first] = shops;
  const pay = { date: today(), amount: 50, method: "Cash" };
  await owner.ok("POST", `/sales/sale-invoice/${sales[0]}/payments`, pay);
  await owner.ok("POST", `/purchase/purchase-invoice/${purchases[0]}/payments`, pay);
  // One of each other state.
  await purchase(owner, first, 5, 40, { status: "Draft" });
  await purchase(owner, first, 5, 40, { status: "Ordered" });
  await sale(owner, first, 1);

  for (const [i, shop] of shops.entries()) {
    const quote = await owner.ok("POST", "/sales/quotation", { customerId: shop.customerId, warehouseId: shop.warehouseId, taxPercent: 15, lines: [{ variantId: shop.variantId, qty: 1, price: 100 }] });
    if (i === 1) await move(owner, `/sales/quotation/${idOf(quote)}`, ["Sent"]);
    const cn = await owner.ok("POST", "/sales/credit-note", { customerId: shop.customerId, originalInvoiceId: sales[i], warehouseId: shop.warehouseId, date: today(), reason: "Customer return", taxPercent: 15, products: [{ variantId: shop.variantId, qty: 1, price: 100 }] });
    if (i === 1) await move(owner, `/sales/credit-note/${idOf(cn)}`, ["Approved"]);
    const dn = await owner.ok("POST", "/purchase/debit-note", { supplierId: shop.supplierId, originalInvoiceId: purchases[i], warehouseId: shop.warehouseId, date: today(), taxPercent: 15, products: [{ variantId: shop.variantId, qty: 1, price: 40 }] });
    if (i === 1) await move(owner, `/purchase/debit-note/${idOf(dn)}`, ["Approved"]);
  }

  // Warehouse movements.
  const second = await newWarehouse(owner);
  const batchId = idOf((await batchesOf(owner, first.variantId, first.warehouseId))[0]);
  const items = [{ variantId: first.variantId, batchId, qty: 1 }];
  for (let i = 0; i < 3; i++) {
    const t = await owner.ok("POST", "/warehouse/stock-transfer", { fromWarehouseId: first.warehouseId, toWarehouseId: second, date: today(), items });
    if (i === 0) await owner.ok("POST", `/warehouse/stock-transfer/${idOf(t)}/approve`, {});
    const issue = await owner.ok("POST", "/warehouse/stock-issue", { warehouseId: first.warehouseId, date: today(), issueType: ["Damage", "Sample", "Internal Use"][i], items });
    if (i === 0) await owner.ok("POST", `/warehouse/stock-issue/${idOf(issue)}/reverse`, { reason: "Counted wrong" });
    const made = await owner.ok("POST", "/inventory/production", {
      outputVariantId: shops[3].variantId,
      completedDate: today(),
      rawLines: [{ variantId: shops[1].variantId, warehouseId: shops[1].warehouseId, quantity: 1 }],
      outputLines: [{ warehouseId: shops[1].warehouseId, quantity: 1 }],
    });
    if (i === 0) await owner.ok("POST", `/inventory/production/${idOf(made)}/complete`, {});
  }
  // Damaged customer returns make quarantine lots.
  for (const [i, shop] of shops.slice(2).entries()) {
    const saleId = await delivered(owner, shop, 2);
    const cn = await owner.ok("POST", "/sales/credit-note", { customerId: shop.customerId, originalInvoiceId: saleId, warehouseId: shop.warehouseId, date: today(), reason: "Damaged goods", taxPercent: 15, products: [{ variantId: shop.variantId, qty: 1 + i, price: 100 }] });
    await move(owner, `/sales/credit-note/${idOf(cn)}`, ["Approved", "Applied"]);
  }

  // Assets.
  const employeeId = await newEmployee(owner);
  const categoryIds: string[] = [];
  for (const code of ["AA", "BB", "CC"]) categoryIds.push(idOf(await owner.ok("POST", "/asset-category", { code, name: `Category ${code}` })));
  const assets: string[] = [];
  for (let i = 0; i < 4; i++) {
    assets.push(idOf(await owner.ok("POST", "/asset", { name: `Asset ${i}`, categoryId: categoryIds[i % 3], acquisitionType: "opening", purchaseDate: today(), purchaseCost: 1000, currentValue: 1000, usefulLifeYears: 3, location: `Room ${i % 2}` })));
  }
  await owner.ok("POST", `/asset/${assets[0]}/assign`, { employeeId, assignedDate: today() });
  for (let i = 0; i < 3; i++) {
    const made = await owner.ok("POST", "/asset-purchase", { supplierId: shops[i].supplierId, date: today(), lines: [{ name: `Printer ${i}`, categoryId: categoryIds[0], qty: 1, price: 100 }] });
    if (i === 0) await owner.ok("POST", `/asset-purchase/${idOf(made)}/post`);
  }

  // Finance.
  const cash = await bankOf(owner, "Cash");
  const bank = await bankOf(owner, "Bank");
  const chart = await chartOf(owner);
  const revenue = idOf(chart.find((a) => a.type === "Revenue" && /^4[1-9]/.test(a.code)) || chart.find((a) => a.type === "Revenue"));
  const expenseAcc = idOf(chart.find((a) => a.type === "Expense" && /^5[4-9]/.test(a.code)) || chart.find((a) => a.type === "Expense"));
  for (let i = 0; i < 4; i++) {
    const e = await owner.ok("POST", "/finance/business-expense", { date: past(i), category: `Office ${i}`, amount: 10 + i, bankAccountId: idOf(cash), expenseAccountId: expenseAcc });
    const n = await owner.ok("POST", "/finance/income-entry", { date: past(i), source: `Service ${i}`, amount: 20 + i, bankAccountId: idOf(cash), revenueAccountId: revenue });
    if (i === 0) {
      await owner.ok("POST", `/finance/business-expense/${idOf(e)}/void`, { reason: "Mistake" });
      await owner.ok("POST", `/finance/income-entry/${idOf(n)}/void`, { reason: "Mistake" });
    }
    await owner.ok("POST", "/finance/bank-statement-line", { bankAccountId: idOf(cash), date: past(i), amount: 5 + i, description: `Line ${i}` });
    await owner.ok("POST", "/finance/reconciliation-session", { bankAccountId: idOf(cash), periodStart: past(40 - i), periodEnd: past(i), statementEndingBalance: 100 });
  }

  return { shops, purchases, sales, second, categoryIds, assets, employeeId, cash, bank, chart, revenue, expenseAcc };
};

export type OpsData = Awaited<ReturnType<typeof seedOps>>;
