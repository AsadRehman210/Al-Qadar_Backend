import { PayrollRunModel,IPayrollRunModel } from "../../model/payroll/payroll-run-model";
import { mapLine } from "../../utility/mapper/payroll/payroll-run-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";

export interface PayrollRunListOptions {
  search?: string;
  status?: string;
  month?: string;
}

export interface LineOverride {
  bonus?: number;
  arrears?: number;
  overtimeHours?: number;
}

export interface LineOptions {
  payType?: "full" | "half" | null;
  deductPast?: boolean | null;
}

/** Salary advances paid to the employee and not yet taken back. */
export const outstandingAdvance = async (employeeId: unknown, scope: TenantScope): Promise<number> => {
  const runs = await PayrollRunModel.find({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    status: "Paid",
    isDeleted: { $ne: true },
    "employees.employeeId": employeeId,
  } as any)
    .select("employees.employeeId employees.advanceGiven employees.advanceRecovered")
    .lean();
  const { ExitModel } = await import("../../model/offboarding/exit-model");
  const exits = await ExitModel.find({ employeeId, adminId: scope.adminId, merchantId: scope.merchantId, status: "Completed" } as any)
    .select("settlement.advanceRecovered")
    .lean();
  let total = 0;
  for (const run of runs) {
    for (const l of run.employees || []) {
      if (String(l.employeeId) === String(employeeId)) total += (l.advanceGiven || 0) - (l.advanceRecovered || 0);
    }
  }
  for (const exit of exits) total -= exit.settlement?.advanceRecovered || 0;
  return Math.max(0, r2(total));
};

export const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

export const findRun = async (id: string, filter: Record<string, unknown>): Promise<IPayrollRunModel | null> =>
  PayrollRunModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });

export const numOrUndef = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));

export interface AbsenceCount {
  absentDays: number;
  unpaidLeaveDays: number;
  halfDays: number;
  /** Sum of (deducted day units / that day's salary calculation days) — multiply by monthly pay for the deduction. */
  deductionFactor: number;
}

export const r2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

export interface PayrollLineFilter {
  fromMonth?: string;
  toMonth?: string;
  departmentId?: string;
  employeeId?: string;
  /** Only runs that were actually paid. */
  paidOnly?: boolean;
}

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
