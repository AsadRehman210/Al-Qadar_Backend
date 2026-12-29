import mongoose from "mongoose";
import { DepartmentModel } from "../../model/department/department-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { JobModel } from "../../model/recruitment/job-model";
import { invalid } from "../../utility/helper/input-guard";
import { toCalendarDate, todayCalendarDate } from "../../utility/helper/date-only";
import { departmentDto } from "../../utility/dtos/department/department-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/department/department-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { stripProtected } from "../../utility/helper/pick";
import { buildSearchCondition, buildExactFilters, withEmployeeCounts } from "../../utility/helper/list-query";

export interface DepartmentListOptions {
  search?: string;
  status?: string;
}

interface CreateDepartmentInput {
  name: string;
  departmentCode?: string;
  description?: string;
  location?: string;
  hodEmployeeId?: string;
  establishedDate?: string;
  status?: string;
}

interface DepartmentResult {
  errorCode: "success" | "duplicate_entry" | "not_found" | "invalid_hod";
  result: departmentDto | null;
}

// Active or probation employees (same tenant) can be set as HOD —
// resigned/terminated/etc. are blocked here so they can never even be
// assigned in the first place (see employee-service.ts status-change
// side effect for clearing HOD when status leaves this set).
const HOD_ALLOWED_STATUSES = new Set(["active", "probation"]);
const hodEmployeeIsActive = async (
  hodEmployeeId: string,
  tenant: Record<string, unknown>
): Promise<boolean> => {
  const employee = await EmployeeModel.findOne({
    _id: hodEmployeeId,
    ...tenant,
    isDeleted: { $ne: true },
  }).select("status").lean();
  return Boolean(employee) && HOD_ALLOWED_STATUSES.has(String(employee?.status || ""));
};

const STATUSES = ["Active", "Inactive"];
const escapeRegex = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const checkText = (value: unknown, label: string, max: number): void => {
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string") invalid(`${label} must be text.`);
  if (String(value).length > max) invalid(`${label} can be at most ${max} characters.`);
};

// Shape checks shared by create + update (findOneAndUpdate skips the schema's
// enum validator, so everything is checked here). `partial` = update.
const validateInput = (data: Partial<CreateDepartmentInput>, partial: boolean): void => {
  if (!partial || data.name !== undefined) {
    if (data.name !== undefined && typeof data.name !== "string") invalid("Department name must be text.");
    const name = String(data.name ?? "").trim();
    if (name.length < 2 || name.length > 100) invalid("Department name must be 2 to 100 characters.");
    data.name = name;
  }
  if (data.departmentCode !== undefined && data.departmentCode !== null && data.departmentCode !== "") {
    const code = String(data.departmentCode).trim();
    if (code.length > 20 || !/^[A-Za-z0-9_-]+$/.test(code)) {
      invalid("Department code can use letters, numbers, - and _ only (max 20 characters).");
    }
    data.departmentCode = code;
  }
  checkText(data.description, "Description", 1000);
  checkText(data.location, "Location", 200);
  if (data.status !== undefined && data.status !== null && !STATUSES.includes(String(data.status))) {
    invalid('Status must be "Active" or "Inactive".');
  }
  if (data.establishedDate) {
    const d = toCalendarDate(data.establishedDate as string);
    if (Number.isNaN(d.getTime())) invalid("Established date is not a valid date.");
    if (d.getTime() > todayCalendarDate().getTime() + 86400000) invalid("Established date cannot be in the future.");
    if (d.getUTCFullYear() < 1900) invalid("Established date is too far in the past.");
  }
};

const assertUniqueName = async (name: string, tenant: Record<string, unknown>, excludeId?: string): Promise<void> => {
  const clash = await DepartmentModel.exists({
    ...tenant,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    isDeleted: { $ne: true },
    name: { $regex: `^${escapeRegex(name)}$`, $options: "i" },
  });
  if (clash) invalid("A department with this name already exists.");
};

const create = async (
  data: CreateDepartmentInput,
  scope: TenantScope,
  createdBy: string
): Promise<DepartmentResult> => {
  validateInput(data, false);
  await assertUniqueName(data.name, { adminId: scope.adminId, merchantId: scope.merchantId });
  if (data.hodEmployeeId && !mongoose.isValidObjectId(data.hodEmployeeId)) return { errorCode: "invalid_hod", result: null };
  if (data.hodEmployeeId && !(await hodEmployeeIsActive(data.hodEmployeeId, { adminId: scope.adminId, merchantId: scope.merchantId }))) {
    return { errorCode: "invalid_hod", result: null };
  }

  if (data.departmentCode) {
    const existing = await DepartmentModel.findOne({
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      departmentCode: data.departmentCode,
      isDeleted: { $ne: true },
    }).select("_id").lean();
    if (existing) {
      return { errorCode: "duplicate_entry", result: null };
    }
  }

  const department = await DepartmentModel.create({
    name: data.name,
    departmentCode: data.departmentCode || null,
    description: data.description || null,
    location: data.location || null,
    hodEmployeeId: data.hodEmployeeId || null,
    establishedDate: data.establishedDate ? new Date(data.establishedDate) : null,
    status: data.status || "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);
  await department.populate("hodEmployeeId", "first_name last_name email phone status");

  return { errorCode: "success", result: mapDbToDto(department) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: DepartmentListOptions = {}
): Promise<{ totalCount: number; result: departmentDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["name", "departmentCode"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status" }),
  };

  const data = await DepartmentModel.find(query)
    .populate("hodEmployeeId", "first_name last_name email phone status")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await DepartmentModel.countDocuments(query);

  return { totalCount: count, result: await withEmployeeCounts(mapDbListToDtoList(data), "departmentId") };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<departmentDto | null> => {
  const data = await DepartmentModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .populate("hodEmployeeId", "first_name last_name email phone status")
    .lean();
  return data ? (await withEmployeeCounts([mapDbToDto(data)], "departmentId"))[0] : null;
};

const update = async (
  id: string,
  data: Partial<CreateDepartmentInput>,
  filter: Record<string, unknown>
): Promise<DepartmentResult> => {
  validateInput(data, true);
  const current = await DepartmentModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).select("adminId merchantId").lean();
  if (!current) return { errorCode: "not_found", result: null };
  if (data.name) await assertUniqueName(data.name, { adminId: current.adminId, merchantId: current.merchantId }, id);
  if (data.departmentCode) {
    const dup = await DepartmentModel.exists({
      adminId: current.adminId,
      merchantId: current.merchantId,
      _id: { $ne: id },
      departmentCode: data.departmentCode,
      isDeleted: { $ne: true },
    });
    if (dup) return { errorCode: "duplicate_entry", result: null };
  }
  if (data.hodEmployeeId && !mongoose.isValidObjectId(data.hodEmployeeId)) return { errorCode: "invalid_hod", result: null };
  if (data.hodEmployeeId && !(await hodEmployeeIsActive(data.hodEmployeeId, filter))) {
    return { errorCode: "invalid_hod", result: null };
  }

  const updatePayload: Record<string, unknown> = stripProtected(data);
  if (data.establishedDate) {
    updatePayload.establishedDate = new Date(data.establishedDate);
  }

  const updated = await DepartmentModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: updatePayload },
    { returnDocument: "after" }
  )
    .populate("hodEmployeeId", "first_name last_name email phone status")
    .lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

export interface DeleteDepartmentResult {
  errorCode: "success" | "not_found" | "in_use";
}

// A department still referenced by any active employee is blocked from
// deletion — mirrors the in-use guard Warehouse already applies before a
// delete (MSG_WAREHOUSE_HAS_STOCK); previously missing here, so a deleted
// department silently vanished from pickers while still-active employees
// kept a dangling reference to it.
const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<DeleteDepartmentResult> => {
  const department = await DepartmentModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  if (!department) {
    return { errorCode: "not_found" };
  }
  const inUse = await EmployeeModel.countDocuments({
    departmentId: id,
    adminId: department.adminId,
    merchantId: department.merchantId,
    isDeleted: { $ne: true },
  });
  if (inUse > 0) {
    return { errorCode: "in_use" };
  }
  const tenant = { adminId: department.adminId, merchantId: department.merchantId, isDeleted: { $ne: true } };
  const hasDesignations = await DesignationModel.exists({ departmentId: id, ...tenant });
  const hasJobs = await JobModel.exists({ departmentId: id, ...tenant });
  if (hasDesignations || hasJobs) {
    invalid("This department still has designations or job openings. Remove or move them first.");
  }
  await DepartmentModel.findOneAndUpdate({ _id: id, ...filter }, { $set: { isDeleted: true, departmentCode: null } });
  return { errorCode: "success" };
};

export { create, getAll, get, update, deleteByID };
