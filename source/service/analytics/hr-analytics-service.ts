import { EmployeeModel } from "../../model/employee/employee-model";
import { AttendanceModel } from "../../model/attendance/attendance-model";
import { DepartmentModel } from "../../model/department/department-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import mongoose from "mongoose";
import { toCalendarDate } from "../../utility/helper/date-only";
import { invalid } from "../../utility/helper/input-guard";
import { isWorkingDay } from "../attendance/work-calendar";
import { companyToday, employedOn, exitInfoFor, holidayKeysFor, loadEmployees } from "./hr-report-service";
import { employeeDto } from "../../utility/dtos/employee/employee-dto";
import { mapDbListToDtoList } from "../../utility/mapper/employee/employee-mapper";
import { getOrSet, sharedCache, buildCacheKey } from "../../utility/helper/cache";

// Dashboard/Reports hit these with the same tenant+params repeatedly —
// short TTL so it's a staleness/perf tradeoff, never a source-of-truth
// change (a stale KPI for at most this long, never wrong-tenant data).
const CACHE_TTL_SECONDS = 30;


export interface HrOverview {
  // Headcount on the day: joined by then and not yet gone (leavers are no
  // longer counted — they used to inflate every breakdown forever).
  totalEmployees: number;
  activeEmployees: number;
  onProbation: number;
  formerEmployees: number;
  attendanceDate: string;
  // Present includes half days, as on the Attendance page.
  presentToday: number;
  absentToday: number;
  onLeaveToday: number;
  halfDayToday: number;
  holidayToday: number;
  // Staff due at work that day (their working day, not a holiday)…
  dueToday: number;
  // …and those on a weekly off / holiday.
  offToday: number;
  notMarkedToday: number;
  byStatus: { status: string; count: number }[];
  byGender: { gender: string; count: number }[];
  byEmploymentType: { type: string; count: number }[];
  byDepartment: { departmentId: string; departmentName: string; count: number }[];
}

export interface HrOverviewOptions {
  date?: string;
  departmentId?: string;
}

const getOverview = async (filter: Record<string, unknown>, options: HrOverviewOptions = {}): Promise<HrOverview> =>
  getOrSet(buildCacheKey("hr-analytics:getOverview", filter, options), CACHE_TTL_SECONDS, () =>
    getOverviewImpl(filter, options)
  );

const deptMatch = (departmentId?: string): Record<string, unknown> => {
  if (!departmentId) return {};
  if (!mongoose.Types.ObjectId.isValid(departmentId)) invalid("Invalid department.");
  return { departmentId: new mongoose.Types.ObjectId(departmentId) };
};

const resolveDay = async (filter: Record<string, unknown>, date?: string): Promise<Date> => {
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) invalid("Date must be YYYY-MM-DD.");
  return date ? toCalendarDate(date) : companyToday(filter);
};

/**
 * Everyone employed on `day`, with whether that day is a working day for
 * them and the attendance row they have for it (if any) — the one pass the
 * overview cards and the "not marked" list both read from.
 */
const dayRoster = async (filter: Record<string, unknown>, d: Date, departmentId?: string) => {
  const employees = await loadEmployees(filter, deptMatch(departmentId));
  const exits = await exitInfoFor(filter, employees);
  const employed = employees.filter((e) => employedOn(e, d, exits));
  const holidays = await holidayKeysFor(filter, d, d);
  const records = await AttendanceModel.find({
    ...toAggregateFilter(filter),
    isDeleted: { $ne: true },
    date: { $gte: d, $lte: new Date(d.getTime() + 24 * 60 * 60 * 1000 - 1) },
  })
    .select("employeeId status -_id")
    .lean();
  // One day's rows are read straight off the date index and matched to people
  // here — far cheaper than shipping a 20k-id $in list to the database.
  const employedIds = new Set(employed.map((e) => String(e._id)));
  const statusByEmployee = new Map(
    records.filter((r) => employedIds.has(String(r.employeeId))).map((r) => [String(r.employeeId), String(r.status)])
  );
  const roster = employed.map((e) => ({
    employee: e,
    working: isWorkingDay(e, d, holidays),
    status: statusByEmployee.get(String(e._id)) || null,
  }));
  return { employees, employed, roster };
};

const countBy = <T>(list: T[], key: (x: T) => string): { key: string; count: number }[] => {
  const m = new Map<string, number>();
  for (const x of list) m.set(key(x), (m.get(key(x)) || 0) + 1);
  return [...m.entries()].map(([k, count]) => ({ key: k, count })).sort((a, b) => b.count - a.count);
};

const getOverviewImpl = async (filter: Record<string, unknown>, options: HrOverviewOptions = {}): Promise<HrOverview> => {
  const d = await resolveDay(filter, options.date);
  const { employees, employed, roster } = await dayRoster(filter, d, options.departmentId);

  const statusCount = (s: string) => roster.filter((r) => r.status === s).length;
  const halfDayToday = statusCount("Half-day");
  const due = roster.filter((r) => r.working);

  const departmentIds = employed.map((e) => e.departmentId).filter(Boolean);
  const departments = await DepartmentModel.find({ _id: { $in: departmentIds } } as any, { name: 1 }).lean();
  const departmentNameById = new Map(departments.map((x) => [String(x._id), x.name || "—"]));

  return {
    totalEmployees: employed.length,
    activeEmployees: employed.filter((e) => e.status !== "probation").length,
    onProbation: employed.filter((e) => e.status === "probation").length,
    formerEmployees: employees.length - employees.filter((e) => ["active", "probation"].includes(String(e.status))).length,
    attendanceDate: d.toISOString().slice(0, 10),
    presentToday: statusCount("Present") + statusCount("On duty") + statusCount("Incomplete") + halfDayToday,
    absentToday: statusCount("Absent"),
    onLeaveToday: statusCount("Leave"),
    halfDayToday,
    holidayToday: statusCount("Holiday"),
    dueToday: due.length,
    offToday: roster.length - due.length,
    notMarkedToday: due.filter((r) => !r.status).length,
    // Every record by its current status (leavers included) — the one place
    // they belong.
    byStatus: countBy(employees, (e) => String(e.status || "unknown")).map((g) => ({ status: g.key, count: g.count })),
    byGender: countBy(employed, (e) => String(e.gender || "unspecified")).map((g) => ({ gender: g.key, count: g.count })),
    byEmploymentType: countBy(employed, (e) => String(e.employment_type || "unspecified")).map((g) => ({ type: g.key, count: g.count })),
    byDepartment: countBy(
      employed.filter((e) => e.departmentId),
      (e) => String(e.departmentId)
    ).map((g) => ({ departmentId: g.key, departmentName: departmentNameById.get(g.key) || "—", count: g.count })),
  };
};

export interface AttendanceTrendPoint {
  date: string;
  present: number;
  halfDay: number;
  absent: number;
  leave: number;
  holiday: number;
}

// Last N days of attendance, one point per company calendar day.
const getAttendanceTrend = async (filter: Record<string, unknown>, days = 14): Promise<AttendanceTrendPoint[]> => {
  const today = await companyToday(filter);
  const end = new Date(today.getTime() + 24 * 60 * 60 * 1000 - 1);
  const start = new Date(today);
  start.setUTCDate(start.getUTCDate() - (days - 1));

  const byDate = new Map<string, Omit<AttendanceTrendPoint, "date">>();
  const todayKey = today.toISOString().slice(0, 10);
  const keyOf = (dk: string) => buildCacheKey("hr-analytics:trend-day", filter, dk);
  const missing: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i);
    const dk = d.toISOString().slice(0, 10);
    // Past days are kept (and dropped when anything in the tenant changes);
    // today is always read fresh.
    const hit = dk === todayKey ? undefined : sharedCache.get<Omit<AttendanceTrendPoint, "date">>(keyOf(dk));
    if (hit) byDate.set(dk, hit);
    else {
      byDate.set(dk, { present: 0, halfDay: 0, absent: 0, leave: 0, holiday: 0 });
      missing.push(dk);
    }
  }
  if (missing.length) {
    const from = new Date(`${missing[0]}T00:00:00.000Z`);
    const grouped = await AttendanceModel.aggregate([
      { $match: { ...toAggregateFilter(filter), isDeleted: { $ne: true }, date: { $gte: from, $lte: end } } },
      {
        $group: {
          _id: { date: { $dateToString: { format: "%Y-%m-%d", date: "$date" } }, status: "$status" },
          count: { $sum: 1 },
        },
      },
    ]);
    for (const g of grouped) {
      const bucket = byDate.get(g._id.date);
      if (!bucket || !missing.includes(g._id.date)) continue;
      if (["Present", "On duty", "Incomplete"].includes(String(g._id.status))) bucket.present += g.count;
      else if (g._id.status === "Half-day") bucket.halfDay += g.count;
      else if (g._id.status === "Absent") bucket.absent += g.count;
      else if (g._id.status === "Leave") bucket.leave += g.count;
      else if (g._id.status === "Holiday") bucket.holiday += g.count;
    }
    for (const dk of missing) if (dk !== todayKey) sharedCache.set(keyOf(dk), byDate.get(dk), 600);
  }

  return Array.from(byDate.entries()).map(([date, v]) => ({ date, ...v }));
};

// Backs the "Not Marked" drill-down: staff employed and due at work that day
// (their working day, not a holiday) with no attendance row — the same set
// the overview card counts, so the two always agree.
const getUnmarkedToday = async (
  filter: Record<string, unknown>,
  date: string | undefined,
  page: number,
  limit: number,
  departmentId?: string
): Promise<{ totalCount: number; result: Partial<employeeDto>[] }> => {
  const d = await resolveDay(filter, date);
  const { roster } = await dayRoster(filter, d, departmentId);
  const ids = roster.filter((r) => r.working && !r.status).map((r) => r.employee._id);
  const query = { _id: { $in: ids } };
  let cursor = EmployeeModel.find(query).sort({ first_name: 1 });
  if (limit > 0) cursor = cursor.skip((page - 1) * limit).limit(limit);
  const data = await cursor.lean();
  // A headcount list, not the employee file: the HR analytics permission must
  // not hand out national ID, documents, address etc. (that is employee.view).
  const result = mapDbListToDtoList(data).map((e) => ({
    id: e.id,
    employeeCode: e.employeeCode,
    first_name: e.first_name,
    last_name: e.last_name,
    departmentId: e.departmentId,
    departmentName: e.departmentName,
    status: e.status,
  }));
  return { totalCount: ids.length, result };
};

// Lightweight tenant-wide KPIs for the Employees list cards — independent of
// list pagination/search, so Active / Departments never get page-scoped.
export interface EmployeeListSummary {
  // Current staff (active + probation); people who left are counted apart.
  total: number;
  former: number;
  active: number;
  departments: number;
}

const getEmployeeSummary = async (
  filter: Record<string, unknown>
): Promise<EmployeeListSummary> =>
  getOrSet(buildCacheKey("hr-analytics:getEmployeeSummary", filter), CACHE_TTL_SECONDS, () =>
    getEmployeeSummaryImpl(filter)
  );

const getEmployeeSummaryImpl = async (
  filter: Record<string, unknown>
): Promise<EmployeeListSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  // departmentId is an ObjectId ref — never compare it to "" (CastError).
  // $ne: null covers both missing and explicit null.
  const [total, former, active, departmentIds] = await Promise.all([
    EmployeeModel.countDocuments({ ...base, status: { $in: ["active", "probation"] } }),
    EmployeeModel.countDocuments({ ...base, status: { $nin: ["active", "probation"] } }),
    EmployeeModel.countDocuments({ ...base, status: "active" }),
    EmployeeModel.distinct("departmentId", {
      ...base,
      departmentId: { $ne: null },
    }),
  ]);
  return {
    total,
    former,
    active,
    departments: (departmentIds || []).filter(Boolean).length,
  };
};

// Dedicated org-chart payload — enriched nodes (designation title + department
// name) so the UI never touches Employees/Departments/Designations list Redux
// and is not capped by the list-page default limit of 1000.
export interface OrgChartNode {
  id: string;
  name: string;
  status: string;
  managerEmployeeId: string | null;
  role: string;
  department: string;
}

const getOrgChart = async (
  filter: Record<string, unknown>
): Promise<{ nodes: OrgChartNode[] }> =>
  getOrSet(buildCacheKey("hr-analytics:getOrgChart", filter), CACHE_TTL_SECONDS, () =>
    getOrgChartImpl(filter)
  );

const getOrgChartImpl = async (
  filter: Record<string, unknown>
): Promise<{ nodes: OrgChartNode[] }> => {
  // Current staff only — people who left no longer sit in the chart (their
  // team was moved up to their manager when they went).
  const base = { ...filter, isDeleted: { $ne: true }, status: { $in: ["active", "probation"] } };
  const employees = await EmployeeModel.find(base as any, {
    first_name: 1,
    last_name: 1,
    status: 1,
    managerEmployeeId: 1,
    designationId: 1,
    departmentId: 1,
  })
    .sort({ first_name: 1, last_name: 1 })
    .lean();

  const departmentIds = [...new Set(employees.map((e) => e.departmentId).filter(Boolean).map(String))];
  const designationIds = [...new Set(employees.map((e) => e.designationId).filter(Boolean).map(String))];

  const [departments, designations] = await Promise.all([
    departmentIds.length
      ? DepartmentModel.find({ _id: { $in: departmentIds } }, { name: 1 }).lean()
      : Promise.resolve([] as { _id: unknown; name?: string | null }[]),
    designationIds.length
      ? DesignationModel.find({ _id: { $in: designationIds } }, { title: 1 }).lean()
      : Promise.resolve([] as { _id: unknown; title?: string | null }[]),
  ]);

  const departmentNameById = new Map(departments.map((d) => [String(d._id), d.name || "—"]));
  const designationTitleById = new Map(designations.map((d) => [String(d._id), d.title || "—"]));

  const nodes: OrgChartNode[] = employees.map((e) => ({
    id: String(e._id),
    name: `${e.first_name || ""} ${e.last_name || ""}`.trim() || "—",
    status: e.status || "active",
    managerEmployeeId: e.managerEmployeeId ? String(e.managerEmployeeId) : null,
    role: e.designationId ? designationTitleById.get(String(e.designationId)) || "—" : "—",
    department: e.departmentId ? departmentNameById.get(String(e.departmentId)) || "—" : "—",
  }));

  return { nodes };
};

export { getOverview, getAttendanceTrend, getUnmarkedToday, getEmployeeSummary, getOrgChart };
