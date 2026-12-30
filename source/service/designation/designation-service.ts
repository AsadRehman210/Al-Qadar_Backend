import { invalid, cleanText, nonNegative } from "../../utility/helper/input-guard";
import { DesignationModel } from "../../model/designation/designation-model";
import { DepartmentModel } from "../../model/department/department-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { designationDto } from "../../utility/dtos/designation/designation-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/designation/designation-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { stripProtected } from "../../utility/helper/pick";
import { buildSearchCondition, buildExactFilters, withEmployeeCounts } from "../../utility/helper/list-query";
import { getTenantCurrency } from "../account/account-service";

export interface DesignationListOptions {
  search?: string;
  status?: string;
  level?: string;
  departmentId?: string;
}

interface CreateDesignationInput {
  title: string;
  code?: string;
  shortName?: string;
  departmentId: string;
  level?: string;
  grade?: string;
  minSalary?: number;
  maxSalary?: number;
  overtimeRate?: number;
  status?: string;
}

interface DesignationResult {
  errorCode: "success" | "duplicate_entry" | "not_found" | "invalid_department" | "inactive_department" | "invalid_salary_range";
  result: designationDto | null;
}

const departmentExists = async (departmentId: string, scope: TenantScope): Promise<boolean> => {
  const department = await DepartmentModel.findOne({
    _id: departmentId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
  }).select("_id").lean();
  return Boolean(department);
};

const departmentIsInactive = async (departmentId: string, scope: TenantScope): Promise<boolean> => {
  const department = await DepartmentModel.findOne({
    _id: departmentId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
  }).select("status").lean();
  return department?.status === "Inactive";
};

/** min/max are optional, but when both are given min may not exceed max, and neither may be negative. */
const salaryRangeInvalid = (min: unknown, max: unknown): boolean => {
  const has = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (has(min) && (isNaN(Number(min)) || Number(min) < 0)) return true;
  if (has(max) && (isNaN(Number(max)) || Number(max) < 0)) return true;
  return has(min) && has(max) && Number(min) > Number(max);
};

/** findOneAndUpdate skips the schema, so create and update are both checked here. */
const validateInput = (data: Partial<CreateDesignationInput>, partial: boolean): void => {
  if (!partial || data.title !== undefined) data.title = cleanText(data.title, "Title", { max: 100, required: true });
  // The same two the form insists on. On update only what is sent is checked.
  if ((!partial || data.level !== undefined) && !String(data.level ?? "").trim()) invalid("Please select a level.");
  if ((!partial || data.grade !== undefined) && !String(data.grade ?? "").trim()) invalid("Please select a grade.");
  const input = data as Record<string, unknown>;
  nonNegative(input.minSalary, "Minimum salary");
  nonNegative(input.maxSalary, "Maximum salary");
  if (input.status && !["Active", "Inactive"].includes(String(input.status))) invalid('Status must be "Active" or "Inactive".');
};

/** One title per department: two "Cashier" rows cannot be told apart in a dropdown. */
const assertUniqueTitle = async (title: string, departmentId: any, owner: Record<string, unknown>, excludeId?: string): Promise<void> => {
  const clash = await DesignationModel.exists({
    ...owner,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    departmentId,
    isDeleted: { $ne: true },
    title: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
  });
  if (clash) invalid("A designation with this title already exists in this department.");
};

const create = async (
  data: CreateDesignationInput,
  scope: TenantScope,
  createdBy: string
): Promise<DesignationResult> => {
  validateInput(data, false);
  if (!(await departmentExists(data.departmentId, scope))) {
    return { errorCode: "invalid_department", result: null };
  }
  if (await departmentIsInactive(data.departmentId, scope)) {
    return { errorCode: "inactive_department", result: null };
  }
  if (salaryRangeInvalid(data.minSalary, data.maxSalary)) {
    return { errorCode: "invalid_salary_range", result: null };
  }
  if (typeof data.code === "string" && !data.code.trim()) delete (data as { code?: string }).code;
  await assertUniqueTitle(data.title, data.departmentId, { adminId: scope.adminId, merchantId: scope.merchantId });

  if (data.code) {
    const existing = await DesignationModel.findOne({
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      code: data.code,
      isDeleted: { $ne: true },
    }).select("_id").lean();
    if (existing) {
      return { errorCode: "duplicate_entry", result: null };
    }
  }

  const currency = await getTenantCurrency(scope);
  const designation = await DesignationModel.create({
    title: data.title,
    code: data.code || null,
    shortName: data.shortName || null,
    departmentId: data.departmentId,
    level: data.level || null,
    grade: data.grade || null,
    minSalary: data.minSalary ?? null,
    maxSalary: data.maxSalary ?? null,
    overtimeRate: data.overtimeRate ?? null,
    currency,
    status: data.status || "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return { errorCode: "success", result: mapDbToDto(designation) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: DesignationListOptions = {}
): Promise<{ totalCount: number; result: designationDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["title", "code", "shortName"]),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      level: "level",
      departmentId: "departmentId",
    }),
  };

  const data = await DesignationModel.find(query)
    .populate("departmentId", "name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await DesignationModel.countDocuments(query);

  return { totalCount: count, result: await withEmployeeCounts(mapDbListToDtoList(data), "designationId") };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<designationDto | null> => {
  const data = await DesignationModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  return data ? (await withEmployeeCounts([mapDbToDto(data)], "designationId"))[0] : null;
};

const update = async (
  id: string,
  data: Partial<CreateDesignationInput>,
  filter: Record<string, unknown>,
  scope: TenantScope
): Promise<DesignationResult> => {
  validateInput(data, true);
  if (data.departmentId && !(await departmentExists(data.departmentId, scope))) {
    return { errorCode: "invalid_department", result: null };
  }
  const current = await DesignationModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .select("title departmentId minSalary maxSalary adminId merchantId")
    .lean();
  if (!current) return { errorCode: "not_found", result: null };
  if (data.departmentId && String(data.departmentId) !== String(current.departmentId) && (await departmentIsInactive(data.departmentId, scope))) {
    return { errorCode: "inactive_department", result: null };
  }
  if (
    salaryRangeInvalid(
      data.minSalary !== undefined ? data.minSalary : current.minSalary,
      data.maxSalary !== undefined ? data.maxSalary : current.maxSalary
    )
  ) {
    return { errorCode: "invalid_salary_range", result: null };
  }
  // Only a rename or a move is checked, so older doubles can still be edited.
  const nextTitle = String(data.title ?? current.title);
  const nextDepartment = data.departmentId ?? current.departmentId;
  if (nextTitle.toLowerCase() !== String(current.title).toLowerCase() || String(nextDepartment) !== String(current.departmentId)) {
    await assertUniqueTitle(nextTitle, nextDepartment, { adminId: current.adminId, merchantId: current.merchantId }, id);
  }
  if (data.code !== undefined) {
    const code = typeof data.code === "string" ? data.code.trim() : data.code;
    if (code) {
      const clash = await DesignationModel.findOne({
        _id: { $ne: id },
        adminId: scope.adminId,
        merchantId: scope.merchantId,
        code,
        isDeleted: { $ne: true },
      }).select("_id").lean();
      if (clash) return { errorCode: "duplicate_entry", result: null };
    }
  }

  // Currency is locked to the tenant's own account currency — never
  // updatable via this endpoint no matter what the client sends.
  const updatePayload: Record<string, unknown> = stripProtected(data);
  delete updatePayload.currency;

  const updated = await DesignationModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

export interface DeleteDesignationResult {
  errorCode: "success" | "not_found" | "in_use";
}

// Same in-use guard added to Department's delete in this pass — a
// designation still held by an active employee is blocked from deletion
// rather than silently orphaning that employee's reference.
const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<DeleteDesignationResult> => {
  const designation = await DesignationModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  if (!designation) {
    return { errorCode: "not_found" };
  }
  const inUse = await EmployeeModel.countDocuments({
    designationId: id,
    adminId: designation.adminId,
    merchantId: designation.merchantId,
    isDeleted: { $ne: true },
  });
  if (inUse > 0) {
    return { errorCode: "in_use" };
  }
  await DesignationModel.findOneAndUpdate({ _id: id, ...filter }, { $set: { isDeleted: true } });
  return { errorCode: "success" };
};

export { create, getAll, get, update, deleteByID };
