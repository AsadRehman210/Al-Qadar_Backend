import { HolidayModel } from "../../model/holiday/holiday-model";
import { DEFAULT_WEEKLY_SCHEDULE, IWeeklyScheduleDay, IWeeklyScheduleHistoryEntry, WeekDay } from "../../model/employee/employee-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { toCalendarDate } from "../../utility/helper/date-only";

// ─────────────────────────────────────────────────────────────────────────────
// One shared answer to "is this a working day for this employee?" (HR audit
// Phase 3) — the employee's own weekly schedule as it was ON that date, minus
// the tenant's holidays. Leave day-counting, bulk attendance and payroll's
// absence calculation all use this, so a holiday or weekly-off can never be
// charged as leave or counted as absent.
// ─────────────────────────────────────────────────────────────────────────────

const DAY_KEYS: WeekDay[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ScheduledEmployee {
  weekly_schedule?: IWeeklyScheduleDay[] | null;
  weeklyScheduleHistory?: IWeeklyScheduleHistoryEntry[] | null;
}

export const dateKey = (d: Date): string => d.toISOString().slice(0, 10);

/** Every calendar day from..to inclusive, as UTC-midnight dates. */
export const eachDay = (from: Date, to: Date): Date[] => {
  const out: Date[] = [];
  const start = toCalendarDate(from).getTime();
  const end = toCalendarDate(to).getTime();
  for (let t = start; t <= end; t += DAY_MS) out.push(new Date(t));
  return out;
};

/**
 * The tenant's holidays falling in [from, to], as "YYYY-MM-DD" keys.
 * A recurring holiday repeats on the same month/day every year.
 */
export const loadHolidayKeys = async (scope: TenantScope, from: Date, to: Date): Promise<Set<string>> => {
  const holidays = await HolidayModel.find({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
  })
    .select("date recurring")
    .lean();
  const keys = new Set<string>();
  const fromKey = dateKey(toCalendarDate(from));
  const toKey = dateKey(toCalendarDate(to));
  const firstYear = toCalendarDate(from).getUTCFullYear();
  const lastYear = toCalendarDate(to).getUTCFullYear();
  for (const h of holidays) {
    if (!h.date) continue;
    const d = toCalendarDate(h.date);
    if (h.recurring) {
      const md = dateKey(d).slice(5);
      for (let y = firstYear; y <= lastYear; y += 1) {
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

/** The weekly schedule that was in effect on `date`. */
export const scheduleFor = (employee: ScheduledEmployee, date: Date): IWeeklyScheduleDay[] => {
  const history = [...(employee.weeklyScheduleHistory || [])].sort(
    (a, b) => new Date(a.effectiveFrom).getTime() - new Date(b.effectiveFrom).getTime()
  );
  if (history.length) {
    const day = toCalendarDate(date).getTime();
    let picked = history[0].schedule;
    for (const entry of history) {
      if (toCalendarDate(entry.effectiveFrom).getTime() <= day) picked = entry.schedule;
    }
    return picked?.length ? picked : DEFAULT_WEEKLY_SCHEDULE;
  }
  return employee.weekly_schedule?.length ? employee.weekly_schedule : DEFAULT_WEEKLY_SCHEDULE;
};

export const scheduledDay = (employee: ScheduledEmployee, date: Date): IWeeklyScheduleDay | undefined => {
  const key = DAY_KEYS[toCalendarDate(date).getUTCDay()];
  return scheduleFor(employee, date).find((d) => d.day === key);
};

/** The attendance group the employee belonged to on `date` ("" = no group). */
export const groupOn = (
  employee: { attendanceGroupHistory?: { groupId: unknown; effectiveFrom: Date }[] | null } | null | undefined,
  date: Date
): string => {
  const day = toCalendarDate(date).getTime();
  let picked = "";
  const history = [...(employee?.attendanceGroupHistory || [])].sort(
    (a, b) => new Date(a.effectiveFrom).getTime() - new Date(b.effectiveFrom).getTime()
  );
  for (const entry of history) {
    if (toCalendarDate(entry.effectiveFrom).getTime() <= day) picked = entry.groupId ? String(entry.groupId) : "";
  }
  return picked;
};

/** Scheduled to work that day AND not a holiday. */
export const isWorkingDay = (employee: ScheduledEmployee, date: Date, holidayKeys: Set<string>): boolean => {
  if (holidayKeys.has(dateKey(toCalendarDate(date)))) return false;
  const day = scheduledDay(employee, date);
  return day ? day.isWorking !== false : true;
};

/** The working days of an employee in [from, to]. */
export const workingDaysBetween = async (
  employee: ScheduledEmployee,
  from: Date,
  to: Date,
  scope: TenantScope
): Promise<Date[]> => {
  const holidays = await loadHolidayKeys(scope, from, to);
  return eachDay(from, to).filter((d) => isWorkingDay(employee, d, holidays));
};
