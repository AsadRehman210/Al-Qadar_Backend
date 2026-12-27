import { AttendanceRequestModel, AttendanceRequestStatus, IAttendanceRequestModel } from "../../model/attendance/attendance-request-model";
import { AttendanceModel } from "../../model/attendance/attendance-model";
import { AttendancePolicyModel } from "../../model/attendance/attendance-policy-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { TenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import { toCalendarDate, todayCalendarDate } from "../../utility/helper/date-only";
import { invalid, notFound } from "../../utility/helper/input-guard";
import { runInTransaction } from "../../utility/helper/transaction";
import { currentActor, lookupActorName } from "../../utility/helper/audit";
import { eachDay, groupOn, isWorkingDay, loadHolidayKeys } from "./work-calendar";
import { markAttendance, validateMark } from "./attendance-service";

export const DEFAULT_BACK_DAYS = 3;

const APPROVE = "attendance-request.approve";
const PENDING: AttendanceRequestStatus[] = ["Pending Manager", "Pending HR"];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const OBJECT_ID = /^[a-f0-9]{24}$/i;

export interface RequestInput {
  employeeId?: string;
  date?: string;
  checkIn?: string | null;
  checkOut?: string | null;
  onDuty?: boolean;
  reason?: string;
}

const tenant = (scope: TenantScope) => ({ adminId: scope.adminId ?? null, merchantId: scope.merchantId ?? null });

const selfOf = (user: RequestUser): string => (user.employeeId ? String(user.employeeId) : "");
const isHr = (user: RequestUser): boolean => !user.isSubUser || (user.permissions || []).includes(APPROVE);

const reportsOf = async (managerId: string, scope: TenantScope): Promise<string[]> =>
  managerId
    ? (await EmployeeModel.find({ ...tenant(scope), managerEmployeeId: managerId, isDeleted: { $ne: true } }).select("_id").lean()).map(
        (e) => String(e._id)
      )
    : [];

/** The mistake in the request's own details, or a refusal from the attendance rules. */
const checkDay = async (employeeId: string, date: Date, checkIn: string | null, checkOut: string | null, scope: TenantScope) =>
  validateMark(employeeId, date, checkIn, checkOut, null, scope);

/** How many working days back an employee may still ask (their group's rule). */
const backDaysFor = async (employee: Parameters<typeof groupOn>[0], scope: TenantScope): Promise<number> => {
  // The version in force today; an edit waiting to start does not count yet.
  const startedBy = (groupId: string | null) =>
    AttendancePolicyModel.findOne({ ...tenant(scope), groupId, implementedDate: { $lte: todayCalendarDate() } })
      .sort({ implementedDate: -1 })
      .lean();
  const groupId = groupOn(employee, todayCalendarDate());
  const policy = (groupId ? await startedBy(groupId) : null) || (await startedBy(null));
  return policy?.rules?.requestBackDays ?? DEFAULT_BACK_DAYS;
};

const assertWithinLimit = async (employeeId: string, date: Date, scope: TenantScope): Promise<void> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...tenant(scope) })
    .select("weekly_schedule weeklyScheduleHistory attendanceGroupHistory")
    .lean();
  const today = todayCalendarDate();
  if (!employee || date >= today) return;
  const limit = await backDaysFor(employee, scope);
  const holidays = await loadHolidayKeys(scope, date, today);
  // Working days that have started since that day, today included.
  const passed = eachDay(date, today).slice(1).filter((d) => isWorkingDay(employee, d, holidays)).length;
  if (passed > limit) invalid(`Attendance can only be requested for the last ${limit} working days. Ask HR to record this day.`);
};

/** `errorCode` is one of attendance's own refusals (future date, leave day …). */
const create = async (data: RequestInput, user: RequestUser, scope: TenantScope) => {
  const self = selfOf(user);
  const employeeId = String(data.employeeId || self);
  if (!OBJECT_ID.test(employeeId)) invalid("Choose an employee.");
  if (user.isSubUser && employeeId !== self) invalid("You can only request your own attendance.");

  const reason = String(data.reason || "").trim();
  if (reason.length < 3 || reason.length > 500) invalid("Give a reason of 3 to 500 characters.");
  const checkIn = data.checkIn || null;
  const checkOut = data.checkOut || null;
  const onDuty = data.onDuty === true;
  if ([checkIn, checkOut].some((t) => t && !TIME.test(t))) invalid("Enter times as HH:MM.");
  if (!checkIn && !checkOut && !onDuty) invalid("Enter the check-in or check-out time, or mark it as on duty.");
  if (!data.date) invalid("Choose a date.");

  const date = toCalendarDate(data.date as string);
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...tenant(scope), isDeleted: { $ne: true } })
    .select("managerEmployeeId")
    .lean();
  if (!employee) return { errorCode: "invalid_employee" as const, id: null };
  const check = await checkDay(employeeId, date, checkIn, checkOut, scope);
  if (check !== "success") return { errorCode: check, id: null };
  await assertWithinLimit(employeeId, date, scope);

  const waiting = await AttendanceRequestModel.exists({ ...tenant(scope), employeeId, date, status: { $in: PENDING }, isDeleted: { $ne: true } });
  if (waiting) invalid("A request for this day is already waiting for approval.");

  const request = await AttendanceRequestModel.create({
    employeeId,
    date,
    checkIn,
    checkOut,
    onDuty,
    reason,
    status: employee.managerEmployeeId ? "Pending Manager" : "Pending HR",
    ...tenant(scope),
    createdBy: user.id,
  });
  return { errorCode: "success" as const, id: String(request._id) };
};

const toDto = (r: any, user: RequestUser, reports: string[]) => {
  const employee = r.employeeId || {};
  const employeeId = String(employee._id || r.employeeId);
  const own = Boolean(selfOf(user)) && employeeId === selfOf(user);
  const managerTurn = r.status === "Pending Manager";
  return {
    id: String(r._id),
    employeeId,
    employeeName: `${employee.first_name || ""} ${employee.last_name || ""}`.trim(),
    employeeCode: employee.employeeCode || null,
    date: r.date,
    checkIn: r.checkIn,
    checkOut: r.checkOut,
    onDuty: Boolean(r.onDuty),
    reason: r.reason,
    status: r.status,
    managerDecision: r.managerDecision || null,
    hrDecision: r.hrDecision || null,
    createdAt: r.createdAt,
    // What the person looking may do; the server checks each again.
    canManagerDecide:
      managerTurn && (!user.isSubUser || (!own && (reports.includes(employeeId) || (!employee.managerEmployeeId && isHr(user))))),
    canHrDecide: r.status === "Pending HR" && isHr(user) && !own,
    canCancel: PENDING.includes(r.status) && (!user.isSubUser || own),
  };
};

/** HR sees every request; others see their own and their team's. */
const getAll = async (
  user: RequestUser,
  filter: Record<string, unknown>,
  scope: TenantScope,
  options: { status?: string; page: number; limit: number }
) => {
  const reports = await reportsOf(selfOf(user), scope);
  const query: Record<string, unknown> = { ...filter, isDeleted: { $ne: true } };
  if (options.status) query.status = options.status;
  if (!isHr(user)) query.employeeId = { $in: [selfOf(user), ...reports].filter(Boolean) };
  const [rows, totalCount] = await Promise.all([
    AttendanceRequestModel.find(query)
      .populate("employeeId", "first_name last_name employeeCode managerEmployeeId")
      .sort({ createdAt: -1 })
      .skip((options.page - 1) * options.limit)
      .limit(options.limit)
      .lean(),
    AttendanceRequestModel.countDocuments(query),
  ]);
  return { totalCount, result: rows.map((r) => toDto(r, user, reports)) };
};

const find = async (id: string, scope: TenantScope): Promise<IAttendanceRequestModel> => {
  const request = OBJECT_ID.test(id)
    ? await AttendanceRequestModel.findOne({ _id: id, ...tenant(scope), isDeleted: { $ne: true } })
    : null;
  return request || notFound("Attendance request not found.");
};

const decision = async (status: "Approved" | "Rejected", comments?: string) => {
  const actor = currentActor();
  return {
    status,
    byName: actor ? await lookupActorName(actor) : null,
    at: new Date(),
    comments: String(comments || "").trim().slice(0, 500) || null,
  };
};

const managerDecide = async (id: string, approve: boolean, scope: TenantScope, comments?: string) => {
  const request = await find(id, scope);
  if (request.status !== "Pending Manager") invalid("This request is not waiting for the manager.");
  request.managerDecision = await decision(approve ? "Approved" : "Rejected", comments);
  request.status = approve ? "Pending HR" : "Rejected";
  await request.save();
  return { errorCode: "success" as const, id };
};

const hrDecide = async (id: string, approve: boolean, user: RequestUser, scope: TenantScope, comments?: string) => {
  const request = await find(id, scope);
  if (request.status !== "Pending HR") invalid("This request is not waiting for HR.");

  if (approve) {
    const employeeId = String(request.employeeId);
    // A request for only one time keeps the other one already on record.
    const existing = await AttendanceModel.findOne({ employeeId, date: request.date, ...tenant(scope), isDeleted: { $ne: true } })
      .select("checkIn checkOut")
      .lean();
    const marked = await markAttendance(
      {
        employeeId,
        date: (request.date as Date).toISOString().slice(0, 10),
        checkIn: request.checkIn || existing?.checkIn || null,
        checkOut: request.checkOut || existing?.checkOut || null,
        onDuty: request.onDuty,
        notes: `Request: ${request.reason}`,
        overwrite: true,
      } as Parameters<typeof markAttendance>[0],
      scope,
      user.id
    );
    if (marked.errorCode !== "success") return { errorCode: marked.errorCode, id: null };
  }
  request.hrDecision = await decision(approve ? "Approved" : "Rejected", comments);
  request.status = approve ? "Approved" : "Rejected";
  await request.save();
  return { errorCode: "success" as const, id };
};

const cancel = async (id: string, user: RequestUser, scope: TenantScope) => {
  const request = await find(id, scope);
  if (user.isSubUser && String(request.employeeId) !== selfOf(user)) invalid("You can only cancel your own request.");
  if (!PENDING.includes(request.status)) invalid("Only a waiting request can be cancelled.");
  request.status = "Cancelled";
  await request.save();
  return { errorCode: "success" as const, id };
};

// The attendance record and the request's state change together.
const hrDecideTx = (...args: Parameters<typeof hrDecide>) => runInTransaction(() => hrDecide(...args));

export { create, getAll, managerDecide, hrDecideTx as hrDecide, cancel };
