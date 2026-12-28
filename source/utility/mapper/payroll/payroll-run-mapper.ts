import { payrollRunDto, payrollLineDto } from "../../dtos/payroll/payroll-run-dto";
import { IPayrollRunModel, IPayrollLine } from "../../../model/payroll/payroll-run-model";
import { mapAudit } from "../../helper/audit";

const r2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

/** Pay actually earned: gross less the absence / late deductions (this is
 *  what the payroll journal books to salary expense). */
const earnedOf = (line: IPayrollLine): number =>
  r2((line.grossEarnings || 0) - (line.attendanceDeduction || 0) - (line.lateDeduction || 0));

/** Employer cost = earned pay + employer PF. Recomputed here so runs saved
 *  before the fix (which counted the absence deductions as a cost) read
 *  right too. */
const employerCostOf = (line: IPayrollLine): number => r2(earnedOf(line) + (line.pfEmployer || 0));

const mapLine = (line: IPayrollLine): payrollLineDto => ({
  employeeId: line.employeeId ? String(line.employeeId) : null,
  basic: line.basic ?? 0,
  hra: line.hra ?? 0,
  medical: line.medical ?? 0,
  transport: line.transport ?? 0,
  food: line.food ?? 0,
  mobile: line.mobile ?? 0,
  travel: line.travel ?? 0,
  otherAllowances: line.otherAllowances ?? 0,
  overtimeHours: line.overtimeHours ?? 0,
  overtimeOverride: line.overtimeOverride ?? null,
  overtimeRate: line.overtimeRate ?? 0,
  overtime: line.overtime ?? 0,
  bonus: line.bonus ?? 0,
  arrears: line.arrears ?? 0,
  grossEarnings: line.grossEarnings ?? 0,
  pfEmployee: line.pfEmployee ?? 0,
  pfEmployer: line.pfEmployer ?? 0,
  pfPercentage: line.pfPercentage ?? 0,
  pfEmployerMultiplier: line.pfEmployerMultiplier ?? 1,
  incomeTax: line.incomeTax ?? 0,
  insurance: line.insurance ?? 0,
  loanDeduction: line.loanDeduction ?? 0,
  advance: line.advance ?? 0,
  attendanceDeduction: line.attendanceDeduction ?? 0,
  employedDays: line.employedDays ?? null,
  daysInMonth: line.daysInMonth ?? null,
  absentDays: line.absentDays ?? 0,
  unpaidLeaveDays: line.unpaidLeaveDays ?? 0,
  halfDays: line.halfDays ?? 0,
  lateMinutes: line.lateMinutes ?? 0,
  lateDeduction: line.lateDeduction ?? 0,
  uncollectedDeduction: line.uncollectedDeduction ?? 0,
  otherDeductions: line.otherDeductions ?? 0,
  advanceGiven: line.advanceGiven ?? 0,
  advanceRecovered: line.advanceRecovered ?? 0,
  countedUntil: line.countedUntil || null,
  carriedDeduction: line.carriedDeduction ?? 0,
  carriedDays: line.carriedDays ?? 0,
  totalDeductions: line.totalDeductions ?? 0,
  netPay: line.netPay ?? 0,
  employerCost: employerCostOf(line),
  earnedGross: earnedOf(line),
  departmentId: line.departmentId ? String(line.departmentId) : null,
  bankName: line.bankName || null,
  bankBranch: line.bankBranch || null,
  bankAccountNo: line.bankAccountNo || null,
  paymentStatus: line.paymentStatus || "Pending",
  paymentDate: line.paymentDate || null,
  paymentRef: line.paymentRef || null,
});

const mapDbToDto = (dbModel: IPayrollRunModel): payrollRunDto => ({
  id: dbModel._id ? String(dbModel._id) : "",
  runNumber: dbModel.runNumber || null,
  month: dbModel.month || null,
  // The month isn't over yet: absences were counted only up to the day the
  // lines were computed — the rest of the month is assumed worked.
  monthInProgress: Boolean(dbModel.month) && String(dbModel.month) >= new Date().toISOString().slice(0, 7),
  payType: dbModel.payType || "full",
  deductPast: dbModel.deductPast !== false,
  status: dbModel.status || null,
  employees: (dbModel.employees || []).map(mapLine),
  totalGross: dbModel.totalGross ?? 0,
  totalDeductions: dbModel.totalDeductions ?? 0,
  totalNet: dbModel.totalNet ?? 0,
  totalEmployerCost: r2((dbModel.employees || []).reduce((s, l) => s + employerCostOf(l), 0)),
  totalEarned: r2((dbModel.employees || []).reduce((s, l) => s + earnedOf(l), 0)),
  notes: dbModel.notes || null,
  approvedBy: dbModel.approvedBy ? String(dbModel.approvedBy) : null,
  approvedOn: dbModel.approvedOn || null,
  processedOn: dbModel.processedOn || null,
  reversedOn: dbModel.reversedOn || null,
  reversalReason: dbModel.reversalReason || null,
  // Only runs paid with the full split journal (stored on the run) can be
  // reversed exactly; older net-only runs can't.
  reversible: dbModel.status === "Paid" && Boolean(dbModel.postedJournal?.length),
  adminId: dbModel.adminId ? String(dbModel.adminId) : null,
  merchantId: dbModel.merchantId ? String(dbModel.merchantId) : null,
    ...mapAudit(dbModel),
  createdAt: dbModel.createdAt || null,
  updatedAt: dbModel.updatedAt || null,
});

const mapDbListToDtoList = (dbModels: IPayrollRunModel[]): payrollRunDto[] => dbModels.map(mapDbToDto);

export { mapDbToDto, mapDbListToDtoList, mapLine, earnedOf, employerCostOf };
