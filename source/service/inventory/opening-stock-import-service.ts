import { logAccountEvent } from "../account/account-event-service";
import { transactional } from "../../utility/helper/transaction";
import { AccountModel } from "../../model/account/account-model";
import { ProductModel } from "../../model/inventory/product-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { SupplierModel } from "../../model/purchase/supplier-model";
import { TenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import { AccountRole } from "../../utility/helper/constants/enum";
import * as purchaseInvoiceService from "../purchase/purchase-invoice-service";
import { PurchaseInvoiceModel } from "../../model/purchase/purchase-invoice-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { createJournalEntry } from "../finance/journal-service";
import { ensureAccountsPayable } from "../../utility/helper/finance-accounts";

export interface OpeningStockRowInput {
  sku?: unknown;
  warehouseCode?: unknown;
  qty?: unknown;
  unitCost?: unknown;
  expiryDate?: unknown;
  /** Supplier phone. Optional — blank rows go to the "Opening Stock" supplier. */
  supplierPhone?: unknown;
}

export interface OpeningStockRowError {
  row: number;
  message: string;
}

export interface OpeningStockStatus {
  imported: boolean;
  importedAt: Date | null;
}

type ProductTypeValue = "Finished Product" | "Raw Material";

interface NormalizedRow {
  excelRow: number;
  sku: string;
  warehouseCode: string;
  qty: number;
  unitCost: number;
  expiryDate?: string;
  supplierPhone: string;
}

const OPENING_NOTES = "Opening stock import";

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const trimStr = (value: unknown): string => (value === null || value === undefined ? "" : String(value).trim());

/** Digits only — so +923… and 923… (Excel number) match the same supplier. */
const phoneDigits = (value: string): string => value.replace(/\D/g, "");

/** Recover phone from Excel number / scientific notation; keep leading +. */
const normalizePhone = (value: unknown): string => {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number" && Number.isFinite(value)) {
    return `+${String(Math.round(value))}`;
  }
  let s = String(value).trim().replace(/^'/, "").replace(/\s+/g, "");
  if (/e[+-]?\d+$/i.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) s = String(Math.round(n));
  }
  if (/^\d+$/.test(s)) return `+${s}`;
  return s;
};

const nameEquals = (name: string) => ({ $regex: new RegExp(`^${escapeRegex(name)}$`, "i") });

const tenantQuery = (scope: TenantScope) => ({
  adminId: scope.adminId || null,
  merchantId: scope.merchantId || null,
});

const toInvoiceProductType = (type: ProductTypeValue): "raw_material" | "final_product" =>
  type === "Raw Material" ? "raw_material" : "final_product";

const toIsoDate = (value: unknown): string | null => {
  if (value === "" || value === null || value === undefined) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const epoch = Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000;
    return new Date(epoch).toISOString().slice(0, 10);
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return "";
};

const toNumber = (value: unknown): number => {
  if (typeof value === "number") return value;
  const n = Number(String(value ?? "").replace(/,/g, "").trim());
  return n;
};

const resolveImportScope = async (
  user: RequestUser,
  body: { adminId?: string | null; merchantId?: string | null }
): Promise<TenantScope | null> => {
  if (user.role === AccountRole.merchant) {
    return { adminId: user.adminId || null, merchantId: user.id };
  }
  if (user.role === AccountRole.admin) {
    return { adminId: user.id, merchantId: null };
  }

  if (body.merchantId) {
    const merchant = await AccountModel.findOne({
      _id: body.merchantId,
      role: AccountRole.merchant,
    }).select("_id adminId").lean();
    if (!merchant) return null;
    return {
      adminId: merchant.adminId ? String(merchant.adminId) : null,
      merchantId: String(merchant._id),
    };
  }
  if (body.adminId) {
    const admin = await AccountModel.findOne({
      _id: body.adminId,
      role: AccountRole.admin,
    }).select("_id").lean();
    if (!admin) return null;
    return { adminId: String(admin._id), merchantId: null };
  }
  return null;
};

const getTenantAccount = async (scope: TenantScope) => {
  const id = scope.merchantId || scope.adminId;
  if (!id) return null;
  return AccountModel.findById(id);
};

const normalizeRows = (rows: OpeningStockRowInput[]): { normalized: NormalizedRow[]; errors: OpeningStockRowError[] } => {
  const errors: OpeningStockRowError[] = [];
  const normalized: NormalizedRow[] = [];
  let dataRow = 0;

  rows.forEach((raw) => {
    const sku = trimStr(raw.sku);
    const warehouseCode = trimStr(raw.warehouseCode);
    const qty = toNumber(raw.qty);
    const unitCost = toNumber(raw.unitCost);
    const expiryRaw = raw.expiryDate;
    const expiryDate = toIsoDate(expiryRaw);
    const supplierPhone = normalizePhone(raw.supplierPhone);

    const qtyEmpty = raw.qty === "" || raw.qty === null || raw.qty === undefined || !Number.isFinite(qty) || qty === 0;
    const costEmpty =
      raw.unitCost === "" || raw.unitCost === null || raw.unitCost === undefined || !Number.isFinite(unitCost) || unitCost === 0;
    const blank =
      !sku &&
      !warehouseCode &&
      !supplierPhone &&
      (expiryRaw === "" || expiryRaw === null || expiryRaw === undefined) &&
      qtyEmpty &&
      costEmpty;
    if (blank) return;

    dataRow += 1;
    const excelRow = dataRow;

    const rowErrors: string[] = [];
    if (!sku) rowErrors.push("sku is required.");
    if (!warehouseCode) rowErrors.push("warehouseCode is required.");
    if (!Number.isFinite(qty) || qty <= 0) rowErrors.push("qty must be a number greater than zero.");
    else if (Math.abs(Math.round(qty * 1000) - qty * 1000) > 1e-6) rowErrors.push("qty can have at most 3 decimal places.");
    if (!Number.isFinite(unitCost) || unitCost < 0) rowErrors.push("unitCost must be a number zero or greater.");
    if (expiryRaw !== "" && expiryRaw !== null && expiryRaw !== undefined && expiryDate === "") {
      rowErrors.push("expiryDate is not a valid date.");
    }

    if (rowErrors.length) {
      errors.push({ row: excelRow, message: rowErrors.join(" ") });
      return;
    }

    normalized.push({
      excelRow,
      sku,
      warehouseCode,
      qty,
      unitCost,
      expiryDate: expiryDate || undefined,
      supplierPhone,
    });
  });

  return { normalized, errors };
};

// Placeholder supplier for opening stock with no real supplier behind it.
// Found by its fixed phone, created once per tenant.
const OPENING_SUPPLIER_PHONE = "OPENING-STOCK";
let openingSupplierCache: Map<string, string> | null = null;
const getOpeningStockSupplier = async (scope: TenantScope, actor: string): Promise<string> => {
  const key = `${scope.adminId}|${scope.merchantId}`;
  openingSupplierCache = openingSupplierCache || new Map();
  const cached = openingSupplierCache.get(key);
  if (cached && (await SupplierModel.exists({ _id: cached }))) return cached;
  const existing = await SupplierModel.findOne({ ...tenantQuery(scope), phone: OPENING_SUPPLIER_PHONE }).select("_id").lean();
  const id = existing
    ? String(existing._id)
    : String(
        (
          await SupplierModel.create({
            name: "Opening Stock",
            phone: OPENING_SUPPLIER_PHONE,
            supplierType: "Opening Stock",
            status: "Active",
            openingBalance: 0,
            adminId: scope.adminId,
            merchantId: scope.merchantId,
            createdBy: actor,
          })
        )._id
      );
  openingSupplierCache.set(key, id);
  return id;
};

const resolveSupplierByPhone = (
  byDigits: Map<string, string>,
  cache: Map<string, string>,
  phone: string
): { id: string | null; error?: string } => {
  const digits = phoneDigits(phone);
  const key = digits || phone.toLowerCase();
  const cached = cache.get(key);
  if (cached) return { id: cached };
  const id = digits ? byDigits.get(digits) : undefined;
  if (!id) {
    return {
      id: null,
      error: `Supplier phone "${phone}" was not found. Create the supplier first.`,
    };
  }
  cache.set(key, id);
  return { id };
};

const getStatus = async (
  user: RequestUser,
  query: { adminId?: string; merchantId?: string }
): Promise<{ errorCode: string; result: OpeningStockStatus | null }> => {
  const scope = await resolveImportScope(user, query);
  if (!scope) {
    return { errorCode: "tenant_required", result: null };
  }
  const account = await getTenantAccount(scope);
  if (!account) {
    return { errorCode: "not_found", result: null };
  }
  return {
    errorCode: "success",
    result: {
      imported: Boolean(account.openingStockImported),
      importedAt: account.openingStockImportedAt || null,
    },
  };
};

/**
 * Opening stock was bought and paid for before the books started, so it is
 * not owed to anyone. Receiving the import invoice posts Dr Inventory /
 * Cr Accounts Payable; this moves that credit to opening equity (3000
 * Retained Earnings, the same offset the setup opening balances use) and
 * marks the invoice settled — otherwise every imported item showed up as a
 * supplier payable, on top of any supplier opening balance.
 */
const settleOpeningInvoice = async (invoiceId: string, scope: TenantScope, actor: string, date: string): Promise<void> => {
  const invoice = await PurchaseInvoiceModel.findById(invoiceId);
  const total = Math.round((invoice?.total || 0) * 100) / 100;
  if (!invoice || !(total > 0)) return;
  const retained = await ChartOfAccountModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, code: "3000" }).lean();
  if (!retained) throw new Error("Chart of Accounts is missing code 3000 (Retained Earnings) for this tenant.");
  const accountsPayable = await ensureAccountsPayable(scope, actor);
  await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: new Date(date),
    memo: `Opening stock ${invoice.invoiceNumber || ""} — opening balance, not payable`,
    lines: [
      { accountId: String(accountsPayable._id), debit: total, credit: 0 },
      { accountId: String(retained._id), debit: 0, credit: total },
    ],
  });
  invoice.paymentHistory = [
    ...(invoice.paymentHistory || []),
    { date: new Date(date), amount: total, method: "Opening balance", reference: "Opening stock — no payment due" },
  ];
  invoice.paymentStatus = "Cleared";
  await invoice.save();
};

const importRows = async (
  user: RequestUser,
  body: { rows?: OpeningStockRowInput[]; date?: string; adminId?: string; merchantId?: string },
  actor: string
): Promise<{
  errorCode: string;
  result: { imported: boolean; importedAt: Date | null; invoiceCount: number; rowCount: number } | null;
  errors: OpeningStockRowError[];
}> => {
  const empty = { imported: false, importedAt: null, invoiceCount: 0, rowCount: 0 };
  const scope = await resolveImportScope(user, body);
  if (!scope) {
    return { errorCode: "tenant_required", result: null, errors: [] };
  }

  const account = await getTenantAccount(scope);
  if (!account) {
    return { errorCode: "not_found", result: null, errors: [] };
  }
  if (account.openingStockImported) {
    return { errorCode: "already_imported", result: null, errors: [] };
  }

  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) {
    return { errorCode: "invalid", result: empty, errors: [{ row: 0, message: "No rows to import." }] };
  }

  const { normalized, errors } = normalizeRows(rows);
  if (errors.length) {
    return { errorCode: "invalid", result: empty, errors };
  }

  const warehouses = await WarehouseModel.find(tenantQuery(scope)).select("_id code").lean();
  const warehouseByCode = new Map(warehouses.map((w) => [String(w.code || "").toLowerCase(), String(w._id)]));

  const skuList = [...new Set(normalized.map((r) => r.sku))];
  const variants = await VariantModel.find({
    ...tenantQuery(scope),
    $or: skuList.map((s) => ({ sku: nameEquals(s) })),
  })
    .select("_id sku unit productId variantName")
    .lean();
  const variantBySku = new Map(
    variants.map((v) => [String(v.sku || "").toLowerCase(), v])
  );

  const productIds = [...new Set(variants.map((v) => String(v.productId)).filter(Boolean))];
  const products = await ProductModel.find({
    _id: { $in: productIds },
    ...tenantQuery(scope),
  })
    .select("_id productType productName")
    .lean();
  const productById = new Map(products.map((p) => [String(p._id), p]));

  const lookupErrors: OpeningStockRowError[] = [];
  for (const row of normalized) {
    if (!warehouseByCode.has(row.warehouseCode.toLowerCase())) {
      lookupErrors.push({
        row: row.excelRow,
        message: `Warehouse code "${row.warehouseCode}" was not found. Create the warehouse first.`,
      });
    }
    if (!variantBySku.has(row.sku.toLowerCase())) {
      lookupErrors.push({
        row: row.excelRow,
        message: `SKU "${row.sku}" was not found. Create the product/variant first.`,
      });
    }
  }

  const suppliers = await SupplierModel.find(tenantQuery(scope)).select("_id phone").lean();
  const supplierByDigits = new Map<string, string>();
  for (const s of suppliers) {
    const digits = phoneDigits(String(s.phone || ""));
    if (digits && !supplierByDigits.has(digits)) {
      supplierByDigits.set(digits, String(s._id));
    }
  }
  for (const row of normalized) {
    // No phone = goods already owned at go-live, booked to the "Opening Stock" supplier.
    if (!row.supplierPhone) continue;
    const digits = phoneDigits(row.supplierPhone);
    if (!digits || !supplierByDigits.has(digits)) {
      lookupErrors.push({
        row: row.excelRow,
        message: `Supplier phone "${row.supplierPhone}" was not found. Create the supplier first.`,
      });
    }
  }

  if (lookupErrors.length) {
    return { errorCode: "invalid", result: empty, errors: lookupErrors };
  }

  const invoiceDate = body.date && /^\d{4}-\d{2}-\d{2}/.test(body.date)
    ? body.date.slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const currency = account.currency || "SAR";

  const supplierCache = new Map<string, string>();

  type PreparedLine = NormalizedRow & {
    warehouseId: string;
    supplierId: string;
    variantId: string;
    unit: string;
    productType: ProductTypeValue;
    productName: string;
  };
  const prepared: PreparedLine[] = [];

  for (const row of normalized) {
    const variant = variantBySku.get(row.sku.toLowerCase())!;
    const product = productById.get(String(variant.productId));
    if (!product) {
      return {
        errorCode: "invalid",
        result: empty,
        errors: [{ row: row.excelRow, message: `SKU "${row.sku}" has no linked product.` }],
      };
    }
    const supplier = row.supplierPhone
      ? resolveSupplierByPhone(supplierByDigits, supplierCache, row.supplierPhone)
      : { id: await getOpeningStockSupplier(scope, actor), error: undefined };
    if (!supplier.id) {
      return {
        errorCode: "invalid",
        result: empty,
        errors: [{ row: row.excelRow, message: supplier.error || "Supplier not found." }],
      };
    }
    const productLabel = String(product.productName || "").trim();
    const variantLabel = String(variant.variantName || "").trim();
    const skuLabel = String(variant.sku || row.sku).trim();
    const productName = [productLabel, variantLabel].filter(Boolean).join(" · ")
      + (skuLabel ? ` (${skuLabel})` : "");
    prepared.push({
      ...row,
      warehouseId: warehouseByCode.get(row.warehouseCode.toLowerCase()) as string,
      supplierId: supplier.id,
      variantId: String(variant._id),
      unit: String(variant.unit || "pcs"),
      productType: (product.productType as ProductTypeValue) || "Finished Product",
      productName: productName || skuLabel || row.sku,
    });
  }

  // After an unlock the import can run again (e.g. for a new warehouse), but
  // an item already brought in as opening stock in a warehouse must not be
  // imported there twice — that doubled its stock and value.
  const earlier = await PurchaseInvoiceModel.find({
    ...tenantQuery(scope),
    $or: [{ isOpeningStock: true }, { notes: OPENING_NOTES }],
  })
    .select("warehouseId products.variantId")
    .lean();
  const alreadyImported = new Set<string>();
  for (const inv of earlier) {
    for (const p of inv.products || []) alreadyImported.add(`${String(inv.warehouseId)}|${String(p.variantId)}`);
  }
  const repeated = prepared.filter((l) => alreadyImported.has(`${l.warehouseId}|${l.variantId}`));
  if (repeated.length) {
    return {
      errorCode: "invalid",
      result: empty,
      errors: repeated.map((l) => ({
        row: l.excelRow,
        message: `SKU "${l.sku}" already has opening stock in warehouse "${l.warehouseCode}". Remove this row.`,
      })),
    };
  }

  const groups = new Map<string, PreparedLine[]>();
  for (const line of prepared) {
    const key = `${line.supplierId}|${line.warehouseId}|${line.productType}`;
    const list = groups.get(key) || [];
    list.push(line);
    groups.set(key, list);
  }

  const filter = tenantQuery(scope);
  let invoiceCount = 0;
  for (const [, lines] of groups) {
    const first = lines[0];
    const created = await purchaseInvoiceService.create(
      {
        supplierId: first.supplierId,
        date: invoiceDate,
        warehouseId: first.warehouseId,
        // Receiver is a person field — opening stock has no receiver; mark via notes.
        receiverName: undefined,
        productType: toInvoiceProductType(first.productType),
        products: lines.map((line) => ({
          variantId: line.variantId,
          productName: line.productName,
          qty: line.qty,
          price: line.unitCost,
          unit: line.unit,
          expiryDate: line.expiryDate,
        })),
        taxPercent: 0,
        taxRecoverable: false,
        notes: OPENING_NOTES,
        currency,
        status: "Draft",
      },
      scope,
      actor
    );
    const invoiceId = created.result?.id;
    if (!invoiceId) {
      return {
        errorCode: "failed",
        result: null,
        errors: [{ row: first.excelRow, message: "Could not create the opening purchase invoice." }],
      };
    }
    const received = await purchaseInvoiceService.updateStatus(invoiceId, "Received", filter, actor);
    if (received.errorCode !== "success") {
      return {
        errorCode: "failed",
        result: null,
        errors: [{ row: first.excelRow, message: "Could not receive the opening purchase invoice." }],
      };
    }
    await PurchaseInvoiceModel.updateOne({ _id: invoiceId }, { $set: { isOpeningStock: true } });
    await settleOpeningInvoice(invoiceId, scope, actor, invoiceDate);
    invoiceCount += 1;
  }

  const importedAt = new Date();
  account.openingStockImported = true;
  account.openingStockImportedAt = importedAt;
  await account.save();
  await logAccountEvent(account._id, "stock_imported", { at: importedAt });

  return {
    errorCode: "success",
    result: {
      imported: true,
      importedAt,
      invoiceCount,
      rowCount: prepared.length,
    },
    errors: [],
  };
};

// Every write path is one all-or-nothing transaction (document + stock +
// batches + journal commit together or not at all); a non-"success" result rolls back.
const importRowsTx = transactional(importRows);

export {
  getStatus,
  importRowsTx as importRows,
  resolveImportScope,
};
