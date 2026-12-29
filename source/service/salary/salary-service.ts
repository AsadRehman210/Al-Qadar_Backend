import { invalid, positiveMoney, notBeforeYear2000, MAX_AMOUNT } from "../../utility/helper/input-guard";
import moment from "moment";
import { transactional } from "../../utility/helper/transaction";
import { toCalendarDate } from "../../utility/helper/date-only";
import { SalaryModel, ISalaryAllowances, ISalaryDeductions } from "../../model/salary/salary-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { salaryDto } from "../../utility/dtos/salary/salary-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/salary/salary-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { pickAllowed } from "../../utility/helper/pick";

interface CreateSalaryInput {
  employeeId: string;
  basic_salary: number;
  allowances?: ISalaryAllowances;
  deductions?: ISalaryDeductions;
  tax_percentage?: number;
  pf_percentage?: number;
  bank_name?: string;
  branch_name?: string;
  branch_code?: string;
  account_no?: string;
  ifsc?: string;
  pf_number?: string;
  payment_status?: string;
  payment_date?: string;
  effective_from: string;
  effective_to?: string | null;
  salary_notes?: string;
}

const SALARY_EDITABLE_FIELDS = [
  "basic_salary", "allowances", "deductions", "tax_percentage", "pf_percentage", "bank_name",
  "branch_name", "branch_code", "account_no", "ifsc", "pf_number", "payment_status", "payment_date",
  "salary_notes",
] as const;

type SalaryErrorCode =
  | "success"
  | "not_found"
  | "invalid_employee"
  | "invalid_amount"
  | "invalid_percentage"
  | "negative_component"
  | "negative_net"
  | "invalid_effective_date"
  | "salary_out_of_band";

/**
 * When a Tax % / PF % is set, the fixed tax / provident_fund deduction
 * amounts are derived from it (tax on gross, PF on basic) so the stored
 * record, the salary slip and payroll all agree. Previously the two were
 * entered independently and could disagree.
 */
const deriveDeductions = (
  basic_salary: number,
  allowances: ISalaryAllowances | undefined,
  deductions: ISalaryDeductions | undefined,
  tax_percentage: number | undefined,
  pf_percentage: number | undefined
): ISalaryDeductions | undefined => {
  const out: ISalaryDeductions = { ...(deductions || {}) };
  if (Number(tax_percentage) > 0) out.tax = Math.round((grossOf({ basic_salary, allowances }) * Number(tax_percentage)) / 100);
  if (Number(pf_percentage) > 0) out.provident_fund = Math.round((basic_salary * Number(pf_percentage)) / 100);
  return deductions || Number(tax_percentage) > 0 || Number(pf_percentage) > 0 ? out : deductions;
};

// The employee's designation salary band (min/max gross), when one is set.
const outOfBand = async (employeeId: string, gross: number, scope: Partial<TenantScope>): Promise<boolean> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId }).select("designationId").lean();
  if (!employee?.designationId) return false;
  return outOfDesignationBand(String(employee.designationId), gross, scope);
};

const outOfDesignationBand = async (designationId: string, gross: number, scope: Partial<TenantScope>): Promise<boolean> => {
  const designation = await DesignationModel.findOne({ _id: designationId, ...scope }).select("minSalary maxSalary").lean();
  if (!designation) return false;
  if (Number(designation.minSalary) > 0 && gross < Number(designation.minSalary)) return true;
  if (Number(designation.maxSalary) > 0 && gross > Number(designation.maxSalary)) return true;
  return false;
};

interface SalaryResult {
  errorCode: SalaryErrorCode;
  result: salaryDto | null;
}

const sumOf = (values?: ISalaryAllowances | ISalaryDeductions | null): number => {
  if (!values) return 0;
  return Object.values(values).reduce((sum: number, v) => sum + (Number(v) || 0), 0);
};

const computeTotals = (basic_salary: number, allowances?: ISalaryAllowances, deductions?: ISalaryDeductions) => {
  const gross_salary = grossOf({ basic_salary, allowances });
  const net_salary = gross_salary - sumOf(deductions);
  return { gross_salary, net_salary };
};

const employeeExists = async (employeeId: string, scope: TenantScope): Promise<boolean> => {
  const employee = await EmployeeModel.findOne({
    _id: employeeId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
  }).select("_id").lean();
  return Boolean(employee);
};

const percentOutOfRange = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== "" && (isNaN(Number(v)) || Number(v) < 0 || Number(v) > 100);

const hasNegative = (obj?: object | null): boolean =>
  !!obj && Object.values(obj).some((v) => v !== null && v !== undefined && v !== "" && Number(v) < 0);

/** Shared guards for create/update: percentages within 0–100, no negative component. */
const invalidSalaryInput = (data: Partial<CreateSalaryInput>): SalaryErrorCode | null => {
  if (percentOutOfRange(data.tax_percentage) || percentOutOfRange(data.pf_percentage)) return "invalid_percentage";
  // A word in an amount box used to be saved and counted as nothing.
  for (const group of [data.allowances, data.deductions]) {
    for (const value of Object.values(group || {})) {
      if (value === null || value === undefined || value === "" || typeof value === "object") continue;
      if (!Number.isFinite(Number(value))) invalid("Allowances and deductions must be numbers.");
      if (Number(value) > MAX_AMOUNT) invalid("Allowances and deductions cannot exceed 999,999,999.");
    }
  }
  if (hasNegative(data.allowances) || hasNegative(data.deductions)) return "negative_component";
  return null;
};

const create = async (
  data: CreateSalaryInput,
  scope: TenantScope,
  createdBy: string
): Promise<SalaryResult> => {
  if (!(await employeeExists(data.employeeId, scope))) {
    return { errorCode: "invalid_employee", result: null };
  }
  if (!(data.basic_salary > 0)) {
    return { errorCode: "invalid_amount", result: null };
  }
  const badInput = invalidSalaryInput(data);
  if (badInput) return { errorCode: badInput, result: null };
  positiveMoney(data.basic_salary, "Basic salary");
  notBeforeYear2000(toCalendarDate(data.effective_from).toISOString(), "Effective from date");

  data.deductions = deriveDeductions(data.basic_salary, data.allowances, data.deductions, data.tax_percentage, data.pf_percentage);
  const { gross_salary, net_salary } = computeTotals(data.basic_salary, data.allowances, data.deductions);
  if (net_salary < 0) return { errorCode: "negative_net", result: null };
  if (await outOfBand(data.employeeId, gross_salary, { adminId: scope.adminId, merchantId: scope.merchantId })) {
    return { errorCode: "salary_out_of_band", result: null };
  }

  // Auto-close the employee's current record so there's only ever one row
  // with effective_to: null per employee — the client never has to remember
  // to do this itself. The new record's effective_from must be strictly
  // after the current one's own start, or `dayBefore` lands before it,
  // producing an inverted effective_to < effective_from window on the row
  // being closed (a backdated-correction / fat-finger case previously let
  // through unvalidated).
  const current = await SalaryModel.findOne({
    employeeId: data.employeeId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    effective_to: null,
  });
  // Salary dates are calendar dates: always stored at midnight UTC (never the
  // server's local midnight, which on a UTC+5 server lands on the previous
  // UTC day). The frontend shows them in the user's local time.
  const effectiveFrom = toCalendarDate(data.effective_from);
  if (current) {
    if (!moment.utc(effectiveFrom).isAfter(moment.utc(toCalendarDate(current.effective_from as Date)), "day")) {
      return { errorCode: "invalid_effective_date", result: null };
    }
    const dayBefore = moment.utc(effectiveFrom).subtract(1, "day").toDate();
    current.effective_to = dayBefore;
    await current.save();
  }

  const salary = await SalaryModel.create({
    ...pickAllowed(data, SALARY_EDITABLE_FIELDS),
    employeeId: data.employeeId,
    effective_from: effectiveFrom,
    ...(data.payment_date ? { payment_date: toCalendarDate(data.payment_date) } : {}),
    gross_salary,
    net_salary,
    effective_to: null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  // A hired-from-recruitment employee is fully set up once they have a salary.
  await EmployeeModel.updateOne({ _id: data.employeeId, setupPending: true }, { $set: { setupPending: false } });

  return { errorCode: "success", result: mapDbToDto(salary) };
};

const getCurrent = async (employeeId: string, filter: Record<string, unknown>): Promise<salaryDto | null> => {
  const data = await SalaryModel.findOne({ employeeId, ...filter, effective_to: null }).lean();
  return data ? mapDbToDto(data) : null;
};

const getHistory = async (employeeId: string, filter: Record<string, unknown>): Promise<salaryDto[]> => {
  const data = await SalaryModel.find({ employeeId, ...filter }).sort({ effective_from: -1 }).lean();
  return mapDbListToDtoList(data);
};

const update = async (
  id: string,
  data: Partial<CreateSalaryInput>,
  filter: Record<string, unknown>
): Promise<SalaryResult> => {
  // employeeId / effective_from / effective_to / tenant fields are never
  // editable here — the effective-date chain is maintained only by create()
  // (which auto-closes the previous record), so editing it in place could
  // invert or overlap windows.
  data = pickAllowed(data as CreateSalaryInput, SALARY_EDITABLE_FIELDS);
  if (data.basic_salary !== undefined && !(Number(data.basic_salary) > 0)) {
    return { errorCode: "invalid_amount", result: null };
  }
  if (data.basic_salary !== undefined) positiveMoney(data.basic_salary, "Basic salary");
  const badInput = invalidSalaryInput(data);
  if (badInput) return { errorCode: badInput, result: null };
  const existing = await SalaryModel.findOne({ _id: id, ...filter })
    .select("employeeId basic_salary allowances deductions tax_percentage pf_percentage adminId merchantId")
    .lean();
  if (!existing) {
    return { errorCode: "not_found", result: null };
  }

  const basic_salary = data.basic_salary ?? existing.basic_salary ?? 0;
  const allowances = data.allowances ?? existing.allowances ?? undefined;
  const deductions = deriveDeductions(
    basic_salary,
    allowances,
    data.deductions ?? existing.deductions ?? undefined,
    data.tax_percentage ?? existing.tax_percentage ?? 0,
    data.pf_percentage ?? existing.pf_percentage ?? 0
  );
  if (deductions) data.deductions = deductions;
  const paymentDate = data.payment_date ? { payment_date: toCalendarDate(data.payment_date) } : {};
  const { gross_salary, net_salary } = computeTotals(basic_salary, allowances, deductions);
  if (net_salary < 0) return { errorCode: "negative_net", result: null };
  if (
    existing.employeeId &&
    (await outOfBand(String(existing.employeeId), gross_salary, { adminId: existing.adminId, merchantId: existing.merchantId } as never))
  ) {
    return { errorCode: "salary_out_of_band", result: null };
  }

  const updated = await SalaryModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: { ...data, ...paymentDate, gross_salary, net_salary } },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// ---------------------------------------------------------------------------
// Period-correct salary for payroll / special payments.
//
// Payroll used to take whichever record had effective_to: null — the latest
// one — so running a past month after a raise paid the NEW salary, and a
// future-dated raise leaked into the current month. These helpers resolve
// the record(s) actually in effect during a given month instead, prorating
// by calendar days when the salary changed mid-month.
// ---------------------------------------------------------------------------

export const ALLOWANCE_KEYS = [
  "hra", "medical_allowance", "transport_allowance", "food_allowance",
  "mobile_allowance", "travel_allowance", "other_allowances",
] as const;
export const DEDUCTION_KEYS = [
  "tax", "provident_fund", "loan_deduction", "advance_salary", "insurance_deduction", "other_deductions",
] as const;

type AllowanceKey = (typeof ALLOWANCE_KEYS)[number];
type DeductionKey = (typeof DEDUCTION_KEYS)[number];

export interface PeriodSalary {
  found: boolean;
  basic: number;
  allowances: Record<AllowanceKey, number>;
  deductions: Record<DeductionKey, number>;
  /** basic + every allowance — the same gross the Salary screen shows. */
  gross: number;
  pf_percentage: number;
  tax_percentage: number;
  /** Bank details on the record in effect at month end (for the transfer list). */
  bank_name: string | null;
  branch_name: string | null;
  account_no: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Gross for one salary record: basic + all allowances (single shared rule). */
export const grossOf = (salary: { basic_salary?: number | null; allowances?: ISalaryAllowances | null } | null | undefined): number =>
  Number(salary?.basic_salary || 0) + ALLOWANCE_KEYS.reduce((s, k) => s + (Number(salary?.allowances?.[k]) || 0), 0);

/**
 * Salary in effect for `month` ("YYYY-MM"), prorated across mid-month
 * changes. Segments are delimited by effective_from only (each record runs
 * until the next record's start), which avoids the local-vs-UTC ambiguity
 * of the stored effective_to. The first record in effect at month start
 * covers the month from day 1; days before an employee's very first salary
 * record are NOT prorated away here (joining-date proration is separate).
 */
export const getSalaryForMonth = async (
  employeeId: unknown,
  month: string,
  tenant: { adminId: unknown; merchantId: unknown }
): Promise<PeriodSalary> => {
  const [y, m] = month.split("-").map(Number);
  const monthStart = Date.UTC(y, (m || 1) - 1, 1);
  const monthEnd = Date.UTC(y, m || 1, 1); // exclusive
  const daysInMonth = Math.round((monthEnd - monthStart) / DAY_MS);

  const records = await SalaryModel.find({
    employeeId,
    adminId: tenant.adminId,
    merchantId: tenant.merchantId,
    effective_from: { $lt: new Date(monthEnd) },
  } as any)
    .sort({ effective_from: 1, _id: 1 })
    .lean();

  // Legacy duplicates sharing one effective_from: the last-created wins.
  const byStart = new Map<number, (typeof records)[number]>();
  for (const r of records) byStart.set(new Date(r.effective_from as Date).getTime(), r);
  const ordered = [...byStart.entries()].sort((a, b) => a[0] - b[0]);

  const empty: PeriodSalary = {
    found: false,
    basic: 0,
    allowances: Object.fromEntries(ALLOWANCE_KEYS.map((k) => [k, 0])) as Record<AllowanceKey, number>,
    deductions: Object.fromEntries(DEDUCTION_KEYS.map((k) => [k, 0])) as Record<DeductionKey, number>,
    gross: 0,
    pf_percentage: 0,
    tax_percentage: 0,
    bank_name: null,
    branch_name: null,
    account_no: null,
  };
  if (!ordered.length) return empty;

  // Index of the record in effect on day 1 (latest start <= monthStart), or
  // the first record starting inside the month if none started before it.
  let firstIdx = 0;
  ordered.forEach(([start], i) => {
    if (start <= monthStart) firstIdx = i;
  });
  const segments = ordered.slice(firstIdx);

  const out = { ...empty, found: true };
  segments.forEach(([, rec], i) => {
    const segStart = i === 0 ? monthStart : Math.max(monthStart, new Date(rec.effective_from as Date).getTime());
    const segEnd = i + 1 < segments.length ? segments[i + 1][0] : monthEnd;
    const days = Math.max(0, Math.round((Math.min(segEnd, monthEnd) - segStart) / DAY_MS));
    const w = days / daysInMonth;
    out.basic += (Number(rec.basic_salary) || 0) * w;
    for (const k of ALLOWANCE_KEYS) out.allowances[k] += (Number(rec.allowances?.[k]) || 0) * w;
    for (const k of DEDUCTION_KEYS) out.deductions[k] += (Number(rec.deductions?.[k]) || 0) * w;
  });
  const last = segments[segments.length - 1][1];
  out.basic = round2(out.basic);
  for (const k of ALLOWANCE_KEYS) out.allowances[k] = round2(out.allowances[k]);
  for (const k of DEDUCTION_KEYS) out.deductions[k] = round2(out.deductions[k]);
  out.gross = round2(out.basic + ALLOWANCE_KEYS.reduce((s, k) => s + out.allowances[k], 0));
  out.pf_percentage = Number(last.pf_percentage) || 0;
  out.tax_percentage = Number(last.tax_percentage) || 0;
  out.bank_name = last.bank_name || null;
  out.branch_name = last.branch_name || null;
  out.account_no = last.account_no || null;
  return out;
};

/**
 * Dry run of create()'s checks for a salary that is not saved yet — lets the
 * Add Employee wizard validate the Salary step BEFORE it creates the employee,
 * so a rejected salary can never leave behind an employee without one.
 */
const validateDraft = async (
  data: Partial<CreateSalaryInput> & { designationId?: string },
  scope: TenantScope
): Promise<SalaryErrorCode> => {
  if (!(Number(data.basic_salary) > 0)) return "invalid_amount";
  const badInput = invalidSalaryInput(data);
  if (badInput) return badInput;
  const basic = Number(data.basic_salary);
  const deductions = deriveDeductions(basic, data.allowances, data.deductions, data.tax_percentage, data.pf_percentage);
  const { gross_salary, net_salary } = computeTotals(basic, data.allowances, deductions);
  if (net_salary < 0) return "negative_net";
  if (
    data.designationId &&
    (await outOfDesignationBand(String(data.designationId), gross_salary, { adminId: scope.adminId, merchantId: scope.merchantId }))
  ) {
    return "salary_out_of_band";
  }
  return "success";
};

// Closing the current salary row + creating the new one + clearing
// setupPending commit together.
const createTx = transactional(create);

export { createTx as create, getCurrent, getHistory, update, validateDraft };
