import { invalid, cleanText, positiveMoney, positiveQty, percent } from "../../utility/helper/input-guard";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { SpecialPaymentTypeModel } from "../../model/payroll/special-payment-type-model";
import { specialPaymentTypeDto } from "../../utility/dtos/payroll/special-payment-type-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/payroll/special-payment-type-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { pickAllowed } from "../../utility/helper/pick";

interface CreateTypeInput {
  name: string;
  description?: string;
  icon?: string;
  amountMode?: string;
  amountValue: number;
  taxMode?: string;
  taxPercent?: number;
}

interface TypeResult {
  errorCode: "success" | "not_found";
  result: specialPaymentTypeDto | null;
}

/** The icon is a single emoji/symbol — letters, digits or long text are dropped. */
const cleanIcon = (icon: unknown): string | null =>
  typeof icon === "string" && /^[^\p{L}\p{N}\s]{1,8}$/u.test(icon.trim()) ? icon.trim() : null;

/** findOneAndUpdate skips the schema, so create and update are both checked here. */
const validateType = (data: Partial<CreateTypeInput>, partial: boolean): void => {
  if (!partial || data.name !== undefined) data.name = cleanText(data.name, "Name", { max: 100, required: true });
  cleanText(data.description, "Description", { max: 500 });
  if (data.amountMode && !["fixed", "pct_basic", "pct_gross"].includes(String(data.amountMode))) invalid("Amount type is not valid.");
  if (data.taxMode && !["none", "fixed_pct", "salary_pct"].includes(String(data.taxMode))) invalid("Tax type is not valid.");
  // A money amount has 2 decimals; a percentage of salary may have 3 (8.333%).
  if (!partial || data.amountValue !== undefined) (!data.amountMode || data.amountMode === "fixed" ? positiveMoney : positiveQty)(data.amountValue, "Amount");
  percent(data.taxPercent, "Tax %");
};

const assertUniqueName = async (name: string, owner: Record<string, unknown>, excludeId?: string): Promise<void> => {
  const clash = await SpecialPaymentTypeModel.exists({
    ...owner,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    isDeleted: { $ne: true },
    name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
  });
  if (clash) invalid("A special payment type with this name already exists.");
};

const create = async (data: CreateTypeInput, scope: TenantScope, createdBy: string): Promise<TypeResult> => {
  validateType(data, false);
  await assertUniqueName(data.name, { adminId: scope.adminId, merchantId: scope.merchantId });
  const type = await SpecialPaymentTypeModel.create({
    name: data.name,
    description: data.description || null,
    icon: cleanIcon(data.icon),
    amountMode: data.amountMode || "fixed",
    amountValue: data.amountValue,
    taxMode: data.taxMode || "none",
    taxPercent: data.taxMode === "fixed_pct" ? Number(data.taxPercent) || 0 : 0,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);
  return { errorCode: "success", result: mapDbToDto(type) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string } = {}
): Promise<{ totalCount: number; result: specialPaymentTypeDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = { ...filter, isDeleted: { $ne: true }, ...buildSearchCondition(options.search, ["name"]) };
  const data = await SpecialPaymentTypeModel.find(query).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await SpecialPaymentTypeModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<specialPaymentTypeDto | null> => {
  const data = await SpecialPaymentTypeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateTypeInput>,
  filter: Record<string, unknown>
): Promise<TypeResult> => {
  validateType(data, true);
  const current = await SpecialPaymentTypeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).select("name adminId merchantId").lean();
  if (!current) return { errorCode: "not_found", result: null };
  if (data.name && data.name.toLowerCase() !== String(current.name).toLowerCase()) {
    await assertUniqueName(data.name, { adminId: current.adminId, merchantId: current.merchantId }, id);
  }
  const updated = await SpecialPaymentTypeModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    {
      $set: pickAllowed(data.icon !== undefined ? { ...data, icon: cleanIcon(data.icon) ?? undefined } : data, [
        "name", "description", "icon", "amountMode", "amountValue", "taxMode", "taxPercent",
      ] as const),
    },
    { returnDocument: "after" }
  ).lean();
  if (!updated) return { errorCode: "not_found", result: null };
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<boolean> => {
  const result = await SpecialPaymentTypeModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: { isDeleted: true } },
    { returnDocument: "after" }
  ).select("_id").lean();
  return Boolean(result);
};

export { create, getAll, get, update, deleteByID };
