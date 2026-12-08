import { AppraisalModel, IAppraisalModel, IKpiItem } from "../../model/performance/appraisal-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { appraisalDto } from "../../utility/dtos/performance/appraisal-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/performance/appraisal-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";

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

type AppraisalErrorCode =
  | "success"
  | "invalid_employee"
  | "invalid_reviewer"
  | "reviewer_same_as_employee"
  | "invalid_kpi_weights"
  | "invalid_kpi_goal"
  | "not_found"
  | "invalid_status";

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
    achievedScore: k.achievedScore ?? null,
    comments: k.comments || "",
  }));

const validateKpis = (kpis: IKpiItem[]): AppraisalErrorCode | null => {
  if (kpis.some((k) => !k.goal || k.goal.length < 5)) {
    return "invalid_kpi_goal";
  }
  const totalWeight = kpis.reduce((sum, k) => sum + (Number(k.weight) || 0), 0);
  if (Math.round(totalWeight) !== 100) {
    return "invalid_kpi_weights";
  }
  return null;
};

const generateAppraisalNo = async (scope: TenantScope, year: number): Promise<string> => {
  const prefix = `APR-${year}-`;
  const count = await AppraisalModel.countDocuments({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    appraisalNo: new RegExp(`^${prefix}`),
  });
  return `${prefix}${String(count + 1).padStart(3, "0")}`;
};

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

  const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
  if (!employee) return { errorCode: "invalid_employee", result: null };

  const reviewer = await EmployeeModel.findOne({ _id: data.reviewerId, ...inTenant(scope) }).lean();
  if (!reviewer) return { errorCode: "invalid_reviewer", result: null };

  const kpis = normalizeKpis(data.kpis);
  const kpiError = validateKpis(kpis);
  if (kpiError) return { errorCode: kpiError, result: null };

  const appraisalNo = await generateAppraisalNo(scope, Number(data.year));
  const employeeName =
    data.employeeName ||
    `${employee.first_name || ""} ${employee.last_name || ""}`.trim() ||
    null;
  const reviewerName =
    data.reviewerName ||
    `${reviewer.first_name || ""} ${reviewer.last_name || ""}`.trim() ||
    null;

  const appraisal = await AppraisalModel.create({
    appraisalNo,
    employeeId: data.employeeId,
    employeeName,
    reviewerId: data.reviewerId,
    reviewerName,
    department: data.department || null,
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
  if (appraisal.status !== "Draft") return { errorCode: "invalid_status", result: null };

  const employeeId = data.employeeId ? String(data.employeeId) : String(appraisal.employeeId);
  const reviewerId = data.reviewerId ? String(data.reviewerId) : String(appraisal.reviewerId);

  if (employeeId === reviewerId) {
    return { errorCode: "reviewer_same_as_employee", result: null };
  }

  if (data.employeeId) {
    const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
    if (!employee) return { errorCode: "invalid_employee", result: null };
    appraisal.employeeId = employee._id as any;
    appraisal.employeeName =
      data.employeeName ||
      `${employee.first_name || ""} ${employee.last_name || ""}`.trim() ||
      appraisal.employeeName;
  } else if (data.employeeName !== undefined) {
    appraisal.employeeName = data.employeeName || null;
  }

  if (data.reviewerId) {
    const reviewer = await EmployeeModel.findOne({ _id: data.reviewerId, ...inTenant(scope) }).lean();
    if (!reviewer) return { errorCode: "invalid_reviewer", result: null };
    appraisal.reviewerId = reviewer._id as any;
    appraisal.reviewerName =
      data.reviewerName ||
      `${reviewer.first_name || ""} ${reviewer.last_name || ""}`.trim() ||
      appraisal.reviewerName;
  } else if (data.reviewerName !== undefined) {
    appraisal.reviewerName = data.reviewerName || null;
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

const finalize = async (
  id: string,
  data: { overallRating: number; hrComment?: string },
  filter: Record<string, unknown>
): Promise<AppraisalResult> => {
  const appraisal = await findAppraisal(id, filter);
  if (!appraisal) return { errorCode: "not_found", result: null };
  // Skip prevention: must be Under Review — cannot finalize directly from Submitted.
  if (appraisal.status !== "Under Review") return { errorCode: "invalid_status", result: null };

  appraisal.status = "Finalized";
  appraisal.overallRating = Number(data.overallRating);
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
      { $match: { ...base, overallRating: { $ne: null, $gte: 1 } } },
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

export { create, update, submit, startReview, finalize, getAll, get, getSummary };
