// The shape of the request bodies that move money or stock: is a number a
// number, a list a list, an id an id. Only types are checked here. Whether a
// field is required and what values are allowed stays in the controllers and
// services. Unknown fields are left alone, and null / "" mean "not given".
import { z } from "zod";

const blank = (v: unknown) => (v === "" ? null : v);
const optional = (schema: z.ZodTypeAny) => z.preprocess(blank, schema.nullish());

const isNumber = (v: unknown) =>
  (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));
const number = optional(z.custom(isNumber, { error: "must be a number." }));
const id = optional(z.string({ error: "is not a valid id." }).regex(/^[a-f0-9]{24}$/i, { error: "is not a valid id." }));
const date = optional(z.string({ error: "is not a valid date." }).refine((s) => !Number.isNaN(Date.parse(s)), { error: "is not a valid date." }));
const text = optional(z.string({ error: "must be text." }));
const object = (shape: Record<string, z.ZodTypeAny>) => z.looseObject(shape);
const list = (item: z.ZodTypeAny) => optional(z.array(item, { error: "must be a list." }));

const line = object({ variantId: id, qty: number, price: number, taxPercent: number, batchId: id });
const stockItem = object({ variantId: id, batchId: id, qty: number });

export const schemas = {
  saleInvoice: object({ customerId: id, warehouseId: id, date, deliveryDate: date, taxPercent: number, products: list(line) }),
  purchaseInvoice: object({ supplierId: id, warehouseId: id, date, taxPercent: number, status: text, products: list(line) }),
  quotation: object({ customerId: id, warehouseId: id, validUntil: date, taxPercent: number, lines: list(line) }),
  creditNote: object({ customerId: id, originalInvoiceId: id, warehouseId: id, date, taxPercent: number, products: list(line) }),
  debitNote: object({ supplierId: id, originalInvoiceId: id, warehouseId: id, date, taxPercent: number, products: list(line) }),
  payment: object({ date, amount: number, method: text, bankAccountId: text }),
  businessExpense: object({ date, amount: number, taxAmount: number, category: text, bankAccountId: id, expenseAccountId: id }),
  incomeEntry: object({ date, amount: number, source: text, bankAccountId: id, revenueAccountId: id }),
  payrollRun: object({ month: text, employeeIds: list(z.string({ error: "is not a valid id." }).regex(/^[a-f0-9]{24}$/i, { error: "is not a valid id." })) }),
  salary: object({ employeeId: id, basic_salary: number, effective_from: date }),
  stockTransfer: object({ fromWarehouseId: id, toWarehouseId: id, date, items: list(stockItem) }),
  stockIssue: object({ warehouseId: id, date, issueType: text, items: list(stockItem) }),
};
