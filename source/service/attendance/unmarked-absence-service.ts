import { EmployeeModel } from "../../model/employee/employee-model";
import { ExitModel } from "../../model/offboarding/exit-model";
import { todayCalendarDate, toCalendarDate } from "../../utility/helper/date-only";
import { countAbsence, loadPolicyPicker } from "../payroll/payroll-run-calculation";

const DAY_MS = 86400000;

/**
 * Past working days of the year with no attendance record that payroll counts
 * as absent, so the employee's calendar shows the same days salary is cut for.
 * Today is left out: it can still be marked.
 */
export const getUnmarkedAbsentDays = async (employeeId: string, year: number, filter: Record<string, unknown>): Promise<string[]> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...filter }).lean();
  if (!employee?.joining_date) return [];
  const scope = {
    adminId: employee.adminId ? String(employee.adminId) : null,
    merchantId: employee.merchantId ? String(employee.merchantId) : null,
  };
  const exit = await ExitModel.findOne({ employeeId, ...scope, status: { $ne: "Cancelled" } } as any)
    .sort({ _id: -1 })
    .select("lastWorkingDay")
    .lean();
  const joined = toCalendarDate(employee.joining_date);
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const from = joined > yearStart ? joined : yearStart;
  let until = new Date(todayCalendarDate().getTime() - DAY_MS);
  const yearEnd = new Date(Date.UTC(year, 11, 31));
  if (yearEnd < until) until = yearEnd;
  if (exit?.lastWorkingDay && toCalendarDate(exit.lastWorkingDay) < until) until = toCalendarDate(exit.lastWorkingDay);
  if (from > until) return [];

  const days: string[] = [];
  await countAbsence(employee, employee._id, from, until, scope, await loadPolicyPicker(until, scope, employee), days);
  return days;
};
