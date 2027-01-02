import { checkLengths } from "../../utility/helper/input-guard";
import { CategoryModel } from "../../model/inventory/category-model";
import { ProductModel } from "../../model/inventory/product-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { categoryDto } from "../../utility/dtos/inventory/category-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/inventory/category-mapper";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";

const CATEGORY_TEXT: Record<string, [string, number]> = { name: ["Name", 100], description: ["Description", 500] };

export interface CategoryListOptions {
  search?: string;
  status?: string;
}

interface CreateCategoryInput {
  name: string;
  description?: string;
  status?: string;
}

interface CategoryResult {
  errorCode: "success" | "not_found" | "duplicate_name" | "has_products" | "has_stock_history";
  result: categoryDto | null;
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const nameEquals = (name: string) => ({
  $regex: new RegExp(`^${escapeRegex(name.trim())}$`, "i"),
});

const findDuplicateName = async (
  name: string,
  tenant: { adminId?: unknown; merchantId?: unknown },
  excludeId?: string
) => {
  const trimmed = (name || "").trim();
  if (!trimmed) return null;
  const query: Record<string, unknown> = {
    adminId: tenant.adminId ?? null,
    merchantId: tenant.merchantId ?? null,
    name: nameEquals(trimmed),
  };
  if (excludeId) {
    query._id = { $ne: excludeId };
  }
  return CategoryModel.findOne(query).select("_id").lean();
};

const create = async (
  data: CreateCategoryInput,
  scope: TenantScope,
  createdBy: string
): Promise<CategoryResult> => {
  checkLengths(data, CATEGORY_TEXT);
  const name = (data.name || "").trim();
  const existing = await findDuplicateName(name, scope);
  if (existing) {
    return { errorCode: "duplicate_name", result: null };
  }

  const category = await CategoryModel.create({
    name,
    description: data.description || null,
    status: data.status || "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  return { errorCode: "success", result: mapDbToDto(category) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: CategoryListOptions = {}
): Promise<{ totalCount: number; result: categoryDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["name"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status" }),
  };

  const data = await CategoryModel.find(query).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await CategoryModel.countDocuments(query);

  const categoryIds = data.map((c) => c._id);
  const extrasById = new Map<string, { productCount: number; canDelete: boolean }>();
  for (const c of data) {
    extrasById.set(String(c._id), { productCount: 0, canDelete: true });
  }
  if (categoryIds.length) {
    const products = await ProductModel.find({ categoryId: { $in: categoryIds }, ...filter })
      .select("categoryId")
      .lean();
    for (const p of products) {
      const key = String(p.categoryId);
      const entry = extrasById.get(key) || { productCount: 0, canDelete: true };
      entry.productCount += 1;
      entry.canDelete = false;
      extrasById.set(key, entry);
    }
  }

  return { totalCount: count, result: mapDbListToDtoList(data, extrasById) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<categoryDto | null> => {
  const data = await CategoryModel.findOne({ _id: id, ...filter }).lean();
  if (!data) return null;
  const productCount = await ProductModel.countDocuments({ categoryId: id, ...filter });
  return mapDbToDto(data, { productCount, canDelete: productCount === 0 });
};

const update = async (
  id: string,
  data: Partial<CreateCategoryInput>,
  filter: Record<string, unknown>
): Promise<CategoryResult> => {
  checkLengths(data, CATEGORY_TEXT);
  const updatePayload: Record<string, unknown> = {};
  if (data.name !== undefined) {
    const name = (data.name || "").trim();
    const existing = await findDuplicateName(
      name,
      { adminId: filter.adminId, merchantId: filter.merchantId },
      id
    );
    if (existing) {
      return { errorCode: "duplicate_name", result: null };
    }
    updatePayload.name = name;
  }
  if (data.description !== undefined) updatePayload.description = data.description;
  if (data.status !== undefined) updatePayload.status = data.status;

  const updated = await CategoryModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<CategoryResult> => {
  const deleted = await CategoryModel.findOne({ _id: id, ...filter }).lean();
  if (!deleted) {
    return { errorCode: "not_found", result: null };
  }

  const products = await ProductModel.find({ categoryId: id, ...filter }).select("_id").lean();
  if (products.length) {
    return { errorCode: "has_products", result: null };
  }

  await CategoryModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(deleted) };
};

export { create, getAll, get, update, deleteByID };
