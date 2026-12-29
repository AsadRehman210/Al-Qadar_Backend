import { invalid, cleanText } from "../../utility/helper/input-guard";
import { LeaveTypeModel } from "../../model/leave/leave-type-model";
import { leaveTypeDto } from "../../utility/dtos/leave/leave-type-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/leave/leave-type-mapper";
import { LeaveModel } from "../../model/leave/leave-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { pickAllowed } from "../../utility/helper/pick";
import { buildSearchCondition } from "../../utility/helper/list-query";

interface CreateLeaveTypeInput {
  name: string;
  daysPerYear: number;
  carryForward?: number;
  paid?: boolean;
  encashable?: boolean;
  requiresDocument?: boolean;
  minNoticeDays?: number;
  maxDaysAtOnce?: number;
  applicableGender?: string;
  status?: string;
}

interface LeaveTypeResult {
  errorCode: "success" | "not_found" | "duplicate_name" | "invalid_values";
  result: leaveTypeDto | null;
}

const escapeRx = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const nameTaken = async (name: string, scope: { adminId: unknown; merchantId: unknown }, excludeId?: string) =>
  Boolean(
    await LeaveTypeModel.exists({
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      isDeleted: { $ne: true },
      name: new RegExp(`^${escapeRx(name.trim())}$`, "i"),
      ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    } as any)
  );

/** Days, carry-forward, notice and max-at-once are non-negative; carry-forward can't exceed the yearly days. */
const valuesInvalid = (v: { daysPerYear?: unknown; carryForward?: unknown; minNoticeDays?: unknown; maxDaysAtOnce?: unknown }) => {
  const nums = [v.daysPerYear, v.carryForward, v.minNoticeDays, v.maxDaysAtOnce].filter((x) => x !== undefined && x !== null && x !== "");
  if (nums.some((x) => isNaN(Number(x)) || Number(x) < 0)) return true;
  if (v.daysPerYear !== undefined && v.carryForward !== undefined && Number(v.carryForward) > Number(v.daysPerYear)) return true;
  return false;
};

/** findOneAndUpdate skips the schema, so create and update are both checked here. */
const validateInput = (data: Partial<CreateLeaveTypeInput>, partial: boolean): void => {
  if (!partial || data.name !== undefined) data.name = cleanText(data.name, "Leave type name", { max: 100, required: true });
  const days: [unknown, string][] = [[data.daysPerYear, "Days per year"], [data.carryForward, "Carry forward"], [data.minNoticeDays, "Notice days"], [data.maxDaysAtOnce, "Maximum days at once"]];
  for (const [value, label] of days) if (value !== undefined && value !== null && value !== "" && Number(value) > 366) invalid(`${label} cannot be more than 366.`);
  if (data.status && !["Active", "Inactive"].includes(data.status)) invalid('Status must be "Active" or "Inactive".');
  if (data.applicableGender && !["all", "male", "female"].includes(data.applicableGender)) invalid("Applicable gender must be all, male or female.");
};

const create = async (
  data: CreateLeaveTypeInput,
  scope: TenantScope,
  createdBy: string
): Promise<LeaveTypeResult> => {
  validateInput(data, false);
  if (valuesInvalid(data)) return { errorCode: "invalid_values", result: null };
  if (await nameTaken(String(data.name || ""), scope)) return { errorCode: "duplicate_name", result: null };
  const leaveType = await LeaveTypeModel.create({
    name: data.name,
    daysPerYear: data.daysPerYear,
    carryForward: data.carryForward || 0,
    paid: data.paid ?? true,
    // Only paid leave can be cashed out on exit.
    encashable: (data.paid ?? true) === false ? false : data.encashable ?? true,
    requiresDocument: data.requiresDocument ?? false,
    minNoticeDays: data.minNoticeDays || 0,
    maxDaysAtOnce: data.maxDaysAtOnce || 0,
    applicableGender: data.applicableGender || "all",
    status: data.status || "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);
  return { errorCode: "success", result: mapDbToDto(leaveType) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; status?: string; gender?: string } = {}
): Promise<{ totalCount: number; result: leaveTypeDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["name"]),
  };
  // Plain string only — never let a parsed `status[$ne]=…` object through.
  if (typeof options.status === "string" && options.status) query.status = options.status;
  // For a specific employee: only the types that apply to their gender.
  if (options.gender === "male" || options.gender === "female") {
    query.applicableGender = { $in: ["all", options.gender, null] };
  }
  const data = await LeaveTypeModel.find(query).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await LeaveTypeModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<leaveTypeDto | null> => {
  const data = await LeaveTypeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateLeaveTypeInput>,
  filter: Record<string, unknown>
): Promise<LeaveTypeResult> => {
  const current = await LeaveTypeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  if (!current) return { errorCode: "not_found", result: null };
  validateInput(data, true);
  const merged = {
    daysPerYear: data.daysPerYear ?? current.daysPerYear,
    carryForward: data.carryForward ?? current.carryForward,
    minNoticeDays: data.minNoticeDays ?? current.minNoticeDays,
    maxDaysAtOnce: data.maxDaysAtOnce ?? current.maxDaysAtOnce,
  };
  if (valuesInvalid(merged)) return { errorCode: "invalid_values", result: null };
  if (data.name && (await nameTaken(data.name, { adminId: current.adminId, merchantId: current.merchantId }, id))) {
    return { errorCode: "duplicate_name", result: null };
  }
  const updated = await LeaveTypeModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    {
      $set: pickAllowed(data.paid === false ? { ...data, encashable: false } : data, [
        "name", "daysPerYear", "carryForward", "paid", "encashable", "requiresDocument", "minNoticeDays",
        "maxDaysAtOnce", "applicableGender", "status",
      ] as const),
    },
    { returnDocument: "after" }
  ).lean();
  if (!updated) return { errorCode: "not_found", result: null };
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// A type that has leave recorded against it stays: deleting it would drop that
// leave from balances and settlements. It can be made Inactive instead.
const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<"deleted" | "not_found" | "in_use"> => {
  const query = { _id: id, ...filter, isDeleted: { $ne: true } };
  if (!(await LeaveTypeModel.exists(query))) return "not_found";
  if (await LeaveModel.exists({ leaveTypeId: id, isDeleted: { $ne: true }, status: { $nin: ["Rejected", "Cancelled"] } })) return "in_use";
  await LeaveTypeModel.updateOne(query, { $set: { isDeleted: true } });
  return "deleted";
};

export { create, getAll, get, update, deleteByID };
