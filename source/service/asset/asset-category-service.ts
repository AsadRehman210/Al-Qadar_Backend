import { AssetCategoryModel } from "../../model/asset/asset-category-model";
import { AssetModel } from "../../model/asset/asset-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { assetCategoryDto } from "../../utility/dtos/asset/asset-category-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/asset/asset-category-mapper";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { invalid, checkLengths } from "../../utility/helper/input-guard";
import { assertUniqueName } from "../../utility/helper/unique-name";

const ASSET_CATEGORY_TEXT: Record<string, [string, number]> = { code: ["Code", 20], name: ["Name", 100], description: ["Description", 500] };

const checkInputs = (data: Partial<CreateAssetCategoryInput>): void => {
  if (data.code !== undefined && !String(data.code).trim()) invalid("Code is required.");
  if (data.name !== undefined && !String(data.name).trim()) invalid("Name is required.");
  const life = data.defaultUsefulLifeYears;
  if (life !== undefined && life !== null && !(Number(life) > 0)) invalid("Useful life must be greater than zero.");
};

export interface AssetCategoryListOptions {
  search?: string;
  status?: string;
}

interface CreateAssetCategoryInput {
  code: string;
  name: string;
  description?: string;
  status?: string;
  defaultDepreciationMethod?: string;
  defaultUsefulLifeYears?: number;
}

interface AssetCategoryResult {
  errorCode: "success" | "not_found" | "code_exists" | "in_use";
  result: assetCategoryDto | null;
}

const create = async (
  data: CreateAssetCategoryInput,
  scope: TenantScope,
  createdBy: string
): Promise<AssetCategoryResult> => {
  checkLengths(data, ASSET_CATEGORY_TEXT);
  checkInputs(data);
  data.code = String(data.code).trim();
  data.name = String(data.name).trim();
  await assertUniqueName(AssetCategoryModel, "code", data.code, scope, "category code");
  await assertUniqueName(AssetCategoryModel, "name", data.name, scope, "category");

  const usefulLife = Number(data.defaultUsefulLifeYears);
  const category = await AssetCategoryModel.create({
    code: data.code,
    name: data.name,
    description: data.description || null,
    status: data.status || "Active",
    defaultDepreciationMethod:
      data.defaultDepreciationMethod === "declining" ? "declining" : "straight_line",
    defaultUsefulLifeYears: usefulLife > 0 ? usefulLife : 5,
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
  options: AssetCategoryListOptions = {}
): Promise<{ totalCount: number; result: assetCategoryDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["name", "code"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status" }),
  };

  const data = await AssetCategoryModel.find(query).skip(startIndex).limit(limit).sort({ name: 1 }).lean();
  const count = await AssetCategoryModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<assetCategoryDto | null> => {
  const data = await AssetCategoryModel.findOne({ _id: id, ...filter }).lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateAssetCategoryInput>,
  filter: Record<string, unknown>
): Promise<AssetCategoryResult> => {
  checkLengths(data, ASSET_CATEGORY_TEXT);
  const existing = await AssetCategoryModel.findOne({ _id: id, ...filter }).select("code adminId merchantId").lean();
  if (!existing) {
    return { errorCode: "not_found", result: null };
  }
  checkInputs(data);
  if (data.code !== undefined) {
    data.code = String(data.code).trim();
    await assertUniqueName(AssetCategoryModel, "code", data.code, existing, "category code", id);
  }
  if (data.name !== undefined) {
    data.name = String(data.name).trim();
    await assertUniqueName(AssetCategoryModel, "name", data.name, existing, "category", id);
  }

  const updatePayload: Record<string, unknown> = {};
  if (data.code !== undefined) updatePayload.code = data.code;
  if (data.name !== undefined) updatePayload.name = data.name;
  if (data.description !== undefined) updatePayload.description = data.description;
  if (data.status !== undefined) updatePayload.status = data.status;
  if (data.defaultDepreciationMethod !== undefined) {
    updatePayload.defaultDepreciationMethod =
      data.defaultDepreciationMethod === "declining" ? "declining" : "straight_line";
  }
  if (data.defaultUsefulLifeYears !== undefined) {
    const usefulLife = Number(data.defaultUsefulLifeYears);
    updatePayload.defaultUsefulLifeYears = usefulLife > 0 ? usefulLife : 5;
  }

  const updated = await AssetCategoryModel.findOneAndUpdate({ _id: id, ...filter }, { $set: updatePayload }, { returnDocument: "after" }).lean();
  return { errorCode: "success", result: updated ? mapDbToDto(updated) : null };
};

// A category still referenced by any asset is blocked from deletion — the
// exact in-use guard this codebase already applies to Warehouse
// (MSG_WAREHOUSE_HAS_STOCK) but was missing on Department/Designation
// (flagged in this session's HR audit); adding it here from the start.
const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<AssetCategoryResult> => {
  const category = await AssetCategoryModel.findOne({ _id: id, ...filter }).lean();
  if (!category) {
    return { errorCode: "not_found", result: null };
  }
  const inUse = await AssetModel.countDocuments({ categoryId: id, adminId: category.adminId, merchantId: category.merchantId });
  if (inUse > 0) {
    return { errorCode: "in_use", result: null };
  }
  await AssetCategoryModel.deleteOne({ _id: id });
  return { errorCode: "success", result: mapDbToDto(category) };
};

export { create, getAll, get, update, deleteByID };
