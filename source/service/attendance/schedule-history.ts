import {
  DEFAULT_WEEKLY_SCHEDULE,
  IWeeklyScheduleDay,
  IWeeklyScheduleHistoryEntry,
} from "../../model/employee/employee-model";
import { todayCalendarDate } from "../../utility/helper/date-only";

export const schedulesEqual = (a?: IWeeklyScheduleDay[], b?: IWeeklyScheduleDay[]): boolean => {
  if ((a?.length || 0) !== (b?.length || 0)) return false;
  return (a || []).every((day) => {
    const other = (b || []).find((d) => d.day === day.day);
    return (
      Boolean(other) &&
      Boolean(day.isWorking) === Boolean(other!.isWorking) &&
      (day.start || null) === (other!.start || null) &&
      (day.end || null) === (other!.end || null)
    );
  });
};

interface WithSchedule {
  weekly_schedule?: IWeeklyScheduleDay[] | null;
  weeklyScheduleHistory?: IWeeklyScheduleHistoryEntry[] | null;
  joining_date?: Date | null;
  createdAt?: Date | null;
}

/**
 * The history that records `schedule` as applying from today, keeping what
 * applied before so earlier days are still judged by the hours of that time.
 */
export const historyWith = (employee: WithSchedule, schedule: IWeeklyScheduleDay[]): IWeeklyScheduleHistoryEntry[] => {
  const history = [...(employee.weeklyScheduleHistory || [])];
  if (!history.length) {
    history.push({
      schedule: employee.weekly_schedule?.length ? employee.weekly_schedule : DEFAULT_WEEKLY_SCHEDULE,
      effectiveFrom: employee.joining_date || employee.createdAt || new Date(0),
    });
  }
  // From the start of today (a calendar date), not this exact moment.
  history.push({ schedule, effectiveFrom: todayCalendarDate() });
  return history;
};
