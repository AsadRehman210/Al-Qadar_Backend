import mongoose from "mongoose";
import { IPayrollLine } from "../../model/payroll/payroll-run-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { getSalaryForMonth } from "../salary/salary-service";
import { AttendanceModel } from "../../model/attendance/attendance-model";
import { AttendancePolicyModel,deductionModeOf } from "../../model/attendance/attendance-policy-model";
import { LoanModel } from "../../model/loan/loan-model";
import { PFPolicyModel } from "../../model/provident-fund/pf-policy-model";
import { PFContributionModel } from "../../model/provident-fund/pf-contribution-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { ExitModel } from "../../model/offboarding/exit-model";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { toCalendarDate,todayCalendarDate } from "../../utility/helper/date-only";
import { loadHolidayKeys,eachDay,isWorkingDay,dateKey,groupOn,scheduledDay } from "../attendance/work-calendar";
import { AbsenceCount,LineOptions,LineOverride,inTenant,numOrUndef,outstandingAdvance,r2 } from "./payroll-run-shared";

// The attendance policy in effect for the month (latest implementedDate
// before the month ends) — not simply the current one.
export const getPolicyForMonth = async (month: string, scope: TenantScope, groupId?: unknown) => {
  const [y, m] = month.split("-").map(Number);
  const monthEnd = new Date(Date.UTC(y, m || 1, 1));
  const startedBy = (group: unknown) =>
    AttendancePolicyModel.findOne({ ...inTenant(scope), groupId: group as null, implementedDate: { $lt: monthEnd, $lte: todayCalendarDate() } })
      .sort({ implementedDate: -1 })
      .lean();
  const first = (group: unknown) =>
    AttendancePolicyModel.findOne({ ...inTenant(scope), groupId: group as null }).sort({ implementedDate: 1 }).lean();
  return (
    (groupId ? await startedBy(groupId) : null) ||
    (await startedBy(null)) ||
    (groupId ? await first(groupId) : null) ||
    (await first(null))
  );
};

/**
 * A completed exit whose full & final settlement already paid this month's
 * salary (pendingSalaryDays > 0) — that person must not be paid again by a
 * payroll run for the same month.
 */
const settledSalaryInSettlement = (
  exit: { status?: string | null; lastWorkingDay?: Date | null; settlement?: { pendingSalaryDays?: number | null } | null } | null,
  month: string
): boolean =>
  Boolean(
    exit &&
      exit.status === "Completed" &&
      exit.lastWorkingDay &&
      toCalendarDate(exit.lastWorkingDay).toISOString().slice(0, 7) === month &&
      Number(exit.settlement?.pendingSalaryDays || 0) > 0
  );

type PolicyDoc = Awaited<ReturnType<typeof getPolicyForMonth>>;

/**
 * The attendance policy in effect on each day (a policy implemented in the
 * middle of a month used to apply to the whole month). Days before the
 * first policy use the earliest one.
 */
export const loadPolicies = async (to: Date, scope: TenantScope) => {
  const all = await AttendancePolicyModel.find({ ...inTenant(scope), implementedDate: { $lte: to } })
    .sort({ implementedDate: 1 })
    .lean();
  const open = await AttendancePolicyModel.find({ ...inTenant(scope), endDate: null }).lean();
  return { all, open };
};

export const policyPicker = (
  { all, open }: Awaited<ReturnType<typeof loadPolicies>>,
  employee?: Parameters<typeof groupOn>[0]
): ((day: Date) => PolicyDoc) => {
  const ofGroup = (list: typeof all, group: string) => list.filter((p) => String(p.groupId || "") === group);
  return (day: Date) => {
    const group = groupOn(employee, day);
    const t = toCalendarDate(day).getTime();
    const startedBy = (g: string) =>
      ofGroup(all, g).filter((v) => v.implementedDate && toCalendarDate(v.implementedDate).getTime() <= t).pop();
    const first = (g: string) => ofGroup(all, g)[0] || ofGroup(open, g)[0];
    // Before a group's own rules began, the default ones were in force.
    const picked: PolicyDoc =
      (group ? startedBy(group) : undefined) || startedBy("") || (group ? first(group) : undefined) || first("") || null;
    return picked;
  };
};

export const loadPolicyPicker = async (to: Date, scope: TenantScope, employee?: Parameters<typeof groupOn>[0]) =>
  policyPicker(await loadPolicies(to, scope), employee);

/**
 * Deductible absence on the employee's working days in [from, until]:
 *   no record ............ absent (unless that day's policy is "Always Present")
 *   Absent ............... 1 day
 *   Leave (unpaid type) .. 1 day;  paid leave .. 0
 *   Half-day ............. 0.5 day, unless it's a PAID half-day leave
 *   On duty, Incomplete .. 0 (an incomplete day waits for HR's correction)
 * Shared by payroll and the final settlement.
 */
export const countAbsence = async (
  employee: Parameters<typeof isWorkingDay>[0],
  employeeId: unknown,
  from: Date,
  until: Date,
  scope: TenantScope,
  policyOn: (day: Date) => PolicyDoc,
  /** Collects the days counted absent only because nothing was recorded. */
  unmarked?: string[]
): Promise<AbsenceCount> => {
  const out: AbsenceCount = { absentDays: 0, unpaidLeaveDays: 0, halfDays: 0, deductionFactor: 0 };
  if (from > until) return out;
  const records = await AttendanceModel.find({ employeeId, ...inTenant(scope), date: { $gte: from, $lte: until } } as any).lean();
  const byDay = new Map(records.map((r) => [dateKey(toCalendarDate(r.date as Date)), r]));
  const holidays = await loadHolidayKeys(scope, from, until);
  for (const day of eachDay(from, until)) {
    if (!isWorkingDay(employee, day, holidays)) continue;
    const policy = policyOn(day);
    const perDay = 1 / (policy?.salaryCalculationDays || 30);
    const rec = byDay.get(dateKey(day));
    if (!rec) {
      if (!policy?.rules?.alwaysPresent) {
        unmarked?.push(dateKey(day));
        out.absentDays += 1;
        out.deductionFactor += perDay;
      }
      continue;
    }
    if (rec.status === "Absent") {
      out.absentDays += 1;
      out.deductionFactor += perDay;
    } else if (rec.status === "Leave" && rec.leaveId && rec.leavePaid === false) {
      out.unpaidLeaveDays += 1;
      out.deductionFactor += perDay;
    } else if (rec.status === "Half-day") {
      if (rec.leaveId && rec.leavePaid !== false) continue; // paid half-day leave
      if (rec.leaveId) out.unpaidLeaveDays += 0.5;
      else out.halfDays += 1;
      out.deductionFactor += perDay * 0.5;
    }
  }
  return out;
};

const INACTIVE_EMPLOYEE_STATUSES = ["terminated", "resigned", "retired", "absconding", "contract_ended"];

const DAY_MS = 24 * 60 * 60 * 1000;

// Length of a duty, which may run past midnight.
const dutyMinutes = (start?: string | null, end?: string | null): number => {
  if (!start || !end) return 0;
  const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  return (toMinutes(end) - toMinutes(start) + 24 * 60) % (24 * 60);
};

/** Late / early charge for the records given, each day under its own policy. */
const lateCharges = (
  records: { leaveId?: unknown; status?: string | null; date?: Date | null; lateMinutes?: number | null; earlyLeaveMinutes?: number | null; lateApproved?: boolean | null; earlyApproved?: boolean | null }[],
  employee: Parameters<typeof scheduledDay>[0],
  policyOn: (day: Date) => PolicyDoc,
  basic: number
) => {
  let lateMinutes = 0;
  let amount = 0;
  for (const rec of records) {
    // Only Present days: a Half-day is already deducted as half a day, so
    // its short hours must not be charged again as early leave.
    if (rec.leaveId || !["Present", "Incomplete"].includes(String(rec.status))) continue;
    const day = toCalendarDate(rec.date as Date);
    const policy = policyOn(day);
    const rules = policy?.rules || {};
    if (rules.alwaysPresent) continue;
    const lateExcused = rules.managerApprovalEnabled && rules.managerLateFullDay && rec.lateApproved;
    const earlyExcused = rules.managerApprovalEnabled && rules.managerEarlyFullDay && rec.earlyApproved;
    const minutes = (lateExcused ? 0 : rec.lateMinutes || 0) + (earlyExcused ? 0 : rec.earlyLeaveMinutes || 0);
    lateMinutes += minutes;
    const mode = deductionModeOf(rules);
    if (mode === "fixed") amount += minutes * (rules.deductionPerMinute || 0);
    else if (mode === "salary" && minutes) {
      const duty = scheduledDay(employee, day);
      const length = dutyMinutes(duty?.start, duty?.end);
      if (length) amount += (minutes * basic) / (policy?.salaryCalculationDays || 30) / length;
    }
  }
  return { lateMinutes, amount };
};

/**
 * The previous month was paid while still running: charge the absences and
 * late minutes of the days that hadn't happened yet.
 */
const carriedFromLastMonth = async (
  employee: Parameters<typeof isWorkingDay>[0] & Parameters<typeof scheduledDay>[0] & Parameters<typeof groupOn>[0],
  employeeId: mongoose.Types.ObjectId,
  monthStart: Date,
  scope: TenantScope,
  exitDay: Date | null
) => {
  const none = { days: 0, absence: 0, late: 0 };
  const prevEnd = new Date(monthStart.getTime() - DAY_MS);
  const prevMonth = prevEnd.toISOString().slice(0, 7);
  const run = await PayrollRunModel.findOne({
    ...inTenant(scope),
    month: prevMonth,
    status: "Paid",
    payType: { $ne: "half" },
    isDeleted: { $ne: true },
    "employees.employeeId": employeeId,
  } as any).lean();
  const paid = run?.employees?.find((l) => String(l.employeeId) === String(employeeId));
  if (!paid?.countedUntil) return none;
  const from = new Date(toCalendarDate(paid.countedUntil).getTime() + DAY_MS);
  let until = exitDay && exitDay < prevEnd ? exitDay : prevEnd;
  const yesterday = new Date(todayCalendarDate().getTime() - DAY_MS);
  if (yesterday < until) until = yesterday;
  if (from > until) return none;
  const salary = await getSalaryForMonth(employeeId, prevMonth, scope);
  const policyOn = await loadPolicyPicker(prevEnd, scope, employee);
  const absence = await countAbsence(employee, employeeId, from, until, scope, policyOn);
  const records = await AttendanceModel.find({ employeeId, ...inTenant(scope), date: { $gte: from, $lte: until } } as any).lean();
  return {
    days: absence.absentDays + absence.unpaidLeaveDays,
    absence: r2(absence.deductionFactor * salary.basic),
    late: r2(lateCharges(records, employee, policyOn, salary.basic).amount),
  };
};

/**
 * One employee's payroll line for `month` (HR audit Phase 3). Everything is
 * read from the modules that own it:
 *
 *  - Salary in effect during the month (prorated across mid-month changes),
 *    then prorated again to the days the person was actually EMPLOYED —
 *    joining date and, for an exit in progress, the last working day.
 *  - Attendance, day by day, over the employment window up to today, on the
 *    employee's working days only (weekly schedule as of each day, minus
 *    holidays):
 *       no record ............ absent (tenant decision: missing = absent)
 *       Absent ............... 1 day
 *       Leave (unpaid type) .. 1 day;  paid leave / legacy Leave .. 0
 *       Half-day ............. 0.5 day, unless it's a PAID half-day leave
 *       Present / Holiday .... 0
 *    Deduction = days x (monthly basic / policy salaryCalculationDays).
 *  - Late / early minutes beyond grace (already net of grace on the record)
 *    x the rate of a minute under that day's policy: nothing, a fixed amount,
 *    or the employee's own (basic / salaryCalculationDays / that day's duty
 *    minutes). A manager-approved late/early day is excused when the policy
 *    says approval makes it a full day.
 *  - Tax and PF from the Salary percentages on what was actually earned.
 *  - Loans: only the installment actually DUE by month end, at its exact
 *    amount, and only if still unpaid.
 *
 * Returns null for someone not employed at all during the month or not
 * found — the caller leaves them out instead of writing a zero line.
 */
export const computeLine = async (
  employeeId: mongoose.Types.ObjectId,
  month: string,
  scope: TenantScope,
  override: LineOverride = {},
  options: LineOptions = {}
): Promise<IPayrollLine | null> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope) }).lean();
  if (!employee) return null;

  const [y, m] = month.split("-").map(Number);
  const monthStart = new Date(Date.UTC(y, (m || 1) - 1, 1));
  const monthEnd = new Date(Date.UTC(y, m || 1, 1)); // exclusive
  const lastDay = new Date(monthEnd.getTime() - DAY_MS);
  const daysInMonth = Math.round((monthEnd.getTime() - monthStart.getTime()) / DAY_MS);

  // Employment window inside the month.
  const exit = await ExitModel.findOne({ employeeId, ...inTenant(scope), status: { $ne: "Cancelled" } })
    .sort({ _id: -1 })
    .select("lastWorkingDay status settlement.pendingSalaryDays")
    .lean();
  // Already paid for this month by the final settlement.
  if (settledSalaryInSettlement(exit, month)) return null;
  const exitDay = exit?.lastWorkingDay ? toCalendarDate(exit.lastWorkingDay) : null;
  if (INACTIVE_EMPLOYEE_STATUSES.includes(String(employee.status || "")) && !exitDay) return null;
  const joined = employee.joining_date ? toCalendarDate(employee.joining_date) : null;
  const windowStart = joined && joined > monthStart ? joined : monthStart;
  const windowEnd = exitDay && exitDay < lastDay ? exitDay : lastDay;
  if (windowStart > windowEnd) return null;
  const employedDays = Math.round((windowEnd.getTime() - windowStart.getTime()) / DAY_MS) + 1;
  const employedFactor = employedDays / daysInMonth;

  const salary = await getSalaryForMonth(employeeId, month, { adminId: scope.adminId, merchantId: scope.merchantId });
  // No Salary record in effect for the month — left out (and reported as
  // skipped) instead of a silent zero-pay line marked "Paid".
  if (!salary.found) return null;
  const designation = employee?.designationId
    ? await DesignationModel.findOne({ _id: employee.designationId, ...inTenant(scope) }).lean()
    : null;
  const policyOn = await loadPolicyPicker(lastDay, scope, employee);

  const prorate = (v: number) => r2((Number(v) || 0) * employedFactor);
  const basic = prorate(salary.basic);
  const a = salary.allowances;
  const hra = prorate(a.hra);
  const medical = prorate(a.medical_allowance);
  const transport = prorate(a.transport_allowance);
  const food = prorate(a.food_allowance);
  const mobile = prorate(a.mobile_allowance);
  const travel = prorate(a.travel_allowance);
  const otherAllowances = prorate(a.other_allowances);

  const departmentId = (employee.departmentId as mongoose.Types.ObjectId) || null;
  const bank = { bankName: salary.bank_name, bankBranch: salary.branch_name, bankAccountNo: salary.account_no };

  // Half salary: an advance on basic + allowances. Nothing is deducted or
  // earned yet — the month's full run does all of that and takes this back.
  if (options.payType === "half") {
    const half = r2((basic + hra + medical + transport + food + mobile + travel + otherAllowances) * 0.5);
    return {
      employeeId, advanceGiven: half, grossEarnings: 0, totalDeductions: 0, netPay: half, employerCost: 0,
      employedDays, daysInMonth, loanInstallments: [],
      paymentStatus: "Pending", paymentDate: null, paymentRef: null, departmentId, ...bank,
    };
  }

  const monthAttendance = await AttendanceModel.find({
    employeeId,
    ...inTenant(scope),
    date: { $gte: windowStart, $lte: windowEnd },
  }).lean();

  // Absence over the working days already past. Days still to come are paid
  // and settled next month — so is today, until something is recorded for it.
  const today = todayCalendarDate();
  const markedToday = monthAttendance.some((r) => dateKey(toCalendarDate(r.date as Date)) === dateKey(today));
  const countUntil = windowEnd < today ? windowEnd : markedToday ? today : new Date(today.getTime() - DAY_MS);
  const waived = options.deductPast === false;
  const absence = await countAbsence(employee, employeeId, windowStart, countUntil, scope, policyOn);
  const absentDays = waived ? 0 : absence.absentDays;
  const unpaidLeaveDays = waived ? 0 : absence.unpaidLeaveDays;
  const halfDays = waived ? 0 : absence.halfDays;
  const carried = await carriedFromLastMonth(employee, employeeId, monthStart, scope, exitDay);
  const absenceCharge = r2((waived ? 0 : absence.deductionFactor * salary.basic) + carried.absence);

  // Late / early beyond grace, at the rate of the policy in effect that day.
  // A manager-approved day is excused when that policy turns approval into
  // a full day.
  const late = lateCharges(
    waived ? [] : monthAttendance.filter((r) => toCalendarDate(r.date as Date) <= countUntil),
    employee,
    policyOn,
    salary.basic
  );
  const lateMinutes = late.lateMinutes;
  const lateCharge = r2(late.amount + carried.late);
  let lateDeduction = 0;
  const advanceRecovered = await outstandingAdvance(employeeId, scope);

  const overtimeRate = designation?.overtimeRate || 0;
  const overtimeOverride = numOrUndef(override.overtimeHours);
  const overtimeHours =
    overtimeOverride ?? r2(monthAttendance.reduce((sum, r) => sum + (r.overtimeHours || 0), 0));
  const overtime = r2(overtimeHours * overtimeRate);

  const bonus = Number(override.bonus) || 0;
  const arrears = Number(override.arrears) || 0;
  const grossEarnings = r2(basic + hra + medical + transport + food + mobile + travel + otherAllowances + overtime + bonus + arrears);

  // PF: the employee's Salary PF % of the basic actually earned this month
  // (fixed amount from the Salary record when no % is set); employer share
  // = that x the policy multiplier. A contribution already on file for this
  // month (posted manually before the run) means PF for the month is done.
  const pfPolicy = await PFPolicyModel.findOne(inTenant(scope)).lean();
  const pfPercentage = salary.pf_percentage || 0;
  const pfEmployerMultiplier = pfPolicy?.employerContributionMultiplier ?? 1;
  const pfAlreadyPosted = await PFContributionModel.exists({ employeeId, month, adminId: scope.adminId, merchantId: scope.merchantId });
  const pfEmployee = pfAlreadyPosted
    ? 0
    : pfPercentage > 0
      ? r2((basic * pfPercentage) / 100)
      : prorate(salary.deductions.provident_fund || 0);
  const pfEmployer = r2(pfEmployee * pfEmployerMultiplier);

  const d = salary.deductions;
  const insurance = prorate(d.insurance_deduction || 0);
  const advance = prorate(d.advance_salary || 0);
  const otherDeductions = prorate(d.other_deductions || 0);

  // Absence and late charges stop where the pay ends: they never take net
  // below zero (which used to block the whole run). What could not be taken
  // is kept on the line so HR sees it.
  const taxRate = (salary.tax_percentage || 0) / 100;
  const fixedTax = taxRate > 0 ? 0 : prorate(d.tax || 0);
  const fixed = pfEmployee + insurance + advance + otherDeductions + fixedTax;
  const held = fixed + advanceRecovered;
  const mustKeep = taxRate < 1 ? Math.ceil((held / (1 - taxRate)) * 100) / 100 : held ? grossEarnings : 0;
  const room = r2(Math.max(0, grossEarnings - mustKeep));
  const attendanceDeduction = Math.min(absenceCharge, room);
  lateDeduction = Math.min(lateCharge, r2(room - attendanceDeduction));
  const uncollectedDeduction = r2(absenceCharge + lateCharge - attendanceDeduction - lateDeduction);
  const earned = r2(grossEarnings - attendanceDeduction - lateDeduction);

  // Tax: the Salary tax % of what was actually earned (fixed amount when no %).
  const incomeTax = taxRate > 0 ? r2((Math.max(0, earned) * salary.tax_percentage) / 100) : fixedTax;

  // Loans: the earliest unpaid installment due by month end, per loan, at
  // its exact amount (the last one differs from the standard EMI).
  const activeLoans = await LoanModel.find({ employeeId, ...inTenant(scope), status: "Ongoing" }).lean();
  const loanInstallments = [];
  for (const loan of activeLoans) {
    const due = (loan.emiSchedule || [])
      .filter((row) => !row.paid && (!row.dueDate || new Date(row.dueDate) < monthEnd))
      .sort((p, q) => (p.installmentNo || 0) - (q.installmentNo || 0))[0];
    if (due) loanInstallments.push({ loanId: loan._id as mongoose.Types.ObjectId, installmentNo: due.installmentNo as number, amount: r2(due.emiAmount || 0) });
  }
  // A loan installment that doesn't fit in this month's pay is deferred to
  // a later run (it stays unpaid on the schedule) instead of making net pay
  // negative — a negative line used to block the WHOLE payroll run, so one
  // over-borrowed employee stopped everybody's salary.
  const otherTotal = r2(pfEmployee + incomeTax + insurance + advance + attendanceDeduction + lateDeduction + otherDeductions + advanceRecovered);
  loanInstallments.sort((p, q) => p.amount - q.amount);
  while (loanInstallments.length && r2(grossEarnings - otherTotal - loanInstallments.reduce((s, i) => s + i.amount, 0)) < 0) {
    loanInstallments.pop();
  }
  const loanDeduction = r2(loanInstallments.reduce((s, i) => s + i.amount, 0));

  const totalDeductions = r2(otherTotal + loanDeduction);
  const netPay = r2(grossEarnings - totalDeductions);
  // What the month really costs the company: pay actually earned (absence
  // and late deductions are not paid out — the journal books exactly this
  // to salary expense) plus the employer's PF share.
  const employerCost = r2(earned + pfEmployer);

  return {
    employeeId,
    basic, hra, medical, transport, food, mobile, travel, otherAllowances,
    overtimeHours, overtimeOverride: overtimeOverride ?? null, overtimeRate, overtime, bonus, arrears,
    grossEarnings,
    pfEmployee, pfEmployer, pfPercentage, pfEmployerMultiplier,
    incomeTax, insurance, loanDeduction, advance, attendanceDeduction, otherDeductions,
    employedDays, daysInMonth, absentDays, unpaidLeaveDays, halfDays, lateMinutes, lateDeduction, uncollectedDeduction,
    loanInstallments,
    advanceRecovered,
    countedUntil: countUntil < windowEnd ? countUntil : null,
    carriedDeduction: r2(carried.absence + carried.late),
    carriedDays: carried.days,
    totalDeductions,
    netPay,
    employerCost,
    paymentStatus: "Pending",
    paymentDate: null,
    paymentRef: null,
    departmentId,
    ...bank,
  };
};
