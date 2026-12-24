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
