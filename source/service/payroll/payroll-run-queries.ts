import mongoose from "mongoose";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { DepartmentModel } from "../../model/department/department-model";
import { SalaryModel } from "../../model/salary/salary-model";
import { invalid } from "../../utility/helper/input-guard";
import { payrollRunDto,payrollEmployeeHistoryDto } from "../../utility/dtos/payroll/payroll-run-dto";
import { mapDbToDto,mapDbListToDtoList,mapLine } from "../../utility/mapper/payroll/payroll-run-mapper";
import { payrollLineDto } from "../../utility/dtos/payroll/payroll-run-dto";
import { lookupActorName } from "../../utility/helper/audit";
import { TenantScope,toAggregateFilter } from "../../utility/helper/tenant-scope";
import { buildSearchCondition,buildExactFilters } from "../../utility/helper/list-query";
import { FlattenedPayrollLine,PayrollLineFilter,PayrollRunListOptions,findRun,inTenant } from "./payroll-run-shared";

export const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: PayrollRunListOptions = {}
): Promise<{ totalCount: number; result: payrollRunDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["runNumber", "month"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status", month: "month" }),
  };
  const data = await PayrollRunModel.find(query).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await PayrollRunModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

export const get = async (id: string, filter: Record<string, unknown>): Promise<payrollRunDto | null> => {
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
export const getByEmployee = async (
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
  } as any).sort({ month: -1, _id: -1 }).lean();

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

// Runs that stand for real pay: submitted at least, and not cancelled or
// reversed.
const REAL_RUN_STATUSES = ["Pending Approval", "Approved", "Processing", "Paid"];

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

// Every employee's line across every real run, flattened, filtered and
// paginated in the database (it used to load every run into memory).
export const getAllEmployeesHistory = async (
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
export const getPeriodReport = async (filter: Record<string, unknown>, opts: PayrollLineFilter) => {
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
export const getSummary = async (filter: Record<string, unknown>): Promise<PayrollRunSummary> => {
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
