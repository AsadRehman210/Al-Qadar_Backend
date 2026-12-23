import { nextCode } from "../../utility/helper/sequence";
import { transactional } from "../../utility/helper/transaction";
import { AppraisalModel, IAppraisalModel, IKpiItem } from "../../model/performance/appraisal-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { SalaryModel } from "../../model/salary/salary-model";
import { DepartmentModel } from "../../model/department/department-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import * as salaryService from "../salary/salary-service";
import { appraisalDto } from "../../utility/dtos/performance/appraisal-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/performance/appraisal-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { invalid } from "../../utility/helper/input-guard";

const ACTIVE_STATUSES = ["active", "probation"];

const checkText = (value: unknown, label: string, max: number): void => {
  if (value !== undefined && value !== null && String(value).length > max) invalid(`${label} must be ${max} characters or fewer.`);
};

const checkYear = (year: unknown): void => {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > new Date().getFullYear() + 1) {
    invalid(`Year must be between 2000 and ${new Date().getFullYear() + 1}.`);
  }
};

const checkAppraisalText = (data: Partial<CreateAppraisalInput>): void => {
  checkText(data.selfComment, "Self comment", 2000);
  checkText(data.managerComment, "Manager comment", 2000);
  checkText(data.period, "Period", 50);
  checkText(data.department, "Department", 100);
};

export interface AppraisalListOptions {
  search?: string;
  status?: string;
  cycle?: string;
  employeeId?: string;
}

interface KpiInput {
  id?: string;
  category?: string;
  goal?: string;
  targetScore?: number;
  weight?: number;
  achievedScore?: number | null;
  comments?: string;
}

interface CreateAppraisalInput {
  employeeId: string;
  employeeName?: string;
  reviewerId: string;
  reviewerName?: string;
  department?: string;
  cycle?: string;
  year: number;
  period?: string;
  selfComment?: string;
  managerComment?: string;
  kpis?: KpiInput[];
}

const APPRAISAL_CYCLES = ["Q1", "Q2", "Q3", "Q4", "Annual", "H1", "H2"];

type AppraisalErrorCode =
  | "success"
  | "invalid_cycle"
  | "inactive_employee"
  | "invalid_employee"
  | "invalid_reviewer"
  | "reviewer_same_as_employee"
  | "invalid_kpi_weights"
  | "invalid_kpi_goal"
  | "not_found"
  | "invalid_status"
  | "invalid_score"
  | "scores_incomplete"
  | "duplicate_appraisal"
  | "invalid_increment"
  | "no_salary"
  | "salary_failed";

interface AppraisalResult {
  errorCode: AppraisalErrorCode;
  result: appraisalDto | null;
}

export interface AppraisalSummary {
  total: number;
  finalized: number;
  awaitingReview: number;
  inReview: number;
  avgRating: number | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const findAppraisal = async (id: string, filter: Record<string, unknown>): Promise<IAppraisalModel | null> =>
  AppraisalModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });

const normalizeKpis = (kpis: KpiInput[] = []): IKpiItem[] =>
  kpis.map((k, i) => ({
    id: k.id || `kpi-${i + 1}`,
    category: k.category || null,
    goal: (k.goal || "").trim(),
    targetScore: k.targetScore ?? null,
    weight: Number(k.weight) || 0,
    achievedScore: k.achievedScore === null || k.achievedScore === undefined || (k.achievedScore as unknown) === "" ? null : Number(k.achievedScore),
    comments: k.comments || "",
  }));

// KPI scores are on the same 1–5 scale as the overall rating.
const validScore = (s: number | null | undefined) => s === null || s === undefined || (Number.isFinite(s) && s >= 1 && s <= 5);

const validateKpis = (kpis: IKpiItem[]): AppraisalErrorCode | null => {
  if (kpis.some((k) => !k.goal || k.goal.length < 5)) {
    return "invalid_kpi_goal";
  }
  if (kpis.length > 20) invalid("An appraisal can have at most 20 KPIs.");
  for (const k of kpis) {
    checkText(k.goal, "KPI goal", 200);
    checkText(k.comments, "KPI comments", 1000);
    checkText(k.category, "KPI category", 50);
    // Weights are percentages: each one positive, together exactly 100.
    const w = Number(k.weight);
    if (!Number.isFinite(w) || w <= 0 || w > 100) invalid("Each KPI weight must be between 1 and 100.");
    if (k.targetScore !== null && k.targetScore !== undefined && !validScore(Number(k.targetScore))) invalid("KPI target score must be between 1 and 5.");
  }
  if (new Set(kpis.map((k) => k.id)).size !== kpis.length) invalid("KPI ids must be unique.");
  if (kpis.some((k) => !validScore(k.achievedScore))) return "invalid_score";
  const totalWeight = kpis.reduce((sum, k) => sum + (Number(k.weight) || 0), 0);
  if (Math.round(totalWeight) !== 100) {
    return "invalid_kpi_weights";
  }
  return null;
};

/**
 * Overall rating = KPI scores weighted by KPI weight (HR audit 12.1) —
 * computed here, never taken from the client. null until every KPI is scored.
 */
const weightedRating = (kpis: IKpiItem[]): number | null => {
  if (!kpis.length || kpis.some((k) => k.achievedScore === null || k.achievedScore === undefined)) return null;
  const totalWeight = kpis.reduce((s, k) => s + (Number(k.weight) || 0), 0);
  if (!totalWeight) return null;
  const sum = kpis.reduce((s, k) => s + Number(k.achievedScore) * (Number(k.weight) || 0), 0);
  return Math.round((sum / totalWeight) * 100) / 100;
};

/** One appraisal per employee per cycle/year/period (HR audit 12.2). */
const isDuplicate = async (
  employeeId: string,
  cycle: string,
  year: number,
  period: string | null,
  tenant: { adminId?: unknown; merchantId?: unknown },
  exceptId?: string
): Promise<boolean> =>
  Boolean(
    await AppraisalModel.exists({
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
      employeeId,
      cycle,
      year,
      period: period || null,
      adminId: tenant.adminId,
      merchantId: tenant.merchantId,
      isDeleted: { $ne: true },
    } as any)
  );

// Appraisals store the department as a name; when the form leaves it blank,
// default to the appraised employee's own department.
const employeeDepartmentName = async (departmentId: unknown): Promise<string | null> => {
  if (!departmentId) return null;
  const dept = await DepartmentModel.findById(departmentId).select("name").lean();
  return (dept as { name?: string } | null)?.name || null;
};

const generateAppraisalNo = async (scope: TenantScope, year: number): Promise<string> =>
  nextCode({ model: AppraisalModel, field: "appraisalNo", prefix: `APR-${year}-`, pad: 3, scope });

const create = async (
  data: CreateAppraisalInput,
  scope: TenantScope,
  createdBy: string
): Promise<AppraisalResult> => {
  if (!data.employeeId || !data.reviewerId || !data.year) {
    return { errorCode: "invalid_employee", result: null };
  }
  if (String(data.employeeId) === String(data.reviewerId)) {
    return { errorCode: "reviewer_same_as_employee", result: null };
  }
  checkYear(data.year);
  checkAppraisalText(data);

  const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
  if (!employee) return { errorCode: "invalid_employee", result: null };
  if (!ACTIVE_STATUSES.includes(String(employee.status || ""))) {
    return { errorCode: "inactive_employee", result: null };
  }
  if (data.cycle && !APPRAISAL_CYCLES.includes(String(data.cycle))) {
    return { errorCode: "invalid_cycle", result: null };
  }

  const reviewer = await EmployeeModel.findOne({ _id: data.reviewerId, ...inTenant(scope) }).lean();
  if (!reviewer || !ACTIVE_STATUSES.includes(String(reviewer.status || ""))) return { errorCode: "invalid_reviewer", result: null };

  const kpis = normalizeKpis(data.kpis);
  const kpiError = validateKpis(kpis);
  if (kpiError) return { errorCode: kpiError, result: null };

  if (await isDuplicate(String(data.employeeId), data.cycle || "Annual", Number(data.year), data.period || null, scope)) {
    return { errorCode: "duplicate_appraisal", result: null };
  }

  const appraisalNo = await generateAppraisalNo(scope, Number(data.year));
  // Names always come from the employee records, not from the client.
  const employeeName = `${employee.first_name || ""} ${employee.last_name || ""}`.trim() || null;
  const reviewerName = `${reviewer.first_name || ""} ${reviewer.last_name || ""}`.trim() || null;

  const appraisal = await AppraisalModel.create({
    appraisalNo,
    employeeId: data.employeeId,
    employeeName,
    reviewerId: data.reviewerId,
    reviewerName,
    department: data.department || (await employeeDepartmentName(employee.departmentId)),
    cycle: data.cycle || "Annual",
    year: Number(data.year),
    period: data.period || null,
    selfComment: data.selfComment || null,
    managerComment: data.managerComment || null,
    hrComment: null,
    status: "Draft",
    kpis,
    overallRating: null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(appraisal) };
};

const update = async (
  id: string,
  data: Partial<CreateAppraisalInput>,
  filter: Record<string, unknown>,
  scope: TenantScope
): Promise<AppraisalResult> => {
  const appraisal = await findAppraisal(id, filter);
  if (!appraisal) return { errorCode: "not_found", result: null };
  if (data.cycle && !APPRAISAL_CYCLES.includes(String(data.cycle))) {
    return { errorCode: "invalid_cycle", result: null };
  }
  if (data.year !== undefined) checkYear(data.year);
  checkAppraisalText(data);

  // Under review the reviewer only scores: KPI achievedScore / comments and
  // the manager comment. Goals and weights are fixed once submitted.
  if (appraisal.status === "Under Review") {
    const incoming = data.kpis || [];
    const kpis = (appraisal.kpis || []).map((k, i) => {
      const src = incoming.find((x) => x.id && x.id === k.id) || incoming[i];
      if (!src) return k;
      const score = src.achievedScore === null || src.achievedScore === undefined || (src.achievedScore as unknown) === "" ? null : Number(src.achievedScore);
      checkText(src.comments, "KPI comments", 1000);
      return { ...k, achievedScore: score, comments: src.comments ?? k.comments };
    });
    if (kpis.some((k) => !validScore(k.achievedScore))) return { errorCode: "invalid_score", result: null };
    appraisal.kpis = kpis;
    appraisal.markModified("kpis");
    if (data.managerComment !== undefined) appraisal.managerComment = data.managerComment || null;
    appraisal.overallRating = weightedRating(kpis);
    await appraisal.save();
    return { errorCode: "success", result: mapDbToDto(appraisal) };
  }
  if (appraisal.status !== "Draft") return { errorCode: "invalid_status", result: null };

  const employeeId = data.employeeId ? String(data.employeeId) : String(appraisal.employeeId);
  const reviewerId = data.reviewerId ? String(data.reviewerId) : String(appraisal.reviewerId);

  if (employeeId === reviewerId) {
    return { errorCode: "reviewer_same_as_employee", result: null };
  }

  if (data.employeeId) {
    const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
    if (!employee) return { errorCode: "invalid_employee", result: null };
    if (!ACTIVE_STATUSES.includes(String(employee.status || ""))) return { errorCode: "inactive_employee", result: null };
    appraisal.employeeId = employee._id as any;
    appraisal.employeeName = `${employee.first_name || ""} ${employee.last_name || ""}`.trim() || appraisal.employeeName;
  }

  if (data.reviewerId) {
    const reviewer = await EmployeeModel.findOne({ _id: data.reviewerId, ...inTenant(scope) }).lean();
    if (!reviewer || !ACTIVE_STATUSES.includes(String(reviewer.status || ""))) return { errorCode: "invalid_reviewer", result: null };
    appraisal.reviewerId = reviewer._id as any;
    appraisal.reviewerName = `${reviewer.first_name || ""} ${reviewer.last_name || ""}`.trim() || appraisal.reviewerName;
  }

  if (data.department !== undefined) appraisal.department = data.department || null;
  if (data.cycle !== undefined) appraisal.cycle = data.cycle || "Annual";
  if (data.year !== undefined) appraisal.year = Number(data.year);
  if (data.period !== undefined) appraisal.period = data.period || null;
  if (data.selfComment !== undefined) appraisal.selfComment = data.selfComment || null;
  if (data.managerComment !== undefined) appraisal.managerComment = data.managerComment || null;

  if (data.kpis !== undefined) {
    const kpis = normalizeKpis(data.kpis);
    const kpiError = validateKpis(kpis);
    if (kpiError) return { errorCode: kpiError, result: null };
    appraisal.kpis = kpis;
    appraisal.markModified("kpis");
  }
  if (
    await isDuplicate(
      String(appraisal.employeeId),
      appraisal.cycle || "Annual",
      Number(appraisal.year),
      appraisal.period || null,
      appraisal,
      String(appraisal._id)
    )
  ) {
    return { errorCode: "duplicate_appraisal", result: null };
  }

  await appraisal.save();
  return { errorCode: "success", result: mapDbToDto(appraisal) };
};

const submit = async (id: string, filter: Record<string, unknown>): Promise<AppraisalResult> => {
  const appraisal = await findAppraisal(id, filter);
  if (!appraisal) return { errorCode: "not_found", result: null };
  if (appraisal.status !== "Draft") return { errorCode: "invalid_status", result: null };

  appraisal.status = "Submitted";
  appraisal.submittedAt = new Date();
  await appraisal.save();
  return { errorCode: "success", result: mapDbToDto(appraisal) };
};

const startReview = async (id: string, filter: Record<string, unknown>): Promise<AppraisalResult> => {
  const appraisal = await findAppraisal(id, filter);
  if (!appraisal) return { errorCode: "not_found", result: null };
  if (appraisal.status !== "Submitted") return { errorCode: "invalid_status", result: null };

  appraisal.status = "Under Review";
  appraisal.reviewStartedAt = new Date();
  await appraisal.save();
  return { errorCode: "success", result: mapDbToDto(appraisal) };
};

/**
 * Finalize: every KPI must be scored; the overall rating is the weighted KPI
 * score (server-computed). Optionally applies a salary increment — a new
 * salary record from `incrementEffectiveFrom` with basic pay raised by
 * `incrementPercent` (HR audit 12.3). The salary is written first, so a
 * failure there leaves the appraisal Under Review.
 */
const finalize = async (
  id: string,
  data: { hrComment?: string; incrementPercent?: number | string | null; incrementEffectiveFrom?: string | null },
  filter: Record<string, unknown>,
  scope: TenantScope,
  actorId: string
): Promise<AppraisalResult & { salaryError?: string }> => {
  const appraisal = await findAppraisal(id, filter);
  if (!appraisal) return { errorCode: "not_found", result: null };
  // Skip prevention: must be Under Review — cannot finalize directly from Submitted.
  if (appraisal.status !== "Under Review") return { errorCode: "invalid_status", result: null };

  const rating = weightedRating(appraisal.kpis || []);
  if (rating === null) return { errorCode: "scores_incomplete", result: null };
  checkText(data.hrComment, "HR comment", 2000);

  const hasIncrement = data.incrementPercent !== undefined && data.incrementPercent !== null && data.incrementPercent !== "";
  if (hasIncrement) {
    const pct = Number(data.incrementPercent);
    const from = data.incrementEffectiveFrom ? new Date(data.incrementEffectiveFrom) : null;
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100 || !from || Number.isNaN(from.getTime())) {
      return { errorCode: "invalid_increment", result: null };
    }
    // An increment starts around now — not years back (it would rewrite paid
    // months) and not years ahead.
    const yearMs = 365 * 24 * 60 * 60 * 1000;
    if (from.getTime() < Date.now() - yearMs || from.getTime() > Date.now() + yearMs) {
      invalid("Increment effective date must be within a year of today.");
    }
    const current = await SalaryModel.findOne({
      employeeId: appraisal.employeeId,
      adminId: appraisal.adminId,
      merchantId: appraisal.merchantId,
      effective_to: null,
    }).lean();
    if (!current) return { errorCode: "no_salary", result: null };
    const oldBasic = Number(current.basic_salary) || 0;
    const newBasic = Math.round(oldBasic * (1 + pct / 100) * 100) / 100;
    const created = await salaryService.create(
      {
        employeeId: String(appraisal.employeeId),
        basic_salary: newBasic,
        allowances: current.allowances || undefined,
        deductions: current.deductions || undefined,
        tax_percentage: current.tax_percentage ?? undefined,
        pf_percentage: current.pf_percentage ?? undefined,
        bank_name: current.bank_name || undefined,
        branch_name: current.branch_name || undefined,
        branch_code: current.branch_code || undefined,
        account_no: current.account_no || undefined,
        ifsc: current.ifsc || undefined,
        pf_number: current.pf_number || undefined,
        effective_from: data.incrementEffectiveFrom as string,
        salary_notes: `Increment ${pct}% — appraisal ${appraisal.appraisalNo}`,
      },
      scope,
      actorId
    );
    if (created.errorCode !== "success" || !created.result) {
      return { errorCode: "salary_failed", result: null, salaryError: created.errorCode };
    }
    appraisal.salaryRevision = {
      percent: pct,
      oldBasic,
      newBasic,
      effectiveFrom: from,
      salaryId: created.result.id as any,
    };
  }

  appraisal.status = "Finalized";
  appraisal.overallRating = rating;
  appraisal.hrComment = data.hrComment || null;
  appraisal.finalizedAt = new Date();
  await appraisal.save();
  return { errorCode: "success", result: mapDbToDto(appraisal) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: AppraisalListOptions = {}
): Promise<{ totalCount: number; result: appraisalDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["appraisalNo", "employeeName", "reviewerName", "department", "period"]),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      cycle: "cycle",
    }),
    ...(options.employeeId ? { employeeId: options.employeeId } : {}),
  };

  const data = await AppraisalModel.find(query)
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await AppraisalModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<appraisalDto | null> => {
  const data = await findAppraisal(id, filter);
  return data ? mapDbToDto(data) : null;
};

const getSummary = async (filter: Record<string, unknown>): Promise<AppraisalSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const [total, finalized, awaitingReview, inReview, avgAgg] = await Promise.all([
    AppraisalModel.countDocuments(base),
    AppraisalModel.countDocuments({ ...base, status: "Finalized" }),
    AppraisalModel.countDocuments({ ...base, status: "Submitted" }),
    AppraisalModel.countDocuments({ ...base, status: "Under Review" }),
    AppraisalModel.aggregate([
      // aggregate() doesn't cast the tenant ids like find() does — without
      // this the match never hits and Avg Rating always shows "—".
      { $match: { ...toAggregateFilter(filter), isDeleted: { $ne: true }, overallRating: { $ne: null, $gte: 1 } } },
      { $group: { _id: null, avg: { $avg: "$overallRating" } } },
    ]),
  ]);

  const avg = avgAgg[0]?.avg;
  return {
    total,
    finalized,
    awaitingReview,
    inReview,
    avgRating: avg != null ? Math.round(avg * 10) / 10 : null,
  };
};

// The salary increment and the Finalized appraisal commit together.
const finalizeTx = transactional(finalize);

export { create, update, submit, startReview, finalizeTx as finalize, getAll, get, getSummary };
