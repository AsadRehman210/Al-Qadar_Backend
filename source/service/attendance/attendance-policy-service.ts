import moment from "moment";
import { transactional } from "../../utility/helper/transaction";
import { AttendancePolicyModel, IAttendancePolicyRules } from "../../model/attendance/attendance-policy-model";
import { attendancePolicyDto } from "../../utility/dtos/attendance/attendance-policy-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/attendance/attendance-policy-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { pickAllowed } from "../../utility/helper/pick";

interface CreateAttendancePolicyInput {
  name: string;
  implementedDate: string;
  salaryCalculationDays?: number;
  notes?: string;
  rules?: IAttendancePolicyRules;
}

type AttendancePolicyErrorCode = "success" | "not_found" | "is_historical" | "invalid_implemented_date" | "invalid_rules";

/**
 * Salary calculation days must be 1–31 and every numeric rule 0 or more —
 * a negative deduction per minute (or grace) turned lateness into extra pay,
 * and 0 / negative days broke the daily rate.
 */
const invalidPolicyNumbers = (data: Partial<CreateAttendancePolicyInput>): boolean => {
  if (data.salaryCalculationDays !== undefined && data.salaryCalculationDays !== null) {
    const d = Number(data.salaryCalculationDays);
    if (!Number.isFinite(d) || d < 1 || d > 31) return true;
  }
  const rules = (data.rules || {}) as Record<string, unknown>;
  return ["lateGraceMinutes", "earlyGraceMinutes", "deductionPerMinute"].some((k) => {
    const v = rules[k];
    if (v === undefined || v === null || v === "") return false;
    return !Number.isFinite(Number(v)) || Number(v) < 0;
  });
};

interface AttendancePolicyResult {
  errorCode: AttendancePolicyErrorCode;
  result: attendancePolicyDto | null;
}

// Auto-closes the tenant's existing current policy (endDate: null) the same
// way salary-service.ts closes an employee's prior salary record — the
// client never has to remember to do this itself.
const create = async (
  data: CreateAttendancePolicyInput,
  scope: TenantScope,
  createdBy: string
): Promise<AttendancePolicyResult> => {
  if (invalidPolicyNumbers(data)) return { errorCode: "invalid_rules", result: null };
  if (!moment(data.implementedDate).isValid()) return { errorCode: "invalid_implemented_date", result: null };
  const current = await AttendancePolicyModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    endDate: null,
  });
  if (current) {
    // New implementedDate must be strictly after the current policy's own
    // start, or `dayBefore` lands before it — an inverted endDate <
    // implementedDate window on the record being closed (same bug class as
    // salary-service.ts's identical auto-close, fixed in the same pass).
    if (!moment(data.implementedDate).isAfter(moment(current.implementedDate), "day")) {
      return { errorCode: "invalid_implemented_date", result: null };
    }
    const dayBefore = moment(data.implementedDate).subtract(1, "day").toDate();
    current.endDate = dayBefore;
    await current.save();
  }

  const policy = await AttendancePolicyModel.create({
    name: data.name,
    implementedDate: new Date(data.implementedDate),
    endDate: null,
    salaryCalculationDays: data.salaryCalculationDays ?? 30,
    notes: data.notes || null,
    rules: data.rules || {},
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(policy) };
};

const getAll = async (filter: Record<string, unknown>): Promise<attendancePolicyDto[]> => {
  const data = await AttendancePolicyModel.find(filter).sort({ implementedDate: -1 }).lean();
  return mapDbListToDtoList(data);
};

const getById = async (id: string, filter: Record<string, unknown>): Promise<attendancePolicyDto | null> => {
  const data = await AttendancePolicyModel.findOne({ _id: id, ...filter }).lean();
  return data ? mapDbToDto(data) : null;
};

const getCurrentPolicy = async (filter: Record<string, unknown>): Promise<attendancePolicyDto | null> => {
  const data = await AttendancePolicyModel.findOne({ ...filter, endDate: null }).lean();
  return data ? mapDbToDto(data) : null;
};

// Only usable while a policy is still current — editing closed history would
// silently rewrite the past, so it's rejected outright.
const update = async (
  id: string,
  data: Partial<CreateAttendancePolicyInput>,
  filter: Record<string, unknown>
): Promise<AttendancePolicyResult> => {
  if (invalidPolicyNumbers(data)) return { errorCode: "invalid_rules", result: null };
  const existing = await AttendancePolicyModel.findOne({ _id: id, ...filter })
    .select("endDate implementedDate adminId merchantId")
    .lean();
  if (!existing) {
    return { errorCode: "not_found", result: null };
  }
  if (existing.endDate !== null) {
    return { errorCode: "is_historical", result: null };
  }

  // endDate / tenant fields / createdBy are never client-editable.
  const changes: Record<string, unknown> = pickAllowed(data, [
    "name", "salaryCalculationDays", "notes", "rules", "implementedDate",
  ] as const);

  // Moving the current policy's start date must keep the history chain
  // intact: still strictly after the previous policy's own start, and the
  // previous policy's endDate follows it to the day before.
  if (changes.implementedDate) {
    const newStart = moment(changes.implementedDate as string);
    if (!newStart.isValid()) return { errorCode: "invalid_implemented_date", result: null };
    const previous = await AttendancePolicyModel.findOne({
      adminId: existing.adminId,
      merchantId: existing.merchantId,
      _id: { $ne: id },
      endDate: { $ne: null },
    }).sort({ implementedDate: -1 });
    if (previous) {
      if (!newStart.isAfter(moment(previous.implementedDate), "day")) {
        return { errorCode: "invalid_implemented_date", result: null };
      }
      previous.endDate = newStart.clone().subtract(1, "day").toDate();
      await previous.save();
    }
    changes.implementedDate = newStart.toDate();
  }

  const updated = await AttendancePolicyModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: changes },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// Closing the previous policy and saving the new one commit together.
const createTx = transactional(create);
const updateTx = transactional(update);

export { createTx as create, getAll, getById, getCurrentPolicy, updateTx as update };
