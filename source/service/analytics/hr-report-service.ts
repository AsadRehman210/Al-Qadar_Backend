import mongoose from "mongoose";
import { EmployeeModel } from "../../model/employee/employee-model";
import { AttendanceModel } from "../../model/attendance/attendance-model";
import { DepartmentModel } from "../../model/department/department-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { HolidayModel } from "../../model/holiday/holiday-model";
import { ExitModel } from "../../model/offboarding/exit-model";
import { LeaveModel } from "../../model/leave/leave-model";
import { LeaveTypeModel } from "../../model/leave/leave-type-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import { tenantToday } from "../../utility/helper/tenant-books";
import { toCalendarDate } from "../../utility/helper/date-only";
import { invalid, validateDateRange } from "../../utility/helper/input-guard";
import { buildSearchCondition } from "../../utility/helper/list-query";
import { buildCacheKey, getOrSetShared } from "../../utility/helper/cache";
import { isWorkingDay, dateKey } from "../attendance/work-calendar";

/**
 * Shared ground rules for every HR figure:
 *  - "employed" on a day = joined on or before it and not yet gone;
 *  - the day a leaver went is the last working day of their completed exit
 *    (Offboarding), else the date on their record;
 *  - "today" is the company's own calendar day;
 *  - a day only counts as a working day if the employee's schedule says so
 *    and it isn't a company holiday (the same rule leave and payroll use).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const EMPLOYED_STATUSES = ["active", "probation"];
const EXIT_STATUSES = ["resigned", "retired", "terminated", "absconding", "contract_ended"];

const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;
const day = (v: string | Date): Date => toCalendarDate(v);

/** Today on the company's calendar as a UTC-midnight Date. */
export const companyToday = async (filter: Record<string, unknown>): Promise<Date> => day(await tenantToday(filter));

export const holidayKeysFor = async (filter: Record<string, unknown>, from: Date, to: Date): Promise<Set<string>> => {
  const holidays = await HolidayModel.find({ ...filter, isDeleted: { $ne: true } }).select("date recurring").lean();
  const keys = new Set<string>();
  const fromKey = dateKey(from);
  const toKey = dateKey(to);
  for (const h of holidays) {
    if (!h.date) continue;
    const d = day(h.date);
    if (h.recurring) {
      const md = dateKey(d).slice(5);
      for (let y = from.getUTCFullYear(); y <= to.getUTCFullYear(); y += 1) {
        const k = `${y}-${md}`;
        if (k >= fromKey && k <= toKey) keys.add(k);
      }
    } else {
      const k = dateKey(d);
      if (k >= fromKey && k <= toKey) keys.add(k);
    }
  }
  return keys;
};

export interface ExitInfo {
  date: Date | null;
  type: string;
}

/** Leaving day and reason for every employee who has left. */
export const exitInfoFor = async (filter: Record<string, unknown>, employees: { _id: unknown; status?: string | null; resignation_date?: Date | null; retirement_date?: Date | null; termination_date?: Date | null; last_seen_date?: Date | null; updatedAt?: Date | null }[]): Promise<Map<string, ExitInfo>> => {
  const leavers = employees.filter((e) => EXIT_STATUSES.includes(String(e.status)));
  const map = new Map<string, ExitInfo>();
  if (!leavers.length) return map;
  const exits = await ExitModel.find({
    ...filter,
    isDeleted: { $ne: true },
    status: "Completed",
    employeeId: { $in: leavers.map((e) => e._id) },
  } as any)
    .select("employeeId lastWorkingDay exitType updatedAt")
    .sort({ updatedAt: 1 })
    .lean();
  const exitByEmployee = new Map(exits.map((x) => [String(x.employeeId), x]));
  for (const e of leavers) {
    const x = exitByEmployee.get(String(e._id));
    const fallback = e.termination_date || e.resignation_date || e.retirement_date || e.last_seen_date || e.updatedAt || null;
    map.set(String(e._id), {
      date: x?.lastWorkingDay ? day(x.lastWorkingDay) : fallback ? day(fallback) : null,
      type: String(e.status),
    });
  }
  return map;
};

/** Employed on this calendar day (joined on/before it, not yet gone). */
export const employedOn = (
  e: { _id: unknown; status?: string | null; joining_date?: Date | null },
  d: Date,
  exits: Map<string, ExitInfo>
): boolean => {
  if (e.joining_date && day(e.joining_date).getTime() > d.getTime()) return false;
  if (EMPLOYED_STATUSES.includes(String(e.status))) return true;
  const x = exits.get(String(e._id));
  // Gone after their last working day.
  return !!x?.date && x.date.getTime() >= d.getTime();
};

const EMPLOYEE_FIELDS =
  "employeeCode first_name last_name status joining_date departmentId designationId gender employment_type weekly_schedule weeklyScheduleHistory resignation_date retirement_date termination_date last_seen_date updatedAt";

// A company's people change rarely but are read by every HR report; the list is
// kept for a minute (and dropped on any write for that tenant), as a shared
// read-only array.
export const loadEmployees = async (filter: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const rows = await getOrSetShared(buildCacheKey("hr-report:employees", filter, JSON.stringify(extra, (_k, v) => (v instanceof RegExp ? `re:${v.source}/${v.flags}` : v))), 240, () =>
    EmployeeModel.find({ ...filter, isDeleted: { $ne: true }, ...extra }).select(EMPLOYEE_FIELDS).sort({ first_name: 1, last_name: 1 }).lean()
  );
  return [...rows];
};

const nameOf = (e: { first_name?: string | null; last_name?: string | null }) => `${e.first_name || ""} ${e.last_name || ""}`.trim() || "—";

const departmentNames = async (ids: unknown[]): Promise<Map<string, string>> => {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  if (!list.length) return new Map();
  const rows = await DepartmentModel.find({ _id: { $in: list } }, { name: 1 }).lean();
  return new Map(rows.map((d) => [String(d._id), d.name || "—"]));
};

const designationTitles = async (ids: unknown[]): Promise<Map<string, string>> => {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  if (!list.length) return new Map();
  const rows = await DesignationModel.find({ _id: { $in: list } }, { title: 1 }).lean();
  return new Map(rows.map((d) => [String(d._id), d.title || "—"]));
};

const eachDay = (from: Date, to: Date): Date[] => {
  const out: Date[] = [];
  for (let t = from.getTime(); t <= to.getTime(); t += DAY_MS) out.push(new Date(t));
  return out;
};

/** Validated range (defaults: this month so far), at most `maxDays` long. */
const resolveRange = async (filter: Record<string, unknown>, fromDate?: string, toDate?: string, maxDays = 366) => {
  const range = validateDateRange(fromDate, toDate);
  const today = await companyToday(filter);
  const to = range.toDate ? day(range.toDate) : today;
  const from = range.fromDate ? day(range.fromDate) : new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
  if (from > to) invalid("From date can't be after To date.");
  if ((to.getTime() - from.getTime()) / DAY_MS + 1 > maxDays) invalid(`The period can be at most ${maxDays} days.`);
  return { from, to, today };
};

const departmentFilter = (departmentId?: string): Record<string, unknown> => {
  if (!departmentId) return {};
  if (!mongoose.Types.ObjectId.isValid(departmentId)) invalid("Invalid department.");
  return { departmentId: new mongoose.Types.ObjectId(departmentId) };
};

const paginate = <T>(rows: T[], page: number, limit: number): T[] =>
  limit === 0 ? rows : rows.slice((page - 1) * limit, (page - 1) * limit + limit);

// ---------------------------------------------------------------------------
// Attendance register — per employee for a period: working days, present,
// half day, absent, leave (paid / unpaid), not marked, late, early, overtime.
// ---------------------------------------------------------------------------

export interface RegisterOptions {
  fromDate?: string;
  toDate?: string;
  departmentId?: string;
  search?: string;
  page: number;
  limit: number;
}

// Totals for a whole company take a few seconds to build at tens of thousands
// of people. They are served instantly from the last computation and rebuilt in
// the background once older than the TTL (rows for the page are always fresh).
const totalsStore = new Map<string, { v: Record<string, number>; t: number; run?: Promise<void> }>();
const swrTotals = async (key: string, ttlMs: number, fn: () => Promise<Record<string, number>>) => {
  const hit = totalsStore.get(key);
  if (hit) {
    if (Date.now() - hit.t > ttlMs && !hit.run) {
      hit.run = fn()
        .then((v) => {
          hit.v = v;
          hit.t = Date.now();
        })
        .catch(() => undefined)
        .finally(() => {
          hit.run = undefined;
        });
    }
    return hit.v;
  }
  const v = await fn();
  if (totalsStore.size >= 500) totalsStore.delete(totalsStore.keys().next().value as string);
  totalsStore.set(key, { v, t: Date.now() });
  return v;
};

const REGISTER_KEYS = ["workingDays", "present", "halfDay", "absent", "leavePaid", "leaveUnpaid", "notMarked", "lateCount", "lateMinutes", "earlyMinutes", "overtimeHours"] as const;

export const getAttendanceRegister = async (filter: Record<string, unknown>, options: RegisterOptions) => {
  const { from, to, today } = await resolveRange(filter, options.fromDate, options.toDate, 92);
  const searchCond = options.search?.trim() ? buildSearchCondition(options.search, ["first_name", "last_name", "employeeCode"]) : {};
  const employees = await loadEmployees(filter, { ...departmentFilter(options.departmentId), ...searchCond });
  const exits = await exitInfoFor(filter, employees);
  // Days that can be judged: up to today (nothing is "not marked" in the future).
  const lastJudged = to.getTime() < today.getTime() ? to : today;
  const holidays = await holidayKeysFor(filter, from, to);
  const days = eachDay(from, to);
  const inRange = employees.filter((e) => days.some((d) => employedOn(e, d, exits)));

  // One group of employees at a time: their records are read, turned into rows,
  // and (for the totals) dropped again — memory stays flat however many people.
  const buildRows = async (group: typeof inRange) => {
    const records = await AttendanceModel.find({
      ...toAggregateFilter(filter),
      isDeleted: { $ne: true },
      employeeId: { $in: group.map((e) => e._id) },
      date: { $gte: from, $lte: new Date(to.getTime() + DAY_MS - 1) },
    })
      .select("employeeId date status leaveId leavePaid lateMinutes earlyLeaveMinutes overtimeHours lateApproved")
      .lean();
    const recByEmployee = new Map<string, Map<string, (typeof records)[number]>>();
    for (const r of records) {
      const k = String(r.employeeId);
      if (!recByEmployee.has(k)) recByEmployee.set(k, new Map());
      recByEmployee.get(k)!.set(dateKey(day(r.date as Date)), r);
    }
    const deptNames = await departmentNames(group.map((e) => e.departmentId));

    return group.map((e) => {
      const recs = recByEmployee.get(String(e._id)) || new Map();
      const row = {
        employeeId: String(e._id),
        employeeCode: e.employeeCode || null,
        employeeName: nameOf(e),
        departmentName: e.departmentId ? deptNames.get(String(e.departmentId)) || "—" : null,
        status: e.status || null,
        daysEmployed: 0,
        workingDays: 0,
        present: 0,
        halfDay: 0,
        absent: 0,
        leavePaid: 0,
        leaveUnpaid: 0,
        holidayOrOff: 0,
        notMarked: 0,
        lateCount: 0,
        lateMinutes: 0,
        earlyMinutes: 0,
        overtimeHours: 0,
      };
      for (const d of days) {
        if (!employedOn(e, d, exits)) continue;
        row.daysEmployed += 1;
        const working = isWorkingDay(e, d, holidays);
        if (working) row.workingDays += 1;
        else row.holidayOrOff += 1;
        const r = recs.get(dateKey(d));
        if (!r) {
          if (working && d.getTime() <= lastJudged.getTime()) row.notMarked += 1;
          continue;
        }
        const leaveDay = (n: number) => (r.leavePaid === false ? (row.leaveUnpaid += n) : (row.leavePaid += n));
        if (["Present", "On duty", "Incomplete"].includes(String(r.status))) row.present += 1;
        else if (r.status === "Absent") row.absent += 1;
        else if (r.status === "Leave") leaveDay(1);
        else if (r.status === "Half-day") {
          row.halfDay += 1;
          if (r.leaveId) leaveDay(0.5);
        }
        if ((Number(r.lateMinutes) || 0) > 0) {
          row.lateCount += 1;
          row.lateMinutes += Number(r.lateMinutes) || 0;
        }
        row.earlyMinutes += Number(r.earlyLeaveMinutes) || 0;
        row.overtimeHours += Number(r.overtimeHours) || 0;
      }
      row.overtimeHours = round2(row.overtimeHours);
      return row;
    });
  };

  // The page asked for: only these people's rows are built.
  const pageEmployees = options.limit === 0 ? inRange : inRange.slice((options.page - 1) * options.limit, (options.page - 1) * options.limit + options.limit);
  const pageRows = await buildRows(pageEmployees);

  // Totals cover everyone but are computed group by group (a few at a time) and
  // kept briefly — flipping pages must not redo them.
  const total = await swrTotals(
    buildCacheKey("hr-report:attendance-register-totals", filter, { from, to, dept: options.departmentId || null, q: options.search?.trim() || null }),
    60_000,
    async () => {
      const sums: Record<string, number> = {};
      const GROUP = 1500;
      const groups: (typeof inRange)[] = [];
      for (let i = 0; i < inRange.length; i += GROUP) groups.push(inRange.slice(i, i + GROUP));
      let next = 0;
      const worker = async () => {
        while (next < groups.length) {
          const g = groups[next++];
          for (const r of await buildRows(g)) for (const k of REGISTER_KEYS) sums[k] = (sums[k] || 0) + (r[k] as number);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      const out: Record<string, number> = {};
      for (const k of REGISTER_KEYS) out[k] = round2(sums[k] || 0);
      return out;
    }
  );
  const attended = (total.present || 0) + (total.halfDay || 0) * 0.5;
  const expected = (total.workingDays || 0) - (total.leavePaid || 0) - (total.leaveUnpaid || 0);

  return {
    totalCount: inRange.length,
    result: pageRows,
    summary: {
      fromDate: dateKey(from),
      toDate: dateKey(to),
      employees: inRange.length,
      ...total,
      // Share of the days people were due at work (working days less leave) that they were there.
      attendanceRate: expected > 0 ? round2((attended / expected) * 100) : null,
    },
  };
};

// ---------------------------------------------------------------------------
// Turnover — headcount at the start and end of a period, who joined and who
// left (and why), and the attrition rate.
// ---------------------------------------------------------------------------

export interface TurnoverOptions {
  fromDate?: string;
  toDate?: string;
  departmentId?: string;
}

export const getTurnover = async (filter: Record<string, unknown>, options: TurnoverOptions) => {
  const range = validateDateRange(options.fromDate, options.toDate);
  const today = await companyToday(filter);
  const to = range.toDate ? day(range.toDate) : today;
  const from = range.fromDate ? day(range.fromDate) : new Date(Date.UTC(to.getUTCFullYear(), 0, 1));
  if (from > to) invalid("From date can't be after To date.");

  const employees = await loadEmployees(filter, departmentFilter(options.departmentId));
  const exits = await exitInfoFor(filter, employees);
  const dayBefore = new Date(from.getTime() - DAY_MS);

  const opening = employees.filter((e) => employedOn(e, dayBefore, exits));
  const closing = employees.filter((e) => employedOn(e, to, exits));
  const joiners = employees.filter((e) => e.joining_date && day(e.joining_date) >= from && day(e.joining_date) <= to);
  const leavers = employees.filter((e) => {
    const x = exits.get(String(e._id));
    return x?.date && x.date >= from && x.date <= to;
  });

  const deptNames = await departmentNames(employees.map((e) => e.departmentId));
  const titles = await designationTitles([...joiners, ...leavers].map((e) => e.designationId));
  const person = (e: (typeof employees)[number]) => ({
    employeeId: String(e._id),
    employeeCode: e.employeeCode || null,
    employeeName: nameOf(e),
    departmentName: e.departmentId ? deptNames.get(String(e.departmentId)) || "—" : null,
    designation: e.designationId ? titles.get(String(e.designationId)) || "—" : null,
    joiningDate: e.joining_date ? dateKey(day(e.joining_date)) : null,
    exitDate: exits.get(String(e._id))?.date ? dateKey(exits.get(String(e._id))!.date!) : null,
    exitType: exits.get(String(e._id))?.type || null,
    status: e.status || null,
  });

  const avgHeadcount = (opening.length + closing.length) / 2;
  const byReason = new Map<string, number>();
  for (const e of leavers) {
    const t = exits.get(String(e._id))?.type || "unknown";
    byReason.set(t, (byReason.get(t) || 0) + 1);
  }
  const byDepartment = new Map<string, { opening: number; joined: number; left: number; closing: number }>();
  const bump = (e: (typeof employees)[number], k: "opening" | "joined" | "left" | "closing") => {
    const id = e.departmentId ? String(e.departmentId) : "none";
    if (!byDepartment.has(id)) byDepartment.set(id, { opening: 0, joined: 0, left: 0, closing: 0 });
    byDepartment.get(id)![k] += 1;
  };
  opening.forEach((e) => bump(e, "opening"));
  joiners.forEach((e) => bump(e, "joined"));
  leavers.forEach((e) => bump(e, "left"));
  closing.forEach((e) => bump(e, "closing"));

  return {
    fromDate: dateKey(from),
    toDate: dateKey(to),
    openingHeadcount: opening.length,
    joined: joiners.length,
    left: leavers.length,
    closingHeadcount: closing.length,
    averageHeadcount: round2(avgHeadcount),
    // Leavers in the period / average headcount.
    attritionRate: avgHeadcount > 0 ? round2((leavers.length / avgHeadcount) * 100) : null,
    byReason: [...byReason.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    byDepartment: [...byDepartment.entries()]
      .map(([id, v]) => ({
        departmentId: id === "none" ? null : id,
        departmentName: id === "none" ? null : deptNames.get(id) || "—",
        ...v,
        attritionRate: (v.opening + v.closing) / 2 > 0 ? round2((v.left / ((v.opening + v.closing) / 2)) * 100) : null,
      }))
      .sort((a, b) => b.closing - a.closing),
    joiners: joiners.map(person).sort((a, b) => String(a.joiningDate).localeCompare(String(b.joiningDate))),
    leavers: leavers.map(person).sort((a, b) => String(a.exitDate).localeCompare(String(b.exitDate))),
  };
};

// ---------------------------------------------------------------------------
// Leave taken — days of approved leave that fell in a period, read off the
// attendance rows approval writes (one per working day; a half-day leave
// counts 0.5), by type, by department and per employee.
// ---------------------------------------------------------------------------

export interface LeaveReportOptions {
  fromDate?: string;
  toDate?: string;
  departmentId?: string;
  page: number;
  limit: number;
}

export const getLeaveReport = async (filter: Record<string, unknown>, options: LeaveReportOptions) => {
  const { from, to } = await resolveRange(filter, options.fromDate, options.toDate, 366);
  const deptFilter = departmentFilter(options.departmentId);
  const employeeIds = options.departmentId
    ? (await EmployeeModel.find({ ...filter, ...deptFilter }).select("_id").lean()).map((e) => e._id)
    : null;

  const rows = await AttendanceModel.find({
    ...toAggregateFilter(filter),
    isDeleted: { $ne: true },
    leaveId: { $ne: null },
    status: { $in: ["Leave", "Half-day"] },
    date: { $gte: from, $lte: new Date(to.getTime() + DAY_MS - 1) },
    ...(employeeIds ? { employeeId: { $in: employeeIds } } : {}),
  })
    .select("employeeId leaveId status leavePaid")
    .lean();

  const leaves = await LeaveModel.find({ _id: { $in: [...new Set(rows.map((r) => String(r.leaveId)))] } })
    .select("leaveTypeId status")
    .lean();
  const leaveById = new Map(leaves.map((l) => [String(l._id), l]));
  const types = await LeaveTypeModel.find({ _id: { $in: [...new Set(leaves.map((l) => String(l.leaveTypeId)))] } })
    .select("name paid")
    .lean();
  const typeById = new Map(types.map((t) => [String(t._id), t]));
  const employees = await EmployeeModel.find({ _id: { $in: [...new Set(rows.map((r) => String(r.employeeId)))] } })
    .select("employeeCode first_name last_name departmentId")
    .lean();
  const employeeById = new Map(employees.map((e) => [String(e._id), e]));
  const deptNames = await departmentNames(employees.map((e) => e.departmentId));

  const byType = new Map<string, { name: string; days: number; paidDays: number; unpaidDays: number; employees: Set<string> }>();
  const byDept = new Map<string, { days: number; paidDays: number; unpaidDays: number; employees: Set<string> }>();
  const byEmployee = new Map<string, { days: number; paidDays: number; unpaidDays: number; byType: Record<string, number> }>();

  for (const r of rows) {
    const leave = leaveById.get(String(r.leaveId));
    // A leave that was cancelled after approval leaves no days behind.
    if (leave && leave.status && leave.status !== "Approved") continue;
    const typeId = leave?.leaveTypeId ? String(leave.leaveTypeId) : "unknown";
    const typeName = typeById.get(typeId)?.name || "—";
    const n = r.status === "Half-day" ? 0.5 : 1;
    const paid = r.leavePaid !== false;
    const emp = employeeById.get(String(r.employeeId));
    const deptId = emp?.departmentId ? String(emp.departmentId) : "none";

    if (!byType.has(typeId)) byType.set(typeId, { name: typeName, days: 0, paidDays: 0, unpaidDays: 0, employees: new Set() });
    const ty = byType.get(typeId)!;
    ty.days += n;
    if (paid) ty.paidDays += n;
    else ty.unpaidDays += n;
    ty.employees.add(String(r.employeeId));

    if (!byDept.has(deptId)) byDept.set(deptId, { days: 0, paidDays: 0, unpaidDays: 0, employees: new Set() });
    const de = byDept.get(deptId)!;
    de.days += n;
    if (paid) de.paidDays += n;
    else de.unpaidDays += n;
    de.employees.add(String(r.employeeId));

    const ek = String(r.employeeId);
    if (!byEmployee.has(ek)) byEmployee.set(ek, { days: 0, paidDays: 0, unpaidDays: 0, byType: {} });
    const em = byEmployee.get(ek)!;
    em.days += n;
    if (paid) em.paidDays += n;
    else em.unpaidDays += n;
    em.byType[typeName] = (em.byType[typeName] || 0) + n;
  }

  const employeeRows = [...byEmployee.entries()]
    .map(([id, v]) => {
      const e = employeeById.get(id);
      return {
        employeeId: id,
        employeeCode: e?.employeeCode || null,
        employeeName: e ? nameOf(e) : "—",
        departmentName: e?.departmentId ? deptNames.get(String(e.departmentId)) || "—" : null,
        days: v.days,
        paidDays: v.paidDays,
        unpaidDays: v.unpaidDays,
        byType: Object.entries(v.byType).map(([type, days]) => ({ type, days })),
      };
    })
    .sort((a, b) => b.days - a.days);

  return {
    totalCount: employeeRows.length,
    result: paginate(employeeRows, options.page, options.limit),
    summary: {
      fromDate: dateKey(from),
      toDate: dateKey(to),
      totalDays: rows.length ? employeeRows.reduce((s, r) => s + r.days, 0) : 0,
      paidDays: employeeRows.reduce((s, r) => s + r.paidDays, 0),
      unpaidDays: employeeRows.reduce((s, r) => s + r.unpaidDays, 0),
      employees: employeeRows.length,
      byType: [...byType.values()]
        .map((v) => ({ type: v.name, days: v.days, paidDays: v.paidDays, unpaidDays: v.unpaidDays, employees: v.employees.size }))
        .sort((a, b) => b.days - a.days),
      byDepartment: [...byDept.entries()]
        .map(([id, v]) => ({
          departmentId: id === "none" ? null : id,
          departmentName: id === "none" ? null : deptNames.get(id) || "—",
          days: v.days,
          paidDays: v.paidDays,
          unpaidDays: v.unpaidDays,
          employees: v.employees.size,
        }))
        .sort((a, b) => b.days - a.days),
    },
  };
};

/** Start-up / periodic warm-up: this month's register totals for every company. */
export const warmAttendanceRegisters = async (): Promise<void> => {
  const tenants = await EmployeeModel.aggregate([{ $group: { _id: { a: "$adminId", m: "$merchantId" } } }]);
  for (const t of tenants) {
    const scope = { adminId: t._id.a ?? null, merchantId: t._id.m ?? null };
    await getAttendanceRegister(scope, { page: 1, limit: 1 } as RegisterOptions).catch(() => undefined);
    // Also the dashboard's HR cards for today, so the first visit is instant.
    const { getAttendanceTrend } = require("./hr-analytics-service");
    await getAttendanceTrend(scope).catch(() => undefined);
  }
};
