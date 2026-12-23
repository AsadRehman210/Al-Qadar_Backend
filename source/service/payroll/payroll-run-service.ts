import { inTransaction, transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import mongoose from "mongoose";
import { PayrollRunModel, IPayrollRunModel, IPayrollLine } from "../../model/payroll/payroll-run-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { DepartmentModel } from "../../model/department/department-model";
import { SalaryModel } from "../../model/salary/salary-model";
import { invalid } from "../../utility/helper/input-guard";
import { DesignationModel } from "../../model/designation/designation-model";
import { getSalaryForMonth } from "../salary/salary-service";
import { AttendanceModel } from "../../model/attendance/attendance-model";
import { AttendancePolicyModel } from "../../model/attendance/attendance-policy-model";
import { LoanModel } from "../../model/loan/loan-model";
import { PFPolicyModel } from "../../model/provident-fund/pf-policy-model";
import {
  postContributionFromPayroll,
  creditInterestForPayroll,
  revertPayrollInterest,
  interestCreditsOfRun,
  PayrollInterestCredit,
} from "../provident-fund/pf-service";
import { PFContributionModel } from "../../model/provident-fund/pf-contribution-model";
import {
  markNextInstallmentsPaidFromPayroll,
  revertPayrollInstallments,
  payInstallmentsOnExit,
  splitInstallment,
  PaidInstallmentRef,
} from "../loan/loan-service";
import { payrollRunDto, payrollEmployeeHistoryDto } from "../../utility/dtos/payroll/payroll-run-dto";
import { mapDbToDto, mapDbListToDtoList, mapLine } from "../../utility/mapper/payroll/payroll-run-mapper";
import { payrollLineDto } from "../../utility/dtos/payroll/payroll-run-dto";
import { lookupActorName } from "../../utility/helper/audit";
import { TenantScope, toAggregateFilter } from "../../utility/helper/tenant-scope";
import { postMultiLineJournal } from "../finance/journal-service";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { blockedByMakerChecker } from "../account/account-service";
import { ExitModel } from "../../model/offboarding/exit-model";
import { PFAccountModel } from "../../model/provident-fund/pf-account-model";
import { toCalendarDate, todayCalendarDate } from "../../utility/helper/date-only";
import { loadHolidayKeys, eachDay, isWorkingDay, dateKey } from "../attendance/work-calendar";
import { postMultiLineJournal as postReversal } from "../finance/journal-service";

export interface PayrollRunListOptions {
  search?: string;
  status?: string;
  month?: string;
}

interface LineOverride {
  bonus?: number;
  arrears?: number;
  overtimeHours?: number;
}

interface CreateRunInput {
  month: string; // "YYYY-MM"
  employeeIds: string[];
  overrides?: Record<string, LineOverride>;
  notes?: string;
}

type RunErrorCode =
  | "success"
  | "not_found"
  | "no_employees"
  | "invalid_status"
  | "duplicate_run"
  | "negative_net_pay"
  | "not_reversible"
  | "pf_already_withdrawn"
  | "maker_checker"
  | "invalid_month"
  | "invalid_override"
  | "settled_exit";

interface RunResult {
  errorCode: RunErrorCode;
  result: payrollRunDto | null;
  /** Employees whose net pay came out negative (negative_net_pay). */
  negativeEmployees?: string[];
  /** Selected employees left out because they weren't employed in the month. */
  skippedEmployees?: string[];
}

// Tenant decision: a run where anyone's net pay is negative is blocked —
// someone must fix the deductions (loan, advance, etc.) first.
const negativeNetNames = async (lines: IPayrollLine[]): Promise<string[]> => {
  const bad = lines.filter((l) => (l.netPay || 0) < 0);
  if (!bad.length) return [];
  const emps = await EmployeeModel.find({ _id: { $in: bad.map((l) => l.employeeId) } } as any)
    .select("first_name last_name employeeCode")
    .lean();
  return emps.map((e) => `${e.first_name || ""} ${e.last_name || ""} (${e.employeeCode || ""})`.trim());
};

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const generateRunNumber = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: PayrollRunModel, field: "runNumber", prefix: "PR-", pad: 4, scope });

const findRun = async (id: string, filter: Record<string, unknown>): Promise<IPayrollRunModel | null> =>
  PayrollRunModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });

// The attendance policy in effect for the month (latest implementedDate
// before the month ends) — not simply the current one.
const getPolicyForMonth = async (month: string, scope: TenantScope) => {
  const [y, m] = month.split("-").map(Number);
  const monthEnd = new Date(Date.UTC(y, m || 1, 1));
  return (
    (await AttendancePolicyModel.findOne({ ...inTenant(scope), implementedDate: { $lt: monthEnd } })
      .sort({ implementedDate: -1 })
      .lean()) ||
    (await AttendancePolicyModel.findOne({ ...inTenant(scope), endDate: null }).lean())
  );
};

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** "YYYY-MM", and not a month that hasn't started yet. */
const validMonth = (month: unknown): boolean =>
  typeof month === "string" && MONTH_RE.test(month) && month <= todayCalendarDate().toISOString().slice(0, 7);

/** Bonus / arrears / overtime hours typed by HR: absent, or a finite number >= 0. */
const validOverride = (o: unknown): boolean => {
  if (o === undefined || o === null) return true;
  if (typeof o !== "object") return false;
  return (["bonus", "arrears", "overtimeHours"] as const).every((k) => {
    const v = (o as Record<string, unknown>)[k];
    return v === undefined || v === null || (typeof v === "number" ? Number.isFinite(v) && v >= 0 : v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0);
  });
};

const numOrUndef = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));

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

/**
 * Employees of this run whose completed settlement skipped this month's
 * salary because this run existed — cancelling / reversing the run would
 * leave them unpaid for the month.
 */
const employeesRelyingOnRun = async (run: IPayrollRunModel): Promise<boolean> => {
  const ids = (run.employees || []).map((l) => l.employeeId).filter(Boolean);
  if (!ids.length) return false;
  const exits = await ExitModel.find({
    employeeId: { $in: ids },
    adminId: run.adminId,
    merchantId: run.merchantId,
    isDeleted: { $ne: true },
    status: "Completed",
  } as any)
    .select("lastWorkingDay settlement.pendingSalaryDays")
    .lean();
  return exits.some(
    (e) =>
      e.lastWorkingDay &&
      toCalendarDate(e.lastWorkingDay).toISOString().slice(0, 7) === run.month &&
      Number(e.settlement?.pendingSalaryDays || 0) === 0
  );
};

type PolicyDoc = Awaited<ReturnType<typeof getPolicyForMonth>>;

/**
 * The attendance policy in effect on each day (a policy implemented in the
 * middle of a month used to apply to the whole month). Days before the
 * first policy use the earliest one.
 */
const loadPolicyPicker = async (to: Date, scope: TenantScope): Promise<(day: Date) => PolicyDoc> => {
  const all = await AttendancePolicyModel.find({ ...inTenant(scope), implementedDate: { $lte: to } })
    .sort({ implementedDate: 1 })
    .lean();
  const fallback = all.length ? null : await AttendancePolicyModel.findOne({ ...inTenant(scope), endDate: null }).lean();
  return (day: Date) => {
    let picked: PolicyDoc = all.length ? all[0] : fallback;
    const t = toCalendarDate(day).getTime();
    for (const p of all) if (p.implementedDate && toCalendarDate(p.implementedDate).getTime() <= t) picked = p;
    return picked;
  };
};

export interface AbsenceCount {
  absentDays: number;
  unpaidLeaveDays: number;
  halfDays: number;
  /** Sum of (deducted day units / that day's salary calculation days) — multiply by monthly pay for the deduction. */
  deductionFactor: number;
}

/**
 * Deductible absence on the employee's working days in [from, until]:
 *   no record ............ absent (unless that day's policy is "Always Present")
 *   Absent ............... 1 day
 *   Leave (unpaid type) .. 1 day;  paid leave .. 0
 *   Half-day ............. 0.5 day, unless it's a PAID half-day leave
 * Shared by payroll and the final settlement.
 */
const countAbsence = async (
  employee: Parameters<typeof isWorkingDay>[0],
  employeeId: unknown,
  from: Date,
  until: Date,
  scope: TenantScope,
  policyOn: (day: Date) => PolicyDoc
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
const r2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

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
 *    x the policy's deductionPerMinute; a manager-approved late/early day is
 *    excused when the policy says approval makes it a full day.
 *  - Tax and PF from the Salary percentages on what was actually earned.
 *  - Loans: only the installment actually DUE by month end, at its exact
 *    amount, and only if still unpaid.
 *
 * Returns null for someone not employed at all during the month or not
 * found — the caller leaves them out instead of writing a zero line.
 */
const computeLine = async (
  employeeId: mongoose.Types.ObjectId,
  month: string,
  scope: TenantScope,
  override: LineOverride = {}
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
  const policyOn = await loadPolicyPicker(lastDay, scope);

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

  const monthAttendance = await AttendanceModel.find({
    employeeId,
    ...inTenant(scope),
    date: { $gte: windowStart, $lte: windowEnd },
  }).lean();

  // Absence over the working days already past (future days can't be
  // absent), each day under the policy in effect that day.
  const today = todayCalendarDate();
  const countUntil = windowEnd < today ? windowEnd : today;
  const absence = await countAbsence(employee, employeeId, windowStart, countUntil, scope, policyOn);
  const { absentDays, unpaidLeaveDays, halfDays } = absence;
  const attendanceDeduction = r2(absence.deductionFactor * salary.basic);

  // Late / early beyond grace, at the rate of the policy in effect that day.
  // A manager-approved day is excused when that policy turns approval into
  // a full day.
  let lateMinutes = 0;
  let lateDeduction = 0;
  for (const rec of monthAttendance) {
    // Only Present days: a Half-day is already deducted as half a day, so
    // its short hours must not be charged again as early leave.
    if (rec.leaveId || rec.status !== "Present") continue;
    const rules = policyOn(toCalendarDate(rec.date as Date))?.rules || {};
    if (rules.alwaysPresent) continue;
    const lateExcused = rules.managerApprovalEnabled && rules.managerLateFullDay && rec.lateApproved;
    const earlyExcused = rules.managerApprovalEnabled && rules.managerEarlyFullDay && rec.earlyApproved;
    const minutes = (lateExcused ? 0 : rec.lateMinutes || 0) + (earlyExcused ? 0 : rec.earlyLeaveMinutes || 0);
    lateMinutes += minutes;
    lateDeduction += minutes * (rules.deductionPerMinute || 0);
  }
  lateDeduction = r2(lateDeduction);

  const overtimeRate = designation?.overtimeRate || 0;
  const overtimeOverride = numOrUndef(override.overtimeHours);
  const overtimeHours =
    overtimeOverride ?? r2(monthAttendance.reduce((sum, r) => sum + (r.overtimeHours || 0), 0));
  const overtime = r2(overtimeHours * overtimeRate);

  const bonus = Number(override.bonus) || 0;
  const arrears = Number(override.arrears) || 0;
  const grossEarnings = r2(basic + hra + medical + transport + food + mobile + travel + otherAllowances + overtime + bonus + arrears);
  const earned = r2(grossEarnings - attendanceDeduction - lateDeduction);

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

  // Tax: the Salary tax % of what was actually earned (fixed amount when no %).
  const d = salary.deductions;
  const incomeTax = salary.tax_percentage > 0 ? r2((Math.max(0, earned) * salary.tax_percentage) / 100) : prorate(d.tax || 0);
  const insurance = prorate(d.insurance_deduction || 0);
  const advance = prorate(d.advance_salary || 0);
  const otherDeductions = prorate(d.other_deductions || 0);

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
  const otherTotal = r2(pfEmployee + incomeTax + insurance + advance + attendanceDeduction + lateDeduction + otherDeductions);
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
    employedDays, daysInMonth, absentDays, unpaidLeaveDays, halfDays, lateMinutes, lateDeduction,
    loanInstallments,
    totalDeductions,
    netPay,
    employerCost,
    paymentStatus: "Pending",
    paymentDate: null,
    paymentRef: null,
    departmentId: (employee.departmentId as mongoose.Types.ObjectId) || null,
    bankName: salary.bank_name,
    bankBranch: salary.branch_name,
    bankAccountNo: salary.account_no,
  };
};

const sumTotals = (lines: IPayrollLine[]) => ({
  totalGross: lines.reduce((s, l) => s + (l.grossEarnings || 0), 0),
  totalDeductions: lines.reduce((s, l) => s + (l.totalDeductions || 0), 0),
  totalNet: lines.reduce((s, l) => s + (l.netPay || 0), 0),
  totalEmployerCost: lines.reduce((s, l) => s + (l.employerCost || 0), 0),
});

// Any non-Cancelled run for the same month that already covers one of
// these employees blocks a new run — without this, two runs for the same
// employee/month could each independently reach markAsPaid and each post
// its own full-amount `Dr 5000 / Cr 1010` journal entry (and each mark the
// same loan installments/PF contribution paid a second time).
const hasOverlappingRun = async (
  month: string,
  employeeIds: string[],
  scope: TenantScope
): Promise<boolean> => {
  const existing = await PayrollRunModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    month,
    status: { $nin: ["Cancelled", "Reversed"] },
    "employees.employeeId": { $in: employeeIds.map((id) => new mongoose.Types.ObjectId(id)) },
  }).select("_id").lean();
  return Boolean(existing);
};

const create = async (data: CreateRunInput, scope: TenantScope, createdBy: string): Promise<RunResult> => {
  if (!data.employeeIds?.length) return { errorCode: "no_employees", result: null };
  if (!validMonth(data.month)) return { errorCode: "invalid_month", result: null };
  if (data.overrides && (typeof data.overrides !== "object" || !Object.values(data.overrides).every(validOverride))) {
    return { errorCode: "invalid_override", result: null };
  }
  if (await hasOverlappingRun(data.month, data.employeeIds, scope)) {
    return { errorCode: "duplicate_run", result: null };
  }

  const lines: IPayrollLine[] = [];
  const skippedIds: string[] = [];
  for (const id of data.employeeIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) continue;
    const line = await computeLine(new mongoose.Types.ObjectId(id), data.month, scope, data.overrides?.[id]);
    // Unknown ids and people not employed during the month get no line
    // (previously a zero line was written for them).
    if (line) lines.push(line);
    else skippedIds.push(id);
  }
  // Tell HR who was left out (e.g. joined after the month) instead of dropping them silently.
  const skippedEmployees = skippedIds.length
    ? (
        await EmployeeModel.find({ _id: { $in: skippedIds }, ...inTenant(scope) })
          .select("first_name last_name employeeCode")
          .lean()
      ).map((e) => `${`${e.first_name || ""} ${e.last_name || ""}`.trim()}${e.employeeCode ? ` (${e.employeeCode})` : ""}`)
    : [];
  if (!lines.length) return { errorCode: "no_employees", result: null };
  const negative = await negativeNetNames(lines);
  if (negative.length) return { errorCode: "negative_net_pay", result: null, negativeEmployees: negative };

  const runNumber = await generateRunNumber(scope);
  const run = await PayrollRunModel.create({
    runNumber,
    month: data.month,
    status: "Draft",
    employees: lines,
    ...sumTotals(lines),
    notes: data.notes || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(run), skippedEmployees };
};

const recomputeLine = async (
  id: string,
  employeeId: string,
  override: LineOverride,
  filter: Record<string, unknown>,
  scope: TenantScope
): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Draft") return { errorCode: "invalid_status", result: null };
  if (!mongoose.Types.ObjectId.isValid(employeeId)) return { errorCode: "not_found", result: null };
  if (!validOverride(override)) return { errorCode: "invalid_override", result: null };
  const current = (run.employees || []).find((l) => String(l.employeeId) === employeeId);
  if (!current) return { errorCode: "not_found", result: null };

  // Keep what HR already entered on this line — editing overtime used to
  // wipe the bonus (and vice versa) because only the field just sent was
  // passed to the recompute.
  const merged: LineOverride = {
    bonus: numOrUndef(override.bonus) ?? (current.bonus || 0),
    arrears: numOrUndef(override.arrears) ?? (current.arrears || 0),
    overtimeHours: numOrUndef(override.overtimeHours) ?? (current.overtimeOverride ?? undefined),
  };
  const newLine = await computeLine(new mongoose.Types.ObjectId(employeeId), run.month || "", scope, merged);
  if (!newLine) return { errorCode: "no_employees", result: null };
  const negative = await negativeNetNames([newLine]);
  if (negative.length) return { errorCode: "negative_net_pay", result: null, negativeEmployees: negative };
  run.employees = (run.employees || []).map((l) => (String(l.employeeId) === employeeId ? newLine : l));
  Object.assign(run, sumTotals(run.employees));
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const submitForApproval = async (id: string, filter: Record<string, unknown>): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Draft") return { errorCode: "invalid_status", result: null };
  run.status = "Pending Approval";
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const approve = async (id: string, filter: Record<string, unknown>, approverId: string): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Pending Approval") return { errorCode: "invalid_status", result: null };
  if (await blockedByMakerChecker(run, run.createdBy, approverId)) return { errorCode: "maker_checker", result: null };
  run.status = "Approved";
  run.approvedBy = new mongoose.Types.ObjectId(approverId);
  run.approvedOn = new Date();
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const reject = async (id: string, filter: Record<string, unknown>, reason?: string): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Pending Approval") return { errorCode: "invalid_status", result: null };
  run.status = "Draft";
  run.notes = reason || run.notes || null;
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const process_ = async (id: string, filter: Record<string, unknown>): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Approved") return { errorCode: "invalid_status", result: null };
  run.status = "Processing";
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const sumBy = (lines: IPayrollLine[], pick: (l: IPayrollLine) => number): number =>
  Math.round(lines.reduce((s, l) => s + (Number(pick(l)) || 0), 0) * 100) / 100;

/**
 * The run's full accounting (HR audit A1/A2/A4) as ONE balanced entry —
 * previously only `Dr 5000 / Cr 1010 = net` was posted, so tax, PF and loan
 * recoveries never reached the GL:
 *
 *   Dr 5000 Salaries      gross earned (gross - attendance - late deductions)
 *   Dr 5100 PF Expense    employer PF share
 *     Cr 1010 Bank        net pay
 *     Cr 2150 Tax Payable income tax withheld
 *     Cr 2100 PF Payable  employee + employer PF
 *     Cr 1200 Loans Rec.  principal of installments recovered
 *     Cr 4200 Interest    interest of installments recovered
 *     Cr 2160 Deductions  insurance / advance / other withholdings, plus any
 *                         loan withholding no open installment absorbed
 *
 * Debits = gross - attendance + employer PF = credits, by construction of
 * netPay in computeLine.
 */
const buildPayrollJournalLines = (lines: IPayrollLine[], paidInstallments: PaidInstallmentRef[]) => {
  const earned = sumBy(lines, (l) => (l.grossEarnings || 0) - (l.attendanceDeduction || 0) - (l.lateDeduction || 0));
  const pfEmployer = sumBy(lines, (l) => l.pfEmployer || 0);
  const pfEmployee = sumBy(lines, (l) => l.pfEmployee || 0);
  const net = sumBy(lines, (l) => l.netPay || 0);
  const tax = sumBy(lines, (l) => l.incomeTax || 0);
  const otherWithheld = sumBy(lines, (l) => (l.insurance || 0) + (l.advance || 0) + (l.otherDeductions || 0));
  const loanWithheld = sumBy(lines, (l) => l.loanDeduction || 0);
  const principal = Math.round(paidInstallments.reduce((s, p) => s + p.principal, 0) * 100) / 100;
  const interest = Math.round(paidInstallments.reduce((s, p) => s + p.interest, 0) * 100) / 100;
  // Withheld for a loan but no unpaid installment was left to apply it to
  // (e.g. closed by hand after the run was computed) — owed back to the
  // employee, so it is held as a liability rather than dropped.
  const loanUnapplied = Math.max(0, Math.round((loanWithheld - principal - interest) * 100) / 100);
  // An installment bigger than what was withheld (last-installment rounding)
  // — the difference is recognised against salary expense so the entry
  // stays balanced; it is at most a few cents/units.
  const loanOverApplied = Math.max(0, Math.round((principal + interest - loanWithheld) * 100) / 100);

  return [
    { code: "5000", debit: earned + loanOverApplied },
    { code: "5100", debit: pfEmployer },
    { code: "1010", credit: net },
    { code: "2150", credit: tax },
    { code: "2100", credit: pfEmployee + pfEmployer },
    { code: "1200", credit: principal },
    { code: "4200", credit: interest },
    { code: "2160", credit: otherWithheld + loanUnapplied },
  ];
};

// Principal / interest for the installments a line recorded, read from the
// loan schedule (the split isn't stored on the payroll line).
const refsForInstallments = async (
  items: { loanId?: unknown; installmentNo?: number | null }[]
): Promise<PaidInstallmentRef[]> => {
  const refs: PaidInstallmentRef[] = [];
  for (const item of items) {
    if (!item.loanId || !item.installmentNo) continue;
    const loan = await LoanModel.findById(item.loanId).select("emiSchedule").lean();
    const row = (loan?.emiSchedule || []).find((r) => r.installmentNo === item.installmentNo);
    if (!row) continue;
    refs.push({ loanId: String(item.loanId), installmentNo: item.installmentNo, ...splitInstallment(row) });
  }
  return refs;
};

const markAsPaid = async (id: string, filter: Record<string, unknown>, actorId: string, payEarly = false): Promise<RunResult> => {
  const before = await findRun(id, filter);
  if (!before) return { errorCode: "not_found", result: null };
  if (await blockedByMakerChecker(before, before.createdBy, actorId)) return { errorCode: "maker_checker", result: null };
  // Absences are counted only up to the day the lines were calculated, so a
  // run needs an explicit "pay early" confirmation before the last day of its
  // month (e.g. salary disbursed ahead of a holiday).
  if (!payEarly && before.month && MONTH_RE.test(String(before.month))) {
    const [y, m] = String(before.month).split("-").map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    if (new Date().toISOString().slice(0, 10) < lastDay) {
      throw new Error(`VALIDATION:This month isn't over yet. Payroll for ${before.month} can be paid from ${lastDay} — or confirm \"pay early\" to disburse before the month ends.`);
    }
  }
  const priorStatus = before.status;
  const now = new Date();
  // Atomic claim — only one concurrent request can move the run to Paid,
  // so the journal/PF/loan side effects below can never run twice.
  const claim = await claimTransition<IPayrollRunModel>(
    PayrollRunModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Processing", "Approved"],
    { status: "Paid", processedOn: now }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const run = claim.doc;

  const tenant = { adminId: run.adminId ? String(run.adminId) : null, merchantId: run.merchantId ? String(run.merchantId) : null };

  // Loan installments are marked paid FIRST so the journal can credit 1200
  // (principal) and 4200 (interest) with what was really settled — the
  // atomic per-installment update means a concurrent manual repayment of
  // the same installment can't also succeed. Reverted if the journal fails.
  const paidInstallments: PaidInstallmentRef[] = [];
  let postedLines: { code: string; debit?: number; credit?: number }[] = [];
  let interestCredits: PayrollInterestCredit[] = [];
  let journalPosted = false;
  try {
    for (const line of run.employees || []) {
      if (!line.employeeId || !line.loanDeduction) continue;
      if (line.loanInstallments?.length) {
        // Exactly the installments this line withheld. One already paid by
        // hand since the run was computed is skipped here — its withholding
        // then lands in 2160 (owed back to the employee), never paid twice.
        const refs = await refsForInstallments(line.loanInstallments);
        paidInstallments.push(...(await payInstallmentsOnExit(refs, now)));
      } else {
        // Lines computed before installments were tracked per line.
        paidInstallments.push(...(await markNextInstallmentsPaidFromPayroll(String(line.employeeId), now, tenant)));
      }
    }
    postedLines = buildPayrollJournalLines(run.employees || [], paidInstallments);
    // PF interest for the employees paid in THIS run (policy frequency:
    // monthly = every run, yearly = December run), in the same journal so a
    // reversal mirrors it.
    const interest = await creditInterestForPayroll(
      (run.employees || []).filter((l) => l.employeeId).map((l) => String(l.employeeId)),
      run.month || "",
      tenant,
      actorId,
      String(run._id)
    );
    interestCredits = interest.credits;
    if (interest.total > 0) {
      postedLines.push({ code: "5100", debit: interest.total }, { code: "2100", credit: interest.total });
    }
    await postMultiLineJournal({
      tenant,
      createdBy: actorId,
      date: now,
      memo: `Payroll Run ${run.runNumber || ""} (${run.month || ""})`,
      lines: postedLines,
    });
    journalPosted = true;
  } finally {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!journalPosted && !inTransaction()) {
      await revertPayrollInterest(interestCredits);
      await revertPayrollInstallments(paidInstallments);
      await releaseTransition(PayrollRunModel, run._id, { status: priorStatus, processedOn: null });
    }
  }

  run.employees = (run.employees || []).map((l) => ({
    ...l,
    paymentStatus: "Paid" as const,
    paymentDate: now,
    paymentRef: `${run.runNumber || "PAY"}-${String(l.employeeId).slice(-6).toUpperCase()}`,
  }));
  // Kept so the run can later be reversed exactly.
  run.postedJournal = postedLines.map((l) => ({ code: l.code, debit: r2(l.debit || 0), credit: r2(l.credit || 0) }));
  run.loanSettlements = paidInstallments.map((p) => ({ ...p }));
  await run.save();

  // Getting paid IS the PF contribution event — post one per employee so
  // the Employee Detail page's Provident Fund tab actually reflects this
  // run, using the amounts already computed on the line (never a fresh
  // policy-rate calculation).
  for (const line of run.employees || []) {
    if (!line.employeeId) continue;
    await postContributionFromPayroll(
      String(line.employeeId),
      run.month || "",
      line.basic || 0,
      line.pfEmployee || 0,
      line.pfEmployer || 0,
      line.pfPercentage || 0,
      line.pfEmployerMultiplier ?? 1,
      tenant,
      actorId
    );
  }

  return { errorCode: "success", result: mapDbToDto(run) };
};

/**
 * Undo a Paid run (HR audit Phase 3) — previously the only way out of a
 * mistake was a hand-written journal. Posts the exact mirror of the journal
 * the run posted, takes back the PF contributions it credited and re-opens
 * the loan installments it settled. The month can then be run again.
 * Only runs paid with the stored split journal qualify (older net-only runs
 * have nothing exact to mirror). Refused when an employee has already
 * withdrawn the PF this run credited.
 */
const reverse = async (
  id: string,
  filter: Record<string, unknown>,
  actorId: string,
  reason?: string
): Promise<RunResult> => {
  const before = await findRun(id, filter);
  if (!before) return { errorCode: "not_found", result: null };
  if (before.status !== "Paid") return { errorCode: "invalid_status", result: null };
  if (!before.postedJournal?.length) return { errorCode: "not_reversible", result: null };
  if (await employeesRelyingOnRun(before)) return { errorCode: "settled_exit", result: null };

  const tenant = { adminId: before.adminId ? String(before.adminId) : null, merchantId: before.merchantId ? String(before.merchantId) : null };
  const month = before.month || "";

  // PF this run credited must still be in the accounts.
  const pfRows = await PFContributionModel.find({
    month,
    status: "Payroll",
    adminId: before.adminId,
    merchantId: before.merchantId,
    employeeId: { $in: (before.employees || []).map((l) => l.employeeId) },
  } as any).lean();
  const runInterest = await interestCreditsOfRun(String(before._id));
  const takeBack = new Map<string, number>();
  for (const row of pfRows) takeBack.set(String(row.employeeId), (row.totalContribution || 0));
  for (const c of runInterest) takeBack.set(c.employeeId, (takeBack.get(c.employeeId) || 0) + c.amount);
  for (const [employeeId, amount] of takeBack) {
    const account = await PFAccountModel.findOne({ employeeId, adminId: before.adminId, merchantId: before.merchantId })
      .select("currentBalance")
      .lean();
    if ((account?.currentBalance || 0) < amount - 0.005) return { errorCode: "pf_already_withdrawn", result: null };
  }

  const now = new Date();
  const claim = await claimTransition<IPayrollRunModel>(
    PayrollRunModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Paid"],
    { status: "Reversed", reversedOn: now, reversedBy: new mongoose.Types.ObjectId(actorId), reversalReason: reason || null }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const run = claim.doc;

  try {
    await postReversal({
      tenant,
      createdBy: actorId,
      date: now,
      memo: `Reversal of Payroll Run ${run.runNumber || ""} (${month})${reason ? ` — Reason: ${reason}` : ""}`,
      reversalReason: reason || null,
      lines: (run.postedJournal || []).map((l) => ({ code: l.code || "", debit: l.credit || 0, credit: l.debit || 0 })),
    });
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) await releaseTransition(PayrollRunModel, run._id, { status: "Paid", reversedOn: null, reversedBy: null, reversalReason: null });
    throw err;
  }

  for (const row of pfRows) {
    await PFAccountModel.updateOne(
      { employeeId: row.employeeId, adminId: run.adminId, merchantId: run.merchantId },
      {
        $inc: {
          currentBalance: -(row.totalContribution || 0),
          totalEmployeeContrib: -(row.employeeContribution || 0),
          totalEmployerContrib: -(row.employerContribution || 0),
        },
      }
    );
    await PFContributionModel.deleteOne({ _id: row._id });
  }
  await revertPayrollInterest(runInterest);
  await revertPayrollInstallments(
    (run.loanSettlements || []).map((s) => ({
      loanId: String(s.loanId),
      installmentNo: s.installmentNo || 0,
      principal: s.principal || 0,
      interest: s.interest || 0,
    }))
  );

  run.employees = (run.employees || []).map((l) => ({ ...l, paymentStatus: "Reversed" as const }));
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const cancel = async (id: string, filter: Record<string, unknown>): Promise<RunResult> => {
  const existing = await findRun(id, filter);
  if (!existing) return { errorCode: "not_found", result: null };
  if (await employeesRelyingOnRun(existing)) return { errorCode: "settled_exit", result: null };
  // Atomic so a cancel racing a markAsPaid can never overwrite "Paid" after
  // its journal has already posted.
  const claim = await claimTransition<IPayrollRunModel>(
    PayrollRunModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Draft", "Pending Approval", "Approved", "Processing"],
    { status: "Cancelled" }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  return { errorCode: "success", result: mapDbToDto(claim.doc) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: PayrollRunListOptions = {}
): Promise<{ totalCount: number; result: payrollRunDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["runNumber"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status", month: "month" }),
  };
  const data = await PayrollRunModel.find(query).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await PayrollRunModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<payrollRunDto | null> => {
  const data = await findRun(id, filter);
  if (!data) return null;
  const dto = mapDbToDto(data) as payrollRunDto & { approvedByName?: string | null };
  dto.approvedByName = dto.approvedBy ? await lookupActorName(String(dto.approvedBy)) : null;
  await enrichLines(dto.employees || [], {
    adminId: data.adminId ? String(data.adminId) : null,
    merchantId: data.merchantId ? String(data.merchantId) : null,
  });
  return dto;
};

/**
 * Fills each line's employee name / code, department name and bank details
 * on the server — the pages used to match lines against a client-side
 * employee list capped at 1000. The department is the one saved on the line
 * when it was computed (older lines: the employee's current one); bank
 * details likewise fall back to the employee's current salary record.
 */
const enrichLines = async (lines: payrollLineDto[], scope: TenantScope): Promise<void> => {
  const ids = lines.map((l) => l.employeeId).filter(Boolean) as string[];
  if (!ids.length) return;
  const employees = await EmployeeModel.find({ _id: { $in: ids }, ...inTenant(scope) })
    .select("first_name last_name employeeCode departmentId")
    .lean();
  const empById = new Map(employees.map((e) => [String(e._id), e]));
  const deptIds = new Set<string>();
  for (const l of lines) {
    const dept = l.departmentId || (empById.get(String(l.employeeId))?.departmentId ? String(empById.get(String(l.employeeId))!.departmentId) : null);
    if (dept) deptIds.add(dept);
  }
  const departments = await DepartmentModel.find({ _id: { $in: [...deptIds] }, ...inTenant(scope) }).select("name").lean();
  const deptName = new Map(departments.map((d) => [String(d._id), d.name || null]));
  const missingBank = lines.filter((l) => !l.bankAccountNo).map((l) => l.employeeId);
  const salaries = missingBank.length
    ? await SalaryModel.find({ employeeId: { $in: missingBank }, ...inTenant(scope) } as any)
        .sort({ effective_from: -1, _id: -1 })
        .select("employeeId bank_name branch_name account_no")
        .lean()
    : [];
  const bankByEmp = new Map<string, (typeof salaries)[number]>();
  for (const sRec of salaries) if (!bankByEmp.has(String(sRec.employeeId))) bankByEmp.set(String(sRec.employeeId), sRec);
  for (const l of lines) {
    const emp = empById.get(String(l.employeeId));
    l.employeeName = emp ? `${emp.first_name || ""} ${emp.last_name || ""}`.trim() || null : null;
    l.employeeCode = emp?.employeeCode || null;
    if (!l.departmentId && emp?.departmentId) l.departmentId = String(emp.departmentId);
    l.departmentName = l.departmentId ? deptName.get(l.departmentId) || null : null;
    if (!l.bankAccountNo) {
      const bank = bankByEmp.get(String(l.employeeId));
      l.bankName = bank?.bank_name || null;
      l.bankBranch = bank?.branch_name || null;
      l.bankAccountNo = bank?.account_no || null;
    }
  }
};

// One employee's line across every real payroll run that included them —
// this is what "paid" or "pending" actually means (a run's own processing
// status), not the Salary record's own payment_status field.
const getByEmployee = async (
  employeeId: string,
  filter: Record<string, unknown>
): Promise<payrollEmployeeHistoryDto[]> => {
  const runs = await PayrollRunModel.find({
    ...filter,
    isDeleted: { $ne: true },
    "employees.employeeId": employeeId,
    // Draft (not yet submitted, numbers can still change) and Cancelled
    // (voided, never actually processed) aren't real salary history — only
    // runs that at least reached approval represent genuine paid/pending pay.
    // Reversed runs are undone (the month is usually run again) — listing
    // them showed the same month twice.
    status: { $in: REAL_RUN_STATUSES },
  } as any).sort({ month: -1 }).lean();

  const history: payrollEmployeeHistoryDto[] = [];
  for (const run of runs) {
    const line = (run.employees || []).find((l) => String(l.employeeId) === employeeId);
    if (!line) continue;
    history.push({
      runId: String(run._id),
      runNumber: run.runNumber || null,
      month: run.month || null,
      runStatus: run.status || null,
      line: mapLine(line),
    });
  }
  return history;
};

export interface FlattenedPayrollLine {
  runId: string;
  month: string | null;
  employeeId: string;
  line: ReturnType<typeof mapLine>;
}

// Runs that stand for real pay: submitted at least, and not cancelled or
// reversed.
const REAL_RUN_STATUSES = ["Pending Approval", "Approved", "Processing", "Paid"];

export interface PayrollLineFilter {
  fromMonth?: string;
  toMonth?: string;
  departmentId?: string;
  employeeId?: string;
  /** Only runs that were actually paid. */
  paidOnly?: boolean;
}

const MONTH_ONLY = /^\d{4}-(0[1-9]|1[0-2])$/;
const toObjectId = (id: string, label: string) => {
  if (!mongoose.Types.ObjectId.isValid(id)) invalid(`${label} is not valid.`);
  return new mongoose.Types.ObjectId(id);
};

/**
 * Pipeline: one row per employee line of every real run in range, with the
 * employee and the department the line belongs to (saved on the line,
 * else the employee's current one).
 */
const linePipeline = (filter: Record<string, unknown>, opts: PayrollLineFilter): mongoose.PipelineStage[] => {
  if (opts.fromMonth && !MONTH_ONLY.test(opts.fromMonth)) invalid("From month must be YYYY-MM.");
  if (opts.toMonth && !MONTH_ONLY.test(opts.toMonth)) invalid("To month must be YYYY-MM.");
  if (opts.fromMonth && opts.toMonth && opts.fromMonth > opts.toMonth) invalid("From month must be on or before To month.");
  const month: Record<string, string> = {};
  if (opts.fromMonth) month.$gte = opts.fromMonth;
  if (opts.toMonth) month.$lte = opts.toMonth;
  const stages: mongoose.PipelineStage[] = [
    {
      $match: {
        ...toAggregateFilter({ ...filter }),
        isDeleted: { $ne: true },
        status: opts.paidOnly ? "Paid" : { $in: REAL_RUN_STATUSES },
        ...(Object.keys(month).length ? { month } : {}),
      },
    },
    { $unwind: "$employees" },
  ];
  if (opts.employeeId) stages.push({ $match: { "employees.employeeId": toObjectId(opts.employeeId, "Employee") } });
  stages.push(
    { $lookup: { from: "employee", localField: "employees.employeeId", foreignField: "_id", as: "emp" } },
    { $addFields: { emp: { $arrayElemAt: ["$emp", 0] } } },
    { $addFields: { lineDepartmentId: { $ifNull: ["$employees.departmentId", "$emp.departmentId"] } } }
  );
  if (opts.departmentId) stages.push({ $match: { lineDepartmentId: toObjectId(opts.departmentId, "Department") } });
  return stages;
};

export interface FlattenedPayrollLine {
  runId: string;
  rowId: string;
  runNumber: string | null;
  month: string | null;
  runStatus: string | null;
  employeeId: string;
  employeeName: string | null;
  employeeCode: string | null;
  departmentId: string | null;
  departmentName: string | null;
  line: ReturnType<typeof mapLine>;
}

// Every employee's line across every real run, flattened, filtered and
// paginated in the database (it used to load every run into memory).
const getAllEmployeesHistory = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  opts: PayrollLineFilter = {}
): Promise<{ totalCount: number; result: FlattenedPayrollLine[] }> => {
  const startIndex = (page - 1) * limit;
  const [out] = await PayrollRunModel.aggregate([
    ...linePipeline(filter, opts),
    { $lookup: { from: "department", localField: "lineDepartmentId", foreignField: "_id", as: "dept" } },
    { $sort: { month: -1, "emp.first_name": 1, _id: 1 } },
    {
      $facet: {
        rows: [{ $skip: startIndex }, { $limit: limit }],
        count: [{ $count: "n" }],
      },
    },
  ]);
  const rows = (out?.rows || []) as any[];
  return {
    totalCount: out?.count?.[0]?.n || 0,
    result: rows.map((r) => ({
      runId: String(r._id),
      rowId: `${String(r._id)}-${String(r.employees.employeeId)}`,
      runNumber: r.runNumber || null,
      month: r.month || null,
      runStatus: r.status || null,
      employeeId: String(r.employees.employeeId),
      employeeName: r.emp ? `${r.emp.first_name || ""} ${r.emp.last_name || ""}`.trim() || null : null,
      employeeCode: r.emp?.employeeCode || null,
      departmentId: r.lineDepartmentId ? String(r.lineDepartmentId) : null,
      departmentName: r.dept?.[0]?.name || null,
      line: mapLine(r.employees),
    })),
  };
};

// Totals of one group of payroll lines (employer cost = earned + employer
// PF, the same rule as the mapper).
const TOTALS_GROUP = {
  lines: { $sum: 1 },
  gross: { $sum: { $ifNull: ["$employees.grossEarnings", 0] } },
  absenceLate: { $sum: { $add: [{ $ifNull: ["$employees.attendanceDeduction", 0] }, { $ifNull: ["$employees.lateDeduction", 0] }] } },
  pfEmployee: { $sum: { $ifNull: ["$employees.pfEmployee", 0] } },
  pfEmployer: { $sum: { $ifNull: ["$employees.pfEmployer", 0] } },
  incomeTax: { $sum: { $ifNull: ["$employees.incomeTax", 0] } },
  insurance: { $sum: { $ifNull: ["$employees.insurance", 0] } },
  loanDeduction: { $sum: { $ifNull: ["$employees.loanDeduction", 0] } },
  advance: { $sum: { $ifNull: ["$employees.advance", 0] } },
  otherDeductions: { $sum: { $ifNull: ["$employees.otherDeductions", 0] } },
  totalDeductions: { $sum: { $ifNull: ["$employees.totalDeductions", 0] } },
  netPay: { $sum: { $ifNull: ["$employees.netPay", 0] } },
};

const finishTotals = (g: any) => {
  const r = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
  const earned = r(g.gross - g.absenceLate);
  return {
    lines: g.lines || 0,
    gross: r(g.gross),
    absenceLate: r(g.absenceLate),
    earned,
    pfEmployee: r(g.pfEmployee),
    pfEmployer: r(g.pfEmployer),
    incomeTax: r(g.incomeTax),
    insurance: r(g.insurance),
    loanDeduction: r(g.loanDeduction),
    advance: r(g.advance),
    otherDeductions: r(g.otherDeductions),
    totalDeductions: r(g.totalDeductions),
    netPay: r(g.netPay),
    employerCost: r(earned + (Number(g.pfEmployer) || 0)),
  };
};

/**
 * Payroll reports for a month range: totals per month (cost trend), per
 * department, per employee (year-to-date style statement, incl. tax and
 * PF withheld) and the grand total.
 */
const getPeriodReport = async (filter: Record<string, unknown>, opts: PayrollLineFilter) => {
  if (!opts.fromMonth || !opts.toMonth) invalid("Choose a from and to month.");
  const [fy, fm] = opts.fromMonth!.split("-").map(Number);
  const [ty, tm] = opts.toMonth!.split("-").map(Number);
  if ((ty - fy) * 12 + (tm - fm) > 35) invalid("The range can be at most 36 months.");
  const [out] = await PayrollRunModel.aggregate([
    ...linePipeline(filter, opts),
    {
      $facet: {
        byMonth: [{ $group: { _id: "$month", ...TOTALS_GROUP, employees: { $addToSet: "$employees.employeeId" } } }, { $sort: { _id: 1 } }],
        byDepartment: [
          { $group: { _id: "$lineDepartmentId", ...TOTALS_GROUP, employees: { $addToSet: "$employees.employeeId" } } },
          { $lookup: { from: "department", localField: "_id", foreignField: "_id", as: "dept" } },
        ],
        byEmployee: [
          {
            $group: {
              _id: "$employees.employeeId",
              ...TOTALS_GROUP,
              months: { $addToSet: "$month" },
              first_name: { $first: "$emp.first_name" },
              last_name: { $first: "$emp.last_name" },
              employeeCode: { $first: "$emp.employeeCode" },
            },
          },
          { $sort: { first_name: 1, last_name: 1 } },
        ],
        total: [{ $group: { _id: null, ...TOTALS_GROUP, employees: { $addToSet: "$employees.employeeId" } } }],
      },
    },
  ]);
  return {
    fromMonth: opts.fromMonth,
    toMonth: opts.toMonth,
    paidOnly: Boolean(opts.paidOnly),
    byMonth: (out?.byMonth || []).map((g: any) => ({ month: g._id, headcount: (g.employees || []).length, ...finishTotals(g) })),
    byDepartment: (out?.byDepartment || [])
      .map((g: any) => ({
        departmentId: g._id ? String(g._id) : null,
        departmentName: g.dept?.[0]?.name || null,
        headcount: (g.employees || []).length,
        ...finishTotals(g),
      }))
      .sort((a: any, b: any) => b.employerCost - a.employerCost),
    byEmployee: (out?.byEmployee || []).map((g: any) => ({
      employeeId: String(g._id),
      employeeName: `${g.first_name || ""} ${g.last_name || ""}`.trim() || null,
      employeeCode: g.employeeCode || null,
      months: (g.months || []).length,
      ...finishTotals(g),
    })),
    total: out?.total?.[0]
      ? { headcount: (out.total[0].employees || []).length, ...finishTotals(out.total[0]) }
      : { headcount: 0, ...finishTotals({}) },
  };
};

interface PayrollRunSummary {
  totalRuns: number;
  pendingApproval: number;
  paidRuns: number;
  totalNetPaid: number;
}

// Tenant-wide totals independent of pagination/search — used for the list
// page's stat cards.
const getSummary = async (filter: Record<string, unknown>): Promise<PayrollRunSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const [totalRuns, pendingApproval, paidAgg] = await Promise.all([
    // Cancelled and reversed runs are not real runs.
    PayrollRunModel.countDocuments({ ...base, status: { $nin: ["Cancelled", "Reversed"] } }),
    PayrollRunModel.countDocuments({ ...base, status: "Pending Approval" }),
    PayrollRunModel.aggregate([
      { $match: { ...toAggregateFilter(base), status: "Paid" } },
      { $group: { _id: null, count: { $sum: 1 }, totalNetPaid: { $sum: "$totalNet" } } },
    ]),
  ]);
  const paid = paidAgg[0] || { count: 0, totalNetPaid: 0 };
  return { totalRuns, pendingApproval, paidRuns: paid.count, totalNetPaid: paid.totalNetPaid || 0 };
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const recomputeLineTx = transactional(recomputeLine);
const submitForApprovalTx = transactional(submitForApproval);
const approveTx = transactional(approve);
const rejectTx = transactional(reject);
const processTx = transactional(process_);
const markAsPaidTx = transactional(markAsPaid);
const reverseTx = transactional(reverse);
const cancelTx = transactional(cancel);

export {
  createTx as create,
  recomputeLineTx as recomputeLine,
  submitForApprovalTx as submitForApproval,
  approveTx as approve,
  rejectTx as reject,
  processTx as process,
  markAsPaidTx as markAsPaid,
  reverseTx as reverse,
  cancelTx as cancel,
  getAll,
  getSummary,
  get,
  getByEmployee,
  getAllEmployeesHistory,
  getPeriodReport,
  getPolicyForMonth,
  loadPolicyPicker,
  countAbsence,
  buildPayrollJournalLines,
};
