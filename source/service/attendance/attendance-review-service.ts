import { AttendanceModel } from "../../model/attendance/attendance-model";
import { AttendanceRequestModel } from "../../model/attendance/attendance-request-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { LeaveModel } from "../../model/leave/leave-model";
import { ExitModel } from "../../model/offboarding/exit-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { toCalendarDate, todayCalendarDate } from "../../utility/helper/date-only";
import { invalid } from "../../utility/helper/input-guard";
import { loadPolicies, policyPicker } from "../payroll/payroll-run-calculation";
import { dateKey, eachDay, isWorkingDay, loadHolidayKeys } from "./work-calendar";

interface ReviewRow {
  employeeId: string;
  employeeName: string;
  employeeCode: string | null;
  incomplete: { id: string; date: string }[];
  noRecord: string[];
  absent: { id: string; date: string }[];
  pendingRequests: string[];
  pendingLeaves: { id: string; from: string; to: string }[];
}

const DAY_MS = 86400000;
const GONE = ["terminated", "resigned", "retired", "absconding", "contract_ended"];

/**
 * What HR should look at before running a month's salary. Only days that are
 * over are judged: today's attendance may still be coming in.
 */
const getReview = async (month: string, scope: TenantScope) => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) invalid("Choose a month.");
  const tenant = { adminId: scope.adminId ?? null, merchantId: scope.merchantId ?? null };
  const [y, m] = month.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const last = new Date(Date.UTC(y, m, 1) - DAY_MS);
  const yesterday = new Date(todayCalendarDate().getTime() - DAY_MS);
  const through = last < yesterday ? last : yesterday;
  const inMonth = { $gte: first, $lte: last };

  const [employees, records, requests, leaves, exits, holidays, policies] = await Promise.all([
    EmployeeModel.find({ ...tenant, isDeleted: { $ne: true } })
      .select("first_name last_name employeeCode status joining_date weekly_schedule weeklyScheduleHistory attendanceGroupHistory")
      .lean(),
    AttendanceModel.find({ ...tenant, date: inMonth, isDeleted: { $ne: true } }).select("employeeId date status").lean(),
    AttendanceRequestModel.find({ ...tenant, date: inMonth, status: { $in: ["Pending Manager", "Pending HR"] }, isDeleted: { $ne: true } })
      .select("employeeId date")
      .lean(),
    LeaveModel.find({ ...tenant, status: { $in: ["Pending Manager", "Pending HR"] }, fromDate: { $lte: last }, toDate: { $gte: first }, isDeleted: { $ne: true } })
      .select("employeeId fromDate toDate")
      .lean(),
    ExitModel.find({ ...tenant, status: { $ne: "Cancelled" }, isDeleted: { $ne: true } }).select("employeeId lastWorkingDay").lean(),
    loadHolidayKeys(scope, first, last),
    loadPolicies(last, scope),
  ]);

  const recordsOf = new Map<string, Map<string, { id: string; status?: string | null }>>();
  for (const r of records) {
    const key = String(r.employeeId);
    if (!recordsOf.has(key)) recordsOf.set(key, new Map());
    recordsOf.get(key)!.set(dateKey(toCalendarDate(r.date as Date)), { id: String(r._id), status: r.status });
  }
  const group = <T extends { employeeId?: unknown }>(list: T[]) => {
    const out = new Map<string, T[]>();
    for (const item of list) out.set(String(item.employeeId), [...(out.get(String(item.employeeId)) || []), item]);
    return out;
  };
  const requestsOf = group(requests);
  const leavesOf = group(leaves);
  const exitDayOf = new Map(exits.filter((e) => e.lastWorkingDay).map((e) => [String(e.employeeId), toCalendarDate(e.lastWorkingDay as Date)]));
  const key = (d: Date) => toCalendarDate(d).toISOString().slice(0, 10);

  const rows: ReviewRow[] = [];
  for (const employee of employees) {
    const id = String(employee._id);
    const exit = exitDayOf.get(id);
    if (GONE.includes(String(employee.status || "")) && !exit) continue;
    const joined = employee.joining_date ? toCalendarDate(employee.joining_date) : null;
    const from = joined && joined > first ? joined : first;
    const until = exit && exit < through ? exit : through;
    const mine = recordsOf.get(id);
    const policyOn = policyPicker(policies, employee);

    const incomplete: { id: string; date: string }[] = [];
    const noRecord: string[] = [];
    const absent: { id: string; date: string }[] = [];
    for (const day of from <= until ? eachDay(from, until) : []) {
      if (!isWorkingDay(employee, day, holidays)) continue;
      const record = mine?.get(dateKey(day));
      if (!record) {
        if (!policyOn(day)?.rules?.alwaysPresent) noRecord.push(key(day));
      } else if (record.status === "Incomplete") incomplete.push({ id: record.id, date: key(day) });
      else if (record.status === "Absent") absent.push({ id: record.id, date: key(day) });
    }
    const pendingRequests = (requestsOf.get(id) || []).map((r) => key(r.date));
    const pendingLeaves = (leavesOf.get(id) || []).map((l) => ({ id: String(l._id), from: key(l.fromDate as Date), to: key(l.toDate as Date) }));

    if (incomplete.length || noRecord.length || absent.length || pendingRequests.length || pendingLeaves.length) {
      rows.push({
        employeeId: id,
        employeeName: `${employee.first_name || ""} ${employee.last_name || ""}`.trim(),
        employeeCode: employee.employeeCode || null,
        incomplete,
        noRecord,
        absent,
        pendingRequests,
        pendingLeaves,
      });
    }
  }
  // Those waiting on a decision first, then the most days at stake.
  const waiting = (r: ReviewRow) => r.pendingRequests.length + r.pendingLeaves.length + r.incomplete.length;
  rows.sort((a, b) => waiting(b) - waiting(a) || b.noRecord.length + b.absent.length - (a.noRecord.length + a.absent.length));

  const total = (pick: (r: ReviewRow) => number) => rows.reduce((sum, r) => sum + pick(r), 0);
  return {
    month,
    through: through >= first ? key(through) : null,
    totals: {
      employees: rows.length,
      incomplete: total((r) => r.incomplete.length),
      noRecord: total((r) => r.noRecord.length),
      absent: total((r) => r.absent.length),
      pendingRequests: total((r) => r.pendingRequests.length),
      pendingLeaves: total((r) => r.pendingLeaves.length),
    },
    rows,
  };
};

export { getReview };
