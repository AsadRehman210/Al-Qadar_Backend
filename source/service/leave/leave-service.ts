import { attachApproverNames } from "../../utility/helper/approver-names";
import { transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import mongoose from "mongoose";
import { LeaveModel, ILeaveModel } from "../../model/leave/leave-model";
import { LeaveTypeModel } from "../../model/leave/leave-type-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { leaveDto } from "../../utility/dtos/leave/leave-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/leave/leave-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { buildEmployeeOwnedSearch, buildExactFilters } from "../../utility/helper/list-query";
import { AttendanceModel } from "../../model/attendance/attendance-model";
import { toCalendarDate, todayCalendarDate } from "../../utility/helper/date-only";
import { workingDaysBetween } from "../attendance/work-calendar";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { invalid, cleanText } from "../../utility/helper/input-guard";

export interface LeaveListOptions {
  search?: string;
  status?: string;
  leaveTypeId?: string;
  departmentId?: string;
  employeeId?: string;
}

interface ApplyLeaveInput {
  employeeId: string;
  leaveTypeId: string;
  fromDate: string | Date;
  toDate: string | Date;
  /** Ignored — the server counts the working days itself. */
  days?: number;
  halfDay?: string;
  reason?: string;
  handoverToEmployeeId?: string;
  emergencyContact?: string;
  attachments?: { name?: string; url?: string }[];
  appliedVia: "employee" | "hr";
}

type LeaveErrorCode =
  | "success"
  | "not_found"
  | "invalid_employee"
  | "invalid_leave_type"
  | "gender_not_applicable"
  | "overlapping_leave"
  | "insufficient_balance"
  | "invalid_days"
  | "invalid_status"
  | "employee_inactive"
  | "invalid_dates"
  | "cross_year"
  | "no_working_days"
  | "exceeds_max_days"
  | "insufficient_notice"
  | "document_required"
  | "leave_already_started";

interface LeaveResult {
  errorCode: LeaveErrorCode;
  result: leaveDto | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const generateLeaveNumber = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: LeaveModel, field: "leaveNumber", prefix: "LV-", pad: 4, scope });

const tenantOfLeave = (leave: ILeaveModel): TenantScope => ({
  adminId: leave.adminId ? String(leave.adminId) : null,
  merchantId: leave.merchantId ? String(leave.merchantId) : null,
});

const findLeave = async (id: string, filter: Record<string, unknown>): Promise<ILeaveModel | null> => {
  return LeaveModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });
};

const hasOverlap = async (
  employeeId: string,
  fromDate: Date,
  toDate: Date,
  scope: TenantScope,
  excludeId?: string
): Promise<boolean> => {
  const query: Record<string, unknown> = {
    employeeId,
    ...inTenant(scope),
    status: { $in: ["Pending Manager", "Pending HR", "Approved"] },
    fromDate: { $lte: toDate },
    toDate: { $gte: fromDate },
  };
  if (excludeId) query._id = { $ne: excludeId };
  const existing = await LeaveModel.findOne(query).select("_id").lean();
  return Boolean(existing);
};

const INACTIVE_EMPLOYEE_STATUSES = ["terminated", "resigned", "retired", "absconding", "contract_ended"];
const PENDING_STATUSES = ["Pending Manager", "Pending HR"];
const MAX_CARRY_YEARS = 10;

interface LeaveTypeLike {
  _id?: unknown;
  daysPerYear?: number | null;
  carryForward?: number | null;
}

const roundHalf = (n: number): number => Math.round(n * 2) / 2;

// The leave year is the calendar year (Jan–Dec). A leave is counted in the
// year of its fromDate; apply() refuses a leave that crosses a year end.
const yearBounds = (year: number) => ({
  start: new Date(Date.UTC(year, 0, 1)),
  end: new Date(Date.UTC(year + 1, 0, 1)), // exclusive
});

const usedInYear = async (employeeId: string, leaveTypeId: unknown, year: number, scope: TenantScope) => {
  const { start, end } = yearBounds(year);
  const records = await LeaveModel.find({
    employeeId,
    leaveTypeId,
    ...inTenant(scope),
    fromDate: { $gte: start, $lt: end },
    status: { $in: ["Approved", ...PENDING_STATUSES] },
  } as any)
    .select("status days")
    .lean();
  let taken = 0;
  let pending = 0;
  for (const r of records) {
    if (r.status === "Approved") taken += r.days || 0;
    else pending += r.days || 0;
  }
  return { taken, pending };
};

/**
 * Days granted for `year`:
 *  - this year's allowance, pro-rated by the DAYS left in the year from the
 *    joining date for an employee who joined during the year (joined 1 Oct
 *    -> 92/365 of daysPerYear), rounded to the nearest half day;
 *  - plus carry-forward = what was ACTUALLY left unused last year, capped at
 *    the type's carryForward (previously every employee got the full cap
 *    every year, whether or not they had anything left).
 */
const entitlementFor = async (
  employee: { _id?: unknown; joining_date?: Date | null },
  type: LeaveTypeLike,
  year: number,
  scope: TenantScope,
  depth = 0
): Promise<{ allowance: number; carriedIn: number }> => {
  const joined = employee.joining_date ? toCalendarDate(employee.joining_date) : null;
  const joinYear = joined ? joined.getUTCFullYear() : null;
  if (joinYear !== null && year < joinYear) return { allowance: 0, carriedIn: 0 };

  const perYear = type.daysPerYear || 0;
  let allowance = perYear;
  if (joinYear === year && joined) {
    const yearStart = Date.UTC(year, 0, 1);
    const nextYear = Date.UTC(year + 1, 0, 1);
    const daysInYear = Math.round((nextYear - yearStart) / 86400000);
    const daysServed = Math.round((nextYear - joined.getTime()) / 86400000);
    allowance = roundHalf((perYear * daysServed) / daysInYear);
  }

  const cap = type.carryForward || 0;
  let carriedIn = 0;
  const hasPrevYear = joinYear === null ? depth < 1 : year - 1 >= joinYear;
  if (cap > 0 && hasPrevYear && depth < MAX_CARRY_YEARS) {
    const prev = await entitlementFor(employee, type, year - 1, scope, depth + 1);
    const prevUsed = await usedInYear(String(employee._id), type._id, year - 1, scope);
    const leftover = prev.allowance + prev.carriedIn - prevUsed.taken;
    carriedIn = Math.min(cap, Math.max(0, leftover));
  }
  return { allowance, carriedIn };
};

const computeBalanceForType = async (
  employee: { _id?: unknown; joining_date?: Date | null },
  type: LeaveTypeLike,
  scope: TenantScope,
  year: number = new Date().getUTCFullYear()
) => {
  const { allowance, carriedIn } = await entitlementFor(employee, type, year, scope);
  const entitled = roundHalf(allowance + carriedIn);
  const { taken, pending } = await usedInYear(String(employee._id), type._id, year, scope);
  return { year, entitled, carriedIn, taken, pending, remaining: Math.max(0, entitled - taken - pending) };
};

/** Working days a leave would consume (server-side; the client no longer decides). */
const countLeaveDays = async (
  employee: Parameters<typeof workingDaysBetween>[0],
  fromDate: Date,
  toDate: Date,
  halfDay: string | undefined,
  scope: TenantScope
): Promise<number> => {
  const days = (await workingDaysBetween(employee, fromDate, toDate, scope)).length;
  return halfDay && halfDay !== "full" ? Math.min(days, 1) * 0.5 : days;
};

// Approved leave -> one attendance row per working day of it, tagged with
// the leave and whether its type is paid, so payroll can deduct unpaid
// leave and never count a leave day as absent. A half-day leave writes a
// "Half-day" row. Replaces whatever was marked for those days.
const syncLeaveAttendance = async (leave: ILeaveModel, scope: TenantScope): Promise<void> => {
  const employee = await EmployeeModel.findOne({ _id: leave.employeeId, ...inTenant(scope) })
    .select("weekly_schedule weeklyScheduleHistory")
    .lean();
  const type = await LeaveTypeModel.findOne({ _id: leave.leaveTypeId }).select("paid").lean();
  if (!employee || !leave.fromDate || !leave.toDate) return;
  const days = await workingDaysBetween(employee, leave.fromDate, leave.toDate, scope);
  const isHalf = leave.halfDay && leave.halfDay !== "full";
  for (const date of days) {
    await AttendanceModel.findOneAndUpdate(
      { employeeId: leave.employeeId, date, adminId: scope.adminId, merchantId: scope.merchantId },
      {
        $set: {
          status: isHalf ? "Half-day" : "Leave",
          leaveId: leave._id,
          leavePaid: type?.paid !== false,
          checkIn: null,
          checkOut: null,
          overtimeHours: 0,
          lateMinutes: 0,
          earlyLeaveMinutes: 0,
          notes: `Leave ${leave.leaveNumber}`,
          isDeleted: false,
          createdBy: leave.createdBy || null,
        },
      },
      { upsert: true }
    );
  }
};

const monthsBetween = (from: Date, to: Date): string[] => {
  const out: string[] = [];
  let y = from.getUTCFullYear();
  let m = from.getUTCMonth();
  while (y < to.getUTCFullYear() || (y === to.getUTCFullYear() && m <= to.getUTCMonth())) {
    out.push(`${y}-${String(m + 1).padStart(2, "0")}`);
    m += 1;
    if (m === 12) { m = 0; y += 1; }
  }
  return out;
};

/**
 * Leave rewrites attendance, which payroll reads. Once a month's payroll for
 * this employee is approved or paid, adding, approving or cancelling a leave
 * in that month would change the attendance after the salary was settled —
 * an unpaid leave then never got deducted. Refused; the run has to be
 * reversed (or cancelled) first.
 */
const assertPayrollOpen = async (employeeId: unknown, fromDate: Date, toDate: Date, scope: TenantScope): Promise<void> => {
  const run = await PayrollRunModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
    month: { $in: monthsBetween(fromDate, toDate) },
    status: { $in: ["Approved", "Processing", "Paid"] },
    payType: { $ne: "half" },
    employees: { $elemMatch: { employeeId, $or: [{ countedUntil: null }, { countedUntil: { $gte: fromDate } }] } },
  } as any)
    .select("runNumber month status")
    .lean();
  if (run) {
    invalid(`Payroll for ${run.month} is already ${String(run.status).toLowerCase()} for this employee (run ${run.runNumber}). Reverse or cancel that run before changing leave in that month.`);
  }
};

/**
 * Approving a leave writes "Leave" over each of its days. A day the employee
 * actually worked (a Present / Half-day record not made by a leave) would
 * lose its check-in for good, so such a leave is refused instead.
 */
const assertNoWorkedDays = async (employeeId: unknown, fromDate: Date, toDate: Date, scope: TenantScope): Promise<void> => {
  const worked = await AttendanceModel.find({
    employeeId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    date: { $gte: fromDate, $lte: toDate },
    isDeleted: { $ne: true },
    leaveId: null,
    status: { $in: ["Present", "Half-day", "On duty", "Incomplete"] },
  } as any)
    .select("date")
    .sort({ date: 1 })
    .lean();
  if (worked.length) {
    const days = worked.map((r) => toCalendarDate(r.date as Date).toISOString().slice(0, 10)).join(", ");
    invalid(`Attendance is already marked as worked on ${days}. Correct the attendance first, or leave those days out of the leave.`);
  }
};

const clearLeaveAttendance = async (leaveId: unknown): Promise<void> => {
  await AttendanceModel.deleteMany({ leaveId } as any);
};

const apply = async (data: ApplyLeaveInput, scope: TenantScope, createdBy: string): Promise<LeaveResult> => {
  if (data.halfDay && !["full", "first_half", "second_half"].includes(data.halfDay)) invalid("Half day must be full, first half or second half.");
  cleanText((data as { reason?: unknown }).reason, "Reason", { max: 1000 });
  const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
  if (!employee) return { errorCode: "invalid_employee", result: null };
  if (INACTIVE_EMPLOYEE_STATUSES.includes(String(employee.status || ""))) {
    return { errorCode: "employee_inactive", result: null };
  }

  if (data.handoverToEmployeeId) {
    if (String(data.handoverToEmployeeId) === String(data.employeeId)) invalid("Work cannot be handed over to the same employee.");
    const colleague = mongoose.isValidObjectId(data.handoverToEmployeeId)
      && (await EmployeeModel.exists({ _id: data.handoverToEmployeeId, ...inTenant(scope) }));
    if (!colleague) invalid("The handover employee was not found.");
  }

  const leaveType = await LeaveTypeModel.findOne({ _id: data.leaveTypeId, ...inTenant(scope) }).lean();
  if (!leaveType || leaveType.status !== "Active") return { errorCode: "invalid_leave_type", result: null };

  if (leaveType.applicableGender && leaveType.applicableGender !== "all" && employee.gender !== leaveType.applicableGender) {
    return { errorCode: "gender_not_applicable", result: null };
  }

  const fromDate = toCalendarDate(data.fromDate);
  const toDate = toCalendarDate(data.toDate);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate > toDate) {
    return { errorCode: "invalid_dates", result: null };
  }
  const isHalf = data.halfDay && data.halfDay !== "full";
  if (isHalf && fromDate.getTime() !== toDate.getTime()) {
    return { errorCode: "invalid_dates", result: null };
  }
  if (fromDate.getUTCFullYear() !== toDate.getUTCFullYear()) {
    return { errorCode: "cross_year", result: null };
  }

  // Days are counted here — weekly-offs and holidays excluded — instead of
  // trusting whatever the client sent.
  const days = await countLeaveDays(employee, fromDate, toDate, data.halfDay, scope);
  if (!(days > 0)) return { errorCode: "no_working_days", result: null };

  // The leave type's own rules, previously stored but never checked.
  if ((leaveType.maxDaysAtOnce || 0) > 0 && days > (leaveType.maxDaysAtOnce || 0)) {
    return { errorCode: "exceeds_max_days", result: null };
  }
  if (data.appliedVia === "employee" && (leaveType.minNoticeDays || 0) > 0) {
    const noticeDays = Math.round((fromDate.getTime() - todayCalendarDate().getTime()) / 86400000);
    if (noticeDays < (leaveType.minNoticeDays || 0)) return { errorCode: "insufficient_notice", result: null };
  }
  if (leaveType.requiresDocument && !(data.attachments || []).some((a) => a?.url)) {
    return { errorCode: "document_required", result: null };
  }

  if (await hasOverlap(data.employeeId, fromDate, toDate, scope)) {
    return { errorCode: "overlapping_leave", result: null };
  }
  await assertPayrollOpen(data.employeeId, fromDate, toDate, scope);
  await assertNoWorkedDays(data.employeeId, fromDate, toDate, scope);

  const balance = await computeBalanceForType(employee, leaveType, scope, fromDate.getUTCFullYear());
  // An unpaid leave type with no yearly allowance set has no cap (unpaid
  // leave used to be impossible to apply when daysPerYear was 0). Setting
  // daysPerYear on an unpaid type still caps it.
  const uncapped = leaveType.paid === false && !((leaveType.daysPerYear || 0) > 0);
  if (!uncapped && days > balance.remaining) {
    return { errorCode: "insufficient_balance", result: null };
  }

  const leaveNumber = await generateLeaveNumber(scope);
  // No manager on file -> the manager step can never be taken by anyone
  // legitimate, so a self-service request goes straight to HR instead of
  // sitting in "Pending Manager" forever.
  const isSelfService = data.appliedVia === "employee";
  const hasManager = Boolean(employee.managerEmployeeId);
  const status = isSelfService ? (hasManager ? "Pending Manager" : "Pending HR") : "Approved";
  const managerApproval = isSelfService && hasManager ? { status: "Pending" as const } : { status: "Skipped" as const };
  const hrApproval = isSelfService
    ? { status: "Pending" as const }
    : { status: "Approved" as const, approvedBy: new mongoose.Types.ObjectId(createdBy), approvedOn: new Date(), comments: "Created by HR — auto-approved." };

  const leave = await LeaveModel.create({
    leaveNumber,
    employeeId: data.employeeId,
    leaveTypeId: data.leaveTypeId,
    fromDate,
    toDate,
    days,
    halfDay: data.halfDay || "full",
    reason: data.reason || null,
    handoverToEmployeeId: data.handoverToEmployeeId || null,
    emergencyContact: data.emergencyContact || null,
    attachments: data.attachments || [],
    appliedVia: data.appliedVia,
    status,
    appliedAt: new Date(),
    managerApproval,
    hrApproval,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  if (leave.status === "Approved") await syncLeaveAttendance(leave, scope);
  return { errorCode: "success", result: mapDbToDto(leave) };
};

const managerApprove = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<LeaveResult> => {
  const leave = await findLeave(id, filter);
  if (!leave) return { errorCode: "not_found", result: null };
  if (leave.status !== "Pending Manager") return { errorCode: "invalid_status", result: null };

  leave.managerApproval = {
    status: "Approved",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  leave.status = "Pending HR";
  await leave.save();
  return { errorCode: "success", result: mapDbToDto(leave) };
};

const managerReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<LeaveResult> => {
  const leave = await findLeave(id, filter);
  if (!leave) return { errorCode: "not_found", result: null };
  if (leave.status !== "Pending Manager") return { errorCode: "invalid_status", result: null };

  leave.managerApproval = {
    status: "Rejected",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  leave.status = "Rejected";
  await leave.save();
  return { errorCode: "success", result: mapDbToDto(leave) };
};

const hrApprove = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<LeaveResult> => {
  const leave = await findLeave(id, filter);
  if (!leave) return { errorCode: "not_found", result: null };
  if (leave.status !== "Pending HR") return { errorCode: "invalid_status", result: null };
  if (leave.fromDate && leave.toDate) {
    await assertPayrollOpen(leave.employeeId, leave.fromDate, leave.toDate, tenantOfLeave(leave));
    await assertNoWorkedDays(leave.employeeId, leave.fromDate, leave.toDate, tenantOfLeave(leave));
  }

  leave.hrApproval = {
    status: "Approved",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  leave.status = "Approved";
  await leave.save();
  await syncLeaveAttendance(leave, tenantOfLeave(leave));
  return { errorCode: "success", result: mapDbToDto(leave) };
};

const hrReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<LeaveResult> => {
  const leave = await findLeave(id, filter);
  if (!leave) return { errorCode: "not_found", result: null };
  if (leave.status !== "Pending HR") return { errorCode: "invalid_status", result: null };

  leave.hrApproval = {
    status: "Rejected",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  leave.status = "Rejected";
  await leave.save();
  return { errorCode: "success", result: mapDbToDto(leave) };
};

const cancel = async (id: string, filter: Record<string, unknown>): Promise<LeaveResult> => {
  const leave = await findLeave(id, filter);
  if (!leave) return { errorCode: "not_found", result: null };
  if (leave.status === "Rejected" || leave.status === "Cancelled") {
    return { errorCode: "invalid_status", result: null };
  }
  // An approved leave that has already started was (partly) taken — it
  // can't be cancelled after the fact; payroll may already have used it.
  if (leave.status === "Approved" && leave.fromDate && toCalendarDate(leave.fromDate) <= todayCalendarDate()) {
    return { errorCode: "leave_already_started", result: null };
  }
  const wasApproved = leave.status === "Approved";
  if (wasApproved && leave.fromDate && leave.toDate) {
    await assertPayrollOpen(leave.employeeId, leave.fromDate, leave.toDate, tenantOfLeave(leave));
  }
  leave.status = "Cancelled";
  await leave.save();
  if (wasApproved) await clearLeaveAttendance(leave._id);
  return { errorCode: "success", result: mapDbToDto(leave) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: LeaveListOptions = {}
): Promise<{ totalCount: number; result: leaveDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    isDeleted: { $ne: true },
    ...(await buildEmployeeOwnedSearch(options.search, ["leaveNumber"], filter)),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      leaveTypeId: "leaveTypeId",
      employeeId: "employeeId",
    }),
  };

  if (options.departmentId) {
    const employeesInDept = await EmployeeModel.find(
      { ...filter, departmentId: options.departmentId },
      "_id"
    ).lean();
    query.employeeId = { $in: employeesInDept.map((e) => e._id) };
  }

  const data = await LeaveModel.find(query)
    .populate({
      path: "employeeId",
      select: "first_name last_name employeeCode departmentId",
      populate: { path: "departmentId", select: "name" },
    })
    .populate("leaveTypeId", "name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await LeaveModel.countDocuments(query);
  return { totalCount: count, result: await attachApproverNames(mapDbListToDtoList(data)) };
};

interface LeaveSummary {
  total: number;
  pending: number;
  pendingManager: number;
  pendingHr: number;
  approved: number;
  rejected: number;
}

// Tenant-wide counts by status, independent of pagination/search — used for
// the list page's stat cards and the manager/HR approval shortcut banners.
const getSummary = async (filter: Record<string, unknown>): Promise<LeaveSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const [total, pendingManager, pendingHr, approved, rejected] = await Promise.all([
    LeaveModel.countDocuments(base),
    LeaveModel.countDocuments({ ...base, status: "Pending Manager" }),
    LeaveModel.countDocuments({ ...base, status: "Pending HR" }),
    LeaveModel.countDocuments({ ...base, status: "Approved" }),
    LeaveModel.countDocuments({ ...base, status: "Rejected" }),
  ]);
  return { total, pending: pendingManager + pendingHr, pendingManager, pendingHr, approved, rejected };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<leaveDto | null> => {
  const data = await findLeave(id, filter);
  return data ? attachApproverNames(mapDbToDto(data)) : null;
};

const getByEmployee = async (employeeId: string, filter: Record<string, unknown>): Promise<leaveDto[]> => {
  const data = await LeaveModel.find({ employeeId, ...filter, isDeleted: { $ne: true } }).sort({ _id: -1 }).lean();
  return attachApproverNames(mapDbListToDtoList(data));
};

interface LeaveBalanceEntry {
  leaveTypeId: string;
  leaveTypeName: string;
  year: number;
  carriedIn: number;
  entitled: number;
  taken: number;
  pending: number;
  remaining: number;
}

const getBalancesForEmployee = async (
  employeeId: string,
  scope: TenantScope,
  year?: number
): Promise<LeaveBalanceEntry[]> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope) }).select("_id joining_date gender").lean();
  if (!employee) return [];
  // Gender-specific types (e.g. Maternity) only appear for employees they apply to.
  const leaveTypes = (await LeaveTypeModel.find({ ...inTenant(scope), status: "Active" }).lean()).filter(
    (t) => !t.applicableGender || t.applicableGender === "all" || !employee.gender || t.applicableGender === employee.gender
  );
  const balances: LeaveBalanceEntry[] = [];
  for (const type of leaveTypes) {
    const balance = await computeBalanceForType(employee, type, scope, year);
    balances.push({
      leaveTypeId: String(type._id),
      leaveTypeName: type.name || "",
      ...balance,
    });
  }
  return balances;
};

/** Working days a leave would take — lets the apply form show the server's count. */
const previewDays = async (
  employeeId: string,
  fromDate: string,
  toDate: string,
  halfDay: string | undefined,
  scope: TenantScope
): Promise<number | null> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope) })
    .select("weekly_schedule weeklyScheduleHistory")
    .lean();
  if (!employee) return null;
  const from = toCalendarDate(fromDate);
  const to = toCalendarDate(toDate);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return 0;
  return countLeaveDays(employee, from, to, halfDay, scope);
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const applyTx = transactional(apply);
const managerApproveTx = transactional(managerApprove);
const managerRejectTx = transactional(managerReject);
const hrApproveTx = transactional(hrApprove);
const hrRejectTx = transactional(hrReject);
const cancelTx = transactional(cancel);

export {
  previewDays,
  applyTx as apply,
  managerApproveTx as managerApprove,
  managerRejectTx as managerReject,
  hrApproveTx as hrApprove,
  hrRejectTx as hrReject,
  cancelTx as cancel,
  getAll,
  getSummary,
  get,
  getByEmployee,
  getBalancesForEmployee,
};
