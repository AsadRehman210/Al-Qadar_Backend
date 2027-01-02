import { transactional, runInTransaction } from "../../utility/helper/transaction";
import { assertUniqueName } from "../../utility/helper/unique-name";
import { assertInTenant, invalid, checkLengths } from "../../utility/helper/input-guard";
import { CategoryModel } from "../../model/inventory/category-model";
import { ProductModel, ProductType } from "../../model/inventory/product-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { productDto } from "../../utility/dtos/inventory/product-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/inventory/product-mapper";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { getStockTotalsByVariantIds } from "../warehouse/stock-level-service";

const PRODUCT_TEXT: Record<string, [string, number]> = { productName: ["Product name", 100] };

const POPULATE_FIELD = "categoryId";
const POPULATE_SELECT = "name";

export interface ProductListOptions {
  search?: string;
  categoryId?: string;
  productType?: string;
  status?: string;
}

interface CreateProductInput {
  productName: string;
  categoryId: string;
  productType?: ProductType;
  status?: string;
}

interface ProductResult {
  errorCode: "success" | "not_found" | "has_variants" | "has_stock_history";
  result: productDto | null;
}

const create = async (
  data: CreateProductInput,
  scope: TenantScope,
  createdBy: string
): Promise<ProductResult> => {
  checkLengths(data, PRODUCT_TEXT);
  await assertInTenant(CategoryModel, data.categoryId, scope, "Category");
  await assertUniqueName(ProductModel, "productName", data.productName, scope, "product");
  const product = await ProductModel.create({
    productName: data.productName,
    categoryId: data.categoryId,
    productType: data.productType || "Finished Product",
    status: data.status || "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  await product.populate(POPULATE_FIELD, POPULATE_SELECT);
  return { errorCode: "success", result: mapDbToDto(product) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: ProductListOptions = {}
): Promise<{ totalCount: number; result: productDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["productName"]),
    ...buildExactFilters(options as Record<string, unknown>, {
      categoryId: "categoryId",
      productType: "productType",
      status: "status",
    }),
  };

  const data = await ProductModel.find(query)
    .populate(POPULATE_FIELD, POPULATE_SELECT)
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await ProductModel.countDocuments(query);

  // Roll up "total stock across all this product's variants" server-side —
  // one bulk query for this page instead of the frontend cross-joining a
  // separate unpaginated Stock fetch per product.
  const productIds = data.map((p) => String(p._id));
  const variants = await VariantModel.find({ productId: { $in: productIds } }).select("_id productId").lean();
  const stockByVariantId = await getStockTotalsByVariantIds(
    filter,
    variants.map((v) => String(v._id))
  );
  const stockByProductId = new Map<string, { totalStock: number; variantCount: number; canDelete: boolean }>();
  for (const id of productIds) {
    stockByProductId.set(id, { totalStock: 0, variantCount: 0, canDelete: true });
  }
  for (const v of variants) {
    const key = String(v.productId);
    const entry = stockByProductId.get(key) || { totalStock: 0, variantCount: 0, canDelete: true };
    entry.totalStock += stockByVariantId.get(String(v._id)) || 0;
    entry.variantCount += 1;
    entry.canDelete = false;
    stockByProductId.set(key, entry);
  }

  return { totalCount: count, result: mapDbListToDtoList(data, stockByProductId) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<productDto | null> => {
  const data = await ProductModel.findOne({ _id: id, ...filter }).populate(POPULATE_FIELD, POPULATE_SELECT).lean();
  if (!data) return null;
  const variants = await VariantModel.find({ productId: id, ...filter }).select("_id").lean();
  const stockByVariantId = await getStockTotalsByVariantIds(
    filter,
    variants.map((v) => String(v._id))
  );
  let totalStock = 0;
  for (const v of variants) totalStock += stockByVariantId.get(String(v._id)) || 0;
  return mapDbToDto(data, {
    totalStock,
    variantCount: variants.length,
    canDelete: variants.length === 0,
  });
};

const update = async (
  id: string,
  data: Partial<CreateProductInput>,
  filter: Record<string, unknown>
): Promise<ProductResult> => {
  checkLengths(data, PRODUCT_TEXT);
  if (data.categoryId !== undefined) {
    const owner = await ProductModel.findOne({ _id: id, ...filter }).select("adminId merchantId").lean();
    if (owner) await assertInTenant(CategoryModel, data.categoryId, owner, "Category");
  }
  if (data.productName !== undefined) {
    const owner = await ProductModel.findOne({ _id: id, ...filter }).select("adminId merchantId").lean();
    if (owner) await assertUniqueName(ProductModel, "productName", data.productName, owner, "product", id);
  }
  const updatePayload: Record<string, unknown> = {};
  if (data.productName !== undefined) updatePayload.productName = data.productName;
  if (data.categoryId !== undefined) updatePayload.categoryId = data.categoryId;
  if (data.productType !== undefined) updatePayload.productType = data.productType;
  if (data.status !== undefined) updatePayload.status = data.status;

  const updated = await ProductModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).populate(POPULATE_FIELD, POPULATE_SELECT).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<ProductResult> => {
  const deleted = await ProductModel.findOne({ _id: id, ...filter }).lean();
  if (!deleted) {
    return { errorCode: "not_found", result: null };
  }

  const variants = await VariantModel.find({ productId: id, ...filter }).select("_id").lean();
  if (variants.length) {
    return { errorCode: "has_variants", result: null };
  }

  await ProductModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(deleted) };
};

// Bulk import — mirrors the frontend's createProductsBulk.
const createBulk = async (
  rows: CreateProductInput[],
  scope: TenantScope,
  createdBy: string
): Promise<productDto[]> => {
  for (const row of rows) checkLengths(row, PRODUCT_TEXT);
  // Every category in the file must belong to this company — the single
  // create path checks it, the bulk one did not.
  for (const categoryId of new Set(rows.map((r) => String(r.categoryId)))) {
    await assertInTenant(CategoryModel, categoryId, scope, "Category");
  }
  // Neither against what is already there, nor twice inside the file itself.
  const inFile = new Set<string>();
  for (const row of rows) {
    const key = String(row.productName ?? "").trim().toLowerCase();
    if (key && inFile.has(key)) invalid(`"${String(row.productName).trim()}" appears more than once in the file.`);
    inFile.add(key);
    await assertUniqueName(ProductModel, "productName", row.productName, scope, "product");
  }
  const docs = await ProductModel.insertMany(
    rows.map((row) => ({
      productName: row.productName,
      categoryId: row.categoryId,
      productType: row.productType || "Finished Product",
      status: row.status || "Active",
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      createdBy,
    }))
  );
  return mapDbListToDtoList(docs as any);
};

// Every write path is one all-or-nothing transaction (document + stock +
// batches + journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const deleteByIDTx = transactional(deleteByID);
const createBulkTx = (...args: Parameters<typeof createBulk>) => runInTransaction(() => createBulk(...args));

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  deleteByIDTx as deleteByID,
  createBulkTx as createBulk,
};
