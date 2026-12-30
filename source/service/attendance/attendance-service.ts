import { getOrSet, buildCacheKey } from "../../utility/helper/cache";
import moment from "moment";
import { toCalendarDate, calendarDayBounds, todayCalendarDate } from "../../utility/helper/date-only";
import { ExitModel } from "../../model/offboarding/exit-model";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { loadHolidayKeys, scheduledDay, isWorkingDay, groupOn } from "./work-calendar";
import { pickAllowed } from "../../utility/helper/pick";
import { AttendanceModel, AttendanceStatus, AttendanceShiftType } from "../../model/attendance/attendance-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { AttendancePolicyModel } from "../../model/attendance/attendance-policy-model";
import { attendanceDto } from "../../utility/dtos/attendance/attendance-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/attendance/attendance-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { buildPersonSearchCondition } from "../../utility/helper/list-query";
import { tenantToday } from "../../utility/helper/tenant-books";
import { invalid } from "../../utility/helper/input-guard";

interface MarkAttendanceInput {
  employeeId: string;
  date: string;
  /** Official work away from the workplace; no clock times needed. */
  onDuty?: boolean;
  checkIn?: string | null;
  checkOut?: string | null;
  shiftType?: AttendanceShiftType | null;
  notes?: string | null;
  lateApproved?: boolean;
  earlyApproved?: boolean;
}

/** Set only by the import; a request body cannot claim it. */
type MarkSource = "machine" | null;

interface BulkMarkInput {
  employeeIds: string[];
  startDate: string;
  endDate: string;
  onDuty?: boolean;
  shiftType?: AttendanceShiftType | null;
  checkIn?: string | null;
  checkOut?: string | null;
  employeeTimes?: Record<string, { checkIn?: string; checkOut?: string }>;
}

interface BulkMarkResult {
  records: attendanceDto[];
  skipped: { alreadyMarked: number; offDay: number; other: number };
}

type AttendanceErrorCode =
  | "success"
  | "not_found"
  | "invalid_employee"
  | "future_date"
  | "before_joining"
  | "after_exit"
  | "leave_day"
  | "invalid_time"
  | "already_marked"
  | "payroll_locked";

// A payroll run past Draft (submitted, approved, processing or paid) has
// already used this month's attendance — changing it afterwards would make
// the records disagree with the salary approved / paid. Draft runs are not
// locked: HR recomputes their lines.
const LOCKING_RUN_STATUSES = ["Pending Approval", "Approved", "Processing", "Paid"];

const payrollLocked = async (employeeId: unknown, date: Date, scope: { adminId?: unknown; merchantId?: unknown }): Promise<boolean> =>
  Boolean(
    await PayrollRunModel.exists({
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      isDeleted: { $ne: true },
      month: toCalendarDate(date).toISOString().slice(0, 7),
      status: { $in: LOCKING_RUN_STATUSES },
      payType: { $ne: "half" },
      // Days after an early payment are still open: next month charges them.
      employees: { $elemMatch: { employeeId, $or: [{ countedUntil: null }, { countedUntil: { $gte: toCalendarDate(date) } }] } },
    } as any)
  );

const INACTIVE_EMPLOYEE_STATUSES = ["terminated", "resigned", "retired", "absconding", "contract_ended"];

interface AttendanceResult {
  errorCode: AttendanceErrorCode;
  result: attendanceDto | null;
}

const parseHHMM = (value: string): number => {
  const [h, m] = value.split(":").map((v) => Number(v));
  return (h || 0) * 60 + (m || 0);
};

// For a span that may cross midnight (e.g. a 22:00-06:00 night shift) —
// only valid for computing a duration FROM a known start TO a known end,
// never for "how far past X is Y" comparisons (that needs plain subtraction,
// see late/early below, since an early arrival must come out negative-then-
// floored-to-zero rather than wrapping around to ~24h).
const durationMinutesWrapping = (startHHMM: string, endHHMM: string): number => {
  const start = parseHHMM(startHHMM);
  const end = parseHHMM(endHHMM);
  return end >= start ? end - start : 24 * 60 - start + end;
};

interface ComputedFields {
  status: AttendanceStatus;
  overtimeHours: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
}

const NO_FIGURES = { overtimeHours: 0, lateMinutes: 0, earlyLeaveMinutes: 0 };

const NOTHING_TO_RECORD = "There is nothing to record: this day is a weekly off or holiday and no times were given.";


// The status is never picked by hand: it follows from the times, the employee's
// calendar and the policy's hour limits. Leave days come from approved leave.
//   both times ........ Present, or Half-day / Absent when the hours are short
//   one time .......... Incomplete (to be corrected; no deduction)
//   no times .......... Absent
//   marked on duty .... On duty
//
// Attendance marking must never hard-fail just because an employee's
// schedule/Policy setup is incomplete — the figures are zero in that case.
// Late/overtime/early-leave are computed against
// THIS employee's own hours for THIS specific day of the week (weekly_schedule),
// not one shared company Shift — different employees, or the same employee on
// different days, can have completely different hours.
const computeFields = async (
  employeeId: string,
  date: string | Date | undefined,
  checkIn: string | null | undefined,
  checkOut: string | null | undefined,
  onDuty: boolean,
  scope: TenantScope
): Promise<ComputedFields> => {
  const complete = Boolean(checkIn && checkOut);
  const byTimes: AttendanceStatus = onDuty ? "On duty" : complete ? "Present" : checkIn || checkOut ? "Incomplete" : "Absent";
  if (!date) return { status: byTimes, ...NO_FIGURES };

  const employee = await EmployeeModel.findOne({
    _id: employeeId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
  }).lean();
  if (!employee) return { status: byTimes, ...NO_FIGURES };

  const day = toCalendarDate(date as string | Date);
  const holidays = await loadHolidayKeys(scope, day, day);
  // Work on a weekly-off day or a holiday: every hour worked is overtime
  // (previously this returned zero, so off-day work was never paid).
  if (!isWorkingDay(employee, day, holidays)) {
    if (!checkIn && !checkOut && !onDuty) invalid(NOTHING_TO_RECORD);
    const worked = checkIn && checkOut ? durationMinutesWrapping(checkIn, checkOut) : 0;
    return { status: byTimes, ...NO_FIGURES, overtimeHours: Math.round((worked / 60) * 100) / 100 };
  }

  // The policy that was in effect on that date, for the group the employee was
  // in then; a group without rules of its own uses the default ones.
  const of = (groupId: string | null) => ({ adminId: scope.adminId, merchantId: scope.merchantId, groupId });
  const startedBy = (groupId: string | null) =>
    AttendancePolicyModel.findOne({ ...of(groupId), implementedDate: { $lte: day } }).sort({ implementedDate: -1 }).lean();
  const first = (groupId: string | null) => AttendancePolicyModel.findOne(of(groupId)).sort({ implementedDate: 1 }).lean();
  const groupId = groupOn(employee, day);
  // Before a group's own rules began, the default ones were in force.
  const policy =
    (groupId ? await startedBy(groupId) : null) ||
    (await startedBy(null)) ||
    (groupId ? await first(groupId) : null) ||
    (await first(null));

  const workedMinutes = checkIn && checkOut ? durationMinutesWrapping(checkIn, checkOut) : 0;
  let status: AttendanceStatus = byTimes;
  if (!onDuty && policy?.rules?.alwaysPresent) {
    if (checkIn || checkOut) status = "Present";
  } else if (status === "Present") {
    if (workedMinutes < (policy?.rules?.absentBelowHours || 0) * 60) status = "Absent";
    else if (workedMinutes < (policy?.rules?.halfDayBelowHours || 0) * 60) status = "Half-day";
  }

  // The schedule that was in effect on that date, not today's.
  const daySchedule = scheduledDay(employee, day);
  if (!daySchedule || !daySchedule.start || !daySchedule.end) return { status, ...NO_FIGURES };

  const scheduledMinutes = durationMinutesWrapping(daySchedule.start, daySchedule.end);
  const overtimeHours = Math.round((Math.max(0, workedMinutes - scheduledMinutes) / 60) * 100) / 100;

  if (policy?.rules?.alwaysPresent || onDuty) {
    return { status, overtimeHours, lateMinutes: 0, earlyLeaveMinutes: 0 };
  }

  const lateGrace = policy?.rules?.lateGraceMinutes || 0;
  const earlyGrace = policy?.rules?.earlyGraceMinutes || 0;
  // On a shift that runs past midnight, 00:30 is after a 22:00 start, not
  // twenty-one hours before it.
  const overnight = parseHHMM(daySchedule.end) < parseHHMM(daySchedule.start);
  const minutesAfter = (time: string, mark: string): number => {
    const diff = parseHHMM(time) - parseHHMM(mark);
    if (!overnight) return diff;
    if (diff < -12 * 60) return diff + 24 * 60;
    return diff > 12 * 60 ? diff - 24 * 60 : diff;
  };
  const lateMinutes = checkIn ? Math.max(0, minutesAfter(checkIn, daySchedule.start) - lateGrace) : 0;
  const earlyLeaveMinutes = checkOut ? Math.max(0, -minutesAfter(checkOut, daySchedule.end) - earlyGrace) : 0;

  return { status, overtimeHours, lateMinutes, earlyLeaveMinutes };
};

/**
 * Guards for a manual attendance mark (HR audit Phase 3):
 *  - no future dates, nothing before the employee's joining date;
 *  - an inactive (exited) employee only up to their last working day;
 *  - a day written by an approved leave can't be overwritten — cancel the
 *    leave instead;
 *  - check-out before check-in is only an overnight shift when the shift is
 *    a Night shift or the scheduled hours themselves cross midnight —
 *    otherwise it's a typo that used to turn into ~20 hours of overtime.
 */
const CLOCK_TIME = /^([01]?\d|2[0-3]):[0-5]\d$/;
const checkClockTimes = (...times: unknown[]): void => {
  if (times.some((t) => t && !CLOCK_TIME.test(String(t)))) invalid("Enter times as HH:MM.");
};

const checkNotes = (notes: unknown): void => {
  if (String(notes ?? "").length > 1000) invalid("Notes can be up to 1000 characters.");
};

const checkShift = (shiftType: unknown): void => {
  if (shiftType && !["Day", "Night", "Flexible"].includes(String(shiftType))) invalid("Choose a shift from the list.");
};

const validateMark = async (
  employeeId: string,
  date: Date,
  checkIn: string | null | undefined,
  checkOut: string | null | undefined,
  shiftType: AttendanceShiftType | null | undefined,
  scope: TenantScope
): Promise<AttendanceErrorCode> => {
  checkClockTimes(checkIn, checkOut);
  const employee = await EmployeeModel.findOne({
    _id: employeeId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
  }).lean();
  if (!employee) return "invalid_employee";
  if (Number.isNaN(date.getTime())) return "invalid_time";
  if (date > todayCalendarDate()) return "future_date";
  if (employee.joining_date && date < toCalendarDate(employee.joining_date)) return "before_joining";
  if (INACTIVE_EMPLOYEE_STATUSES.includes(String(employee.status || ""))) {
    const exit = await ExitModel.findOne({
      employeeId,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      status: { $ne: "Cancelled" },
      isDeleted: { $ne: true },
    })
      .sort({ _id: -1 })
      .select("lastWorkingDay")
      .lean();
    if (!exit?.lastWorkingDay || date > toCalendarDate(exit.lastWorkingDay)) return "after_exit";
  }
  const existing = await AttendanceModel.findOne({
    employeeId,
    date,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
  })
    .select("leaveId")
    .lean();
  if (existing?.leaveId) return "leave_day";
  if (await payrollLocked(employee._id, date, scope)) return "payroll_locked";

  if (checkIn && checkOut && parseHHMM(checkOut) < parseHHMM(checkIn)) {
    const day = scheduledDay(employee, date);
    const scheduleCrossesMidnight = Boolean(day?.start && day?.end && parseHHMM(day.end) < parseHHMM(day.start));
    if (shiftType !== "Night" && !scheduleCrossesMidnight) return "invalid_time";
  }
  return "success";
};

// Upserts on {employeeId, date} — marking the same employee+date again
// corrects the existing record instead of creating a duplicate.
const markAttendance = async (
  data: MarkAttendanceInput,
  scope: TenantScope,
  createdBy: string,
  source: MarkSource = null
): Promise<AttendanceResult> => {
  checkNotes(data.notes);
  checkShift(data.shiftType);
  const dateOnly = toCalendarDate(data.date);
  const check = await validateMark(data.employeeId, dateOnly, data.checkIn, data.checkOut, data.shiftType, scope);
  if (check !== "success") return { errorCode: check, result: null };

  // A second single entry for the same employee + day used to silently
  // overwrite the first. Now it's refused unless the caller explicitly asks
  // to replace it (the form confirms with the user first).
  if (!(data as { overwrite?: boolean }).overwrite) {
    const existing = await AttendanceModel.exists({
      employeeId: data.employeeId,
      date: dateOnly,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      isDeleted: { $ne: true },
    });
    if (existing) return { errorCode: "already_marked", result: null };
  }

  const computed = await computeFields(data.employeeId, data.date, data.checkIn, data.checkOut, data.onDuty === true, scope);

  const updated = await AttendanceModel.findOneAndUpdate(
    { employeeId: data.employeeId, date: dateOnly, adminId: scope.adminId, merchantId: scope.merchantId },
    {
      $set: {
        status: computed.status,
        checkIn: data.checkIn || null,
        checkOut: data.checkOut || null,
        shiftType: data.shiftType || null,
        notes: data.notes || null,
        source,
        overtimeHours: computed.overtimeHours,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes,
        lateApproved: Boolean(data.lateApproved),
        earlyApproved: Boolean(data.earlyApproved),
        isDeleted: false,
        adminId: scope.adminId,
        merchantId: scope.merchantId,
        createdBy,
      },
    },
    { returnDocument: "after", upsert: true }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const markAttendanceBulk = async (
  data: BulkMarkInput,
  scope: TenantScope,
  createdBy: string
): Promise<BulkMarkResult> => {
  checkClockTimes(data.checkIn, data.checkOut, ...Object.values(data.employeeTimes || {}).flatMap((t) => [t?.checkIn, t?.checkOut]));
  const span = (toCalendarDate(data.endDate).getTime() - toCalendarDate(data.startDate).getTime()) / 86_400_000;
  if (Number.isNaN(span)) invalid("Choose a date.");
  if (span < 0) invalid("The end date cannot be before the start date.");
  if (span > 366) invalid("Choose a range of one year or less.");

  const dates: string[] = [];
  let cursor = moment.utc(toCalendarDate(data.startDate));
  const last = moment.utc(toCalendarDate(data.endDate));
  while (cursor.isSameOrBefore(last)) {
    dates.push(cursor.format("YYYY-MM-DD"));
    cursor = cursor.add(1, "day");
  }

  const results: attendanceDto[] = [];
  const skipped = { alreadyMarked: 0, offDay: 0, other: 0 };
  const holidays = dates.length
    ? await loadHolidayKeys(scope, toCalendarDate(dates[0]), toCalendarDate(dates[dates.length - 1]))
    : new Set<string>();
  for (const employeeId of data.employeeIds) {
    const times = data.employeeTimes?.[employeeId];
    const checkIn = times?.checkIn ?? data.checkIn ?? null;
    const checkOut = times?.checkOut ?? data.checkOut ?? null;
    const employee = await EmployeeModel.findOne({
      _id: employeeId,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      isDeleted: { $ne: true },
    })
      .select("weekly_schedule weeklyScheduleHistory")
      .lean();
    if (!employee) {
      skipped.other += dates.length;
      continue;
    }

    for (const date of dates) {
      // Weekly-offs and holidays are skipped (they used to be overwritten
      // with the bulk status); days that fail validation — future, before
      // joining, after exit, approved-leave days — are skipped, not errors.
      if (!isWorkingDay(employee, toCalendarDate(date), holidays)) {
        skipped.offDay += 1;
        continue;
      }
      const outcome = await markAttendance(
        { employeeId, date, onDuty: data.onDuty, checkIn, checkOut, shiftType: data.shiftType || null },
        scope,
        createdBy
      );
      if (outcome.result) results.push(outcome.result);
      else if (outcome.errorCode === "already_marked") skipped.alreadyMarked += 1;
      else skipped.other += 1;
    }
  }

  return { records: results, skipped };
};

interface ListFilters {
  employeeId?: string;
  startDate?: string;
  endDate?: string;
  month?: string;
  year?: string;
  status?: string;
  search?: string;
}

const buildDateRangeQuery = (listFilters: ListFilters): Record<string, unknown> => {
  if (listFilters.startDate && listFilters.endDate) {
    return {
      date: {
        $gte: calendarDayBounds(listFilters.startDate).$gte,
        $lte: calendarDayBounds(listFilters.endDate).$lte,
      },
    };
  }
  if (listFilters.month && listFilters.year) {
    const monthStart = moment.utc(`${listFilters.year}-${listFilters.month}-01`, "YYYY-MM-DD").startOf("month").toDate();
    const monthEnd = moment.utc(`${listFilters.year}-${listFilters.month}-01`, "YYYY-MM-DD").endOf("month").toDate();
    return { date: { $gte: monthStart, $lte: monthEnd } };
  }
  return {};
};

const getAll = async (
  filter: Record<string, unknown>,
  listFilters: ListFilters,
  page: number,
  limit: number
): Promise<{ totalCount: number; result: attendanceDto[] }> => {
  const query: Record<string, unknown> = {
    ...filter,
    ...buildDateRangeQuery(listFilters),
    isDeleted: { $ne: true },
  };
  if (listFilters.employeeId) {
    query.employeeId = listFilters.employeeId;
  }
  if (listFilters.status) {
    query.status = listFilters.status;
  }
  if (listFilters.search) {
    const matches = await EmployeeModel.find(
      { ...filter, ...buildPersonSearchCondition(listFilters.search, ["first_name", "last_name", "employeeCode"]) },
      "_id"
    ).lean();
    query.employeeId = { $in: matches.map((e) => e._id) };
  }

  const startIndex = (page - 1) * limit;
  // Counting a million attendance rows is the slow part of a list page; the
  // count only moves when something is saved (which also drops it), so it is
  // kept briefly. Name searches (a long id list) are always counted fresh.
  const countOf = () => AttendanceModel.countDocuments(query);
  const [data, count] = await Promise.all([
    AttendanceModel.find(query)
      .populate("employeeId", "first_name last_name employeeCode")
      .skip(startIndex)
      .limit(limit)
      .sort({ date: -1 })
      .lean(),
    listFilters.search ? countOf() : getOrSet(buildCacheKey("attendance:count", query), 60, countOf),
  ]);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

interface TodayStats {
  presentToday: number;
  absentToday: number;
  onLeaveToday: number;
}

// Tenant-wide "today" counts, independent of pagination/search — used for
// the list page's stat cards.
const getTodayStats = async (filter: Record<string, unknown>): Promise<TodayStats> => {
  // The company's own day, not the server's clock (Reports use the same).
  const { $gte: todayStart, $lte: todayEnd } = calendarDayBounds(await tenantToday(filter));
  const base = { ...filter, isDeleted: { $ne: true }, date: { $gte: todayStart, $lte: todayEnd } };

  const [presentToday, absentToday, onLeaveToday] = await Promise.all([
    AttendanceModel.countDocuments({ ...base, status: { $in: ["Present", "Half-day", "On duty", "Incomplete"] } }),
    AttendanceModel.countDocuments({ ...base, status: "Absent" }),
    AttendanceModel.countDocuments({ ...base, status: "Leave" }),
  ]);

  return { presentToday, absentToday, onLeaveToday };
};

const getSummary = async (
  employeeId: string,
  month: string,
  year: string,
  filter: Record<string, unknown>
): Promise<Record<string, number>> => {
  const monthStart = moment.utc(`${year}-${month}-01`, "YYYY-MM-DD").startOf("month").toDate();
  const monthEnd = moment.utc(`${year}-${month}-01`, "YYYY-MM-DD").endOf("month").toDate();

  const records = await AttendanceModel.find({
    ...filter,
    employeeId,
    date: { $gte: monthStart, $lte: monthEnd },
    isDeleted: { $ne: true },
  }).lean();

  const summary: Record<string, number> = { Present: 0, Absent: 0, Leave: 0, Holiday: 0, "Half-day": 0, "On duty": 0, Incomplete: 0 };
  records.forEach((record) => {
    if (record.status && summary[record.status] !== undefined) {
      summary[record.status] += 1;
    }
  });

  return summary;
};

const get = async (id: string, filter: Record<string, unknown>): Promise<attendanceDto | null> => {
  const data = await AttendanceModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .populate("employeeId", "first_name last_name employeeCode")
    .lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<MarkAttendanceInput>,
  filter: Record<string, unknown>,
  scope: TenantScope
): Promise<AttendanceResult> => {
  const existing = await AttendanceModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .select("employeeId checkIn checkOut date leaveId shiftType status")
    .lean();
  if (!existing) {
    return { errorCode: "not_found", result: null };
  }
  // A day written by an approved leave is owned by that leave.
  if (existing.leaveId) return { errorCode: "leave_day", result: null };
  if (existing.date && (await payrollLocked(existing.employeeId, existing.date, scope))) {
    return { errorCode: "payroll_locked", result: null };
  }
  // Moving the record to another day gets the same checks as marking that
  // day (joining / exit / future / leave / payroll lock), and can't land on
  // a day that already has a record (that used to fail with a raw
  // duplicate-key error).
  if (data.date && existing.date && toCalendarDate(data.date).getTime() !== toCalendarDate(existing.date).getTime()) {
    const newDate = toCalendarDate(data.date);
    const check = await validateMark(
      String(existing.employeeId),
      newDate,
      data.checkIn ?? existing.checkIn,
      data.checkOut ?? existing.checkOut,
      data.shiftType ?? existing.shiftType,
      scope
    );
    if (check !== "success") return { errorCode: check, result: null };
    const taken = await AttendanceModel.exists({
      _id: { $ne: id },
      employeeId: existing.employeeId,
      date: newDate,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
    });
    if (taken) return { errorCode: "already_marked", result: null };
  }

  checkClockTimes(data.checkIn, data.checkOut);
  checkNotes(data.notes);
  checkShift(data.shiftType);
  const employeeId = existing.employeeId ? String(existing.employeeId) : "";
  const checkIn = data.checkIn !== undefined ? data.checkIn : existing.checkIn;
  const checkOut = data.checkOut !== undefined ? data.checkOut : existing.checkOut;
  const date = data.date ?? existing.date ?? undefined;
  if (data.date && toCalendarDate(data.date) > todayCalendarDate()) return { errorCode: "future_date", result: null };
  if (checkIn && checkOut && parseHHMM(checkOut) < parseHHMM(checkIn)) {
    const employee = await EmployeeModel.findOne({ _id: employeeId }).select("weekly_schedule weeklyScheduleHistory").lean();
    const day = employee && date ? scheduledDay(employee, toCalendarDate(date)) : undefined;
    const crosses = Boolean(day?.start && day?.end && parseHHMM(day.end) < parseHHMM(day.start));
    if ((data.shiftType ?? existing.shiftType) !== "Night" && !crosses) return { errorCode: "invalid_time", result: null };
  }
  const wasOnDuty = existing.status === "On duty";
  const onDuty = data.onDuty ?? wasOnDuty;
  // The status is worked out again only when what it rests on changes, so a
  // note or a manager's approval does not re-judge an old record.
  const changed =
    (checkIn || null) !== (existing.checkIn || null) ||
    (checkOut || null) !== (existing.checkOut || null) ||
    onDuty !== wasOnDuty ||
    Boolean(data.date && existing.date && toCalendarDate(data.date).getTime() !== toCalendarDate(existing.date).getTime());
  const computed = await computeFields(employeeId, date, checkIn, checkOut, onDuty, scope);

  const updated = await AttendanceModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    {
      $set: {
        // Allow-list: employeeId / tenant fields / isDeleted can't be
        // reassigned through an attendance edit.
        ...pickAllowed(data, ["checkIn", "checkOut", "shiftType", "notes", "lateApproved", "earlyApproved"] as const),
        // Times corrected by a person are no longer the machine's.
        ...(changed ? { source: null } : {}),
        ...(data.date ? { date: toCalendarDate(data.date) } : {}),
        ...(changed ? { status: computed.status } : {}),
        overtimeHours: computed.overtimeHours,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes,
      },
    },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

/**
 * Soft-delete. Refused for a day owned by an approved leave (deleting it
 * turned a paid leave into an "absent" day for payroll — cancel the leave
 * instead) and for a month already used by a submitted/paid payroll run.
 */
const deleteByID = async (
  id: string,
  filter: Record<string, unknown>
): Promise<"success" | "not_found" | "leave_day" | "payroll_locked"> => {
  const existing = await AttendanceModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .select("employeeId date leaveId adminId merchantId")
    .lean();
  if (!existing) return "not_found";
  if (existing.leaveId) return "leave_day";
  if (existing.date && (await payrollLocked(existing.employeeId, existing.date, existing))) return "payroll_locked";
  const result = await AttendanceModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: { isDeleted: true } },
    { returnDocument: "after" }
  ).select("_id").lean();
  return result ? "success" : "not_found";
};

export { validateMark, markAttendance, markAttendanceBulk, getAll, getSummary, getTodayStats, get, update, deleteByID };
