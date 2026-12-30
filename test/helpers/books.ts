import assert from "node:assert/strict";
import { Client, idOf, rowsOf, today } from "./api";

export const money = (n: number): number => Math.round(n * 100) / 100;

export const trialBalance = async (owner: Client) => {
  const result = await owner.ok("GET", "/finance/reports/trial-balance");
  const rows = rowsOf(result).length ? rowsOf(result) : result.accounts || [];
  const total = (key: "debit" | "credit") => money(rows.reduce((sum: number, row: any) => sum + (row[key] || 0), 0));
  return { rows, debit: result.totalDebit ?? total("debit"), credit: result.totalCredit ?? total("credit") };
};

export const assertBalanced = async (owner: Client): Promise<void> => {
  const { debit, credit } = await trialBalance(owner);
  assert.ok(debit > 0, "trial balance is empty");
  assert.equal(money(debit), money(credit), "debits and credits differ");
};

// Net balance of one ledger account (debit minus credit).
export const accountBalance = async (owner: Client, code: string): Promise<number> => {
  const { rows } = await trialBalance(owner);
  const row = rows.find((r: any) => String(r.code ?? r.accountCode) === code);
  return row ? money((row.debit || 0) - (row.credit || 0)) : 0;
};

let items = 0;

// A warehouse, a product with one variant, a supplier and a customer.
export const newShop = async (owner: Client) => {
  const n = ++items;
  const warehouse = await owner.ok("POST", "/warehouse/warehouse", { name: `Store ${n}`, code: `ST-${n}` });
  const category = await owner.ok("POST", "/inventory/category", { name: `Goods ${n}` });
  const product = await owner.ok("POST", "/inventory/product", {
    productName: `Item ${n}`,
    categoryId: idOf(category),
    isRawMaterial: false,
  });
  const sku = `SKU-${n}`;
  const variant = await owner.ok("POST", "/inventory/variant", {
    productId: idOf(product),
    sku,
    costPrice: 40,
    salePrice: 100,
    unit: "pcs",
  });
  const supplier = await owner.ok("POST", "/purchase/supplier", { name: `Supplier ${n}`, phone: `+92320000000${n}`, address: "Road 1" });
  const customer = await owner.ok("POST", "/sales/customer", { name: `Customer ${n}`, phone: `+92330000000${n}`, address: "Road 2" });
  return { sku, warehouseId: idOf(warehouse), variantId: idOf(variant), supplierId: idOf(supplier), customerId: idOf(customer) };
};

export type Shop = Awaited<ReturnType<typeof newShop>>;

export const purchase = (owner: Client, shop: Shop, qty: number, price = 40, extra: Record<string, unknown> = {}) =>
  owner.ok("POST", "/purchase/purchase-invoice", {
    supplierId: shop.supplierId,
    warehouseId: shop.warehouseId,
    date: today(),
    taxPercent: 15,
    status: "Received",
    products: [{ variantId: shop.variantId, qty, price }],
    ...extra,
  });

export const saleBody = (shop: Shop, qty: number, price = 100) => ({
  customerId: shop.customerId,
  warehouseId: shop.warehouseId,
  deliveryDate: today(),
  taxPercent: 15,
  products: [{ variantId: shop.variantId, qty, price }],
});

export const sale = (owner: Client, shop: Shop, qty: number, price = 100) =>
  owner.ok("POST", "/sales/sale-invoice", saleBody(shop, qty, price));

export const stockOf = async (owner: Client, shop: Shop) => {
  const rows = rowsOf(await owner.ok("GET", `/inventory/stock?search=${shop.sku}`));
  const row = rows[0] || { totalQty: 0, availableQty: 0, reservedQty: 0 };
  return { onHand: row.totalQty, reserved: row.reservedQty, available: row.availableQty };
};

export const newEmployee = async (owner: Client) => {
  const n = ++items;
  const department = await owner.ok("POST", "/department", { name: `Operations ${n}`, code: `OPS-${n}` });
  const designation = await owner.ok("POST", "/designation", { level: "Staff", grade: "G-1", title: `Clerk ${n}`, departmentId: idOf(department) });
  const employee = await owner.ok("POST", "/employee", {
    first_name: `Staff ${n}`,
    departmentId: idOf(department),
    designationId: idOf(designation),
    joining_date: `${Number(today().slice(0, 4)) - 1}-01-01`,
  });
  return idOf(employee);
};

export const newWarehouse = async (owner: Client): Promise<string> => {
  const n = ++items;
  return idOf(await owner.ok("POST", "/warehouse/warehouse", { name: `Depot ${n}`, code: `DP-${n}` }));
};

// An empty list answers "No Record Found" (success: false), so that is not a failure.
export const batchesOf = async (owner: Client, variantId: string, warehouseId: string): Promise<any[]> => {
  const reply = await owner.send("GET", `/inventory/stock-batch?variantId=${variantId}&warehouseId=${warehouseId}`);
  if (!reply.success) assert.match(String(reply.message), /no record/i);
  return rowsOf(reply.result);
};

export const onHandAt = async (owner: Client, variantId: string, warehouseId: string): Promise<number> =>
  (await batchesOf(owner, variantId, warehouseId)).reduce((sum: number, b: any) => sum + (b.remainingQty || 0), 0);
