import { nextCode } from "../../utility/helper/sequence";
import { JobModel } from "../../model/recruitment/job-model";
import { DepartmentModel } from "../../model/department/department-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { CandidateModel } from "../../model/recruitment/candidate-model";
import { jobDto } from "../../utility/dtos/recruitment/job-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/recruitment/job-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { stripProtected } from "../../utility/helper/pick";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { getTenantCurrency } from "../account/account-service";
import { invalid, notInPast } from "../../utility/helper/input-guard";

const JOB_STATUSES = ["Open", "On Hold", "Closed"];

// Shared by create and update. `current` is the stored job on update: a
// deadline that is already in the past may stay as it is (editing other
// fields must not fail), but it can't be moved to another past date.
// A rich-text field with only tags and spaces in it is still empty.
const isBlank = (html: unknown): boolean => !String(html ?? "").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();

const validateJobInput = (data: Partial<CreateJobInput>, current?: { deadline?: Date | null; openings?: number | null }): void => {
  if ((!current || data.description !== undefined) && isBlank(data.description)) invalid("Description is required.");
  if ((!current || data.requirements !== undefined) && isBlank(data.requirements)) invalid("Requirements are required.");
  if (data.openings !== undefined && data.openings !== null) {
    const n = Number(data.openings);
    if (!Number.isInteger(n) || n < 1 || n > 100) invalid("Number of openings must be a whole number between 1 and 100.");
  }
  if (data.status !== undefined && !JOB_STATUSES.includes(String(data.status))) {
    invalid(`Status must be one of: ${JOB_STATUSES.join(", ")}.`);
  }
  if (data.deadline) {
    const unchanged =
      current?.deadline && new Date(current.deadline).toISOString().slice(0, 10) === String(data.deadline).slice(0, 10);
    if (!unchanged) notInPast(data.deadline, "Deadline");
  }
  for (const [label, v] of [["Description", data.description], ["Requirements", data.requirements]] as const) {
    if (v !== undefined && v !== null && String(v).length > 20000) invalid(`${label} must be 20000 characters or fewer.`);
  }
  if (data.experience && String(data.experience).length > 100) invalid("Experience must be 100 characters or fewer.");
};

export interface JobListOptions {
  search?: string;
  status?: string;
  departmentId?: string;
}

interface CreateJobInput {
  status?: string;
  departmentId: string;
  designationId: string;
  openings?: number;
  deadline?: string;
  experience?: string;
  description?: string;
  requirements?: string;
}

type JobErrorCode = "success" | "invalid_department" | "invalid_designation" | "not_found";

interface JobResult {
  errorCode: JobErrorCode;
  result: jobDto | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const generateJobCode = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: JobModel, field: "jobCode", prefix: `JOB-${new Date().getFullYear()}-`, pad: 3, scope });

const create = async (data: CreateJobInput, scope: TenantScope, createdBy: string): Promise<JobResult> => {
  validateJobInput(data);
  const department = await DepartmentModel.findOne({ _id: data.departmentId, ...inTenant(scope) }).lean();
  if (!department) return { errorCode: "invalid_department", result: null };

  const designation = await DesignationModel.findOne({
    _id: data.designationId,
    departmentId: data.departmentId,
    ...inTenant(scope),
  }).lean();
  if (!designation) return { errorCode: "invalid_designation", result: null };

  const jobCode = await generateJobCode(scope);
  const currency = await getTenantCurrency(scope);
  // Salary band lives on Designation only — snapshot onto the job at create time.
  const job = await JobModel.create({
    jobCode,
    title: designation.title,
    departmentId: data.departmentId,
    designationId: data.designationId,
    openings: data.openings || 1,
    // The form lets HR post a job straight "On Hold" / "Closed" — honour it.
    status: ["Open", "On Hold", "Closed"].includes(String(data.status)) ? data.status : "Open",
    deadline: data.deadline ? new Date(data.deadline) : null,
    salaryMin: designation.minSalary ?? 0,
    salaryMax: designation.maxSalary ?? 0,
    currency,
    experience: data.experience || null,
    description: data.description || null,
    requirements: data.requirements || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return { errorCode: "success", result: mapDbToDto(job) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: JobListOptions = {}
): Promise<{ totalCount: number; result: jobDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["title", "jobCode"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status", departmentId: "departmentId" }),
  };

  const data = await JobModel.find(query)
    .populate("departmentId", "name")
    .populate("designationId", "title")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await JobModel.countDocuments(query);

  const jobIds = data.map((d) => d._id);
  const counts = await CandidateModel.aggregate([
    { $match: { jobId: { $in: jobIds }, isDeleted: { $ne: true } } },
    { $group: { _id: "$jobId", total: { $sum: 1 }, hired: { $sum: { $cond: [{ $eq: ["$stage", "Hired"] }, 1, 0] } } } },
  ]);
  const countsByJob = Object.fromEntries(counts.map((c) => [String(c._id), c]));

  const result = mapDbListToDtoList(data).map((dto) => ({
    ...dto,
    candidateCount: countsByJob[dto.id]?.total || 0,
    hiredCount: countsByJob[dto.id]?.hired || 0,
  }));

  return { totalCount: count, result };
};

interface JobSummary {
  totalJobs: number;
  openJobs: number;
  inProcessCandidates: number;
  hiredCandidates: number;
}

// Tenant-wide totals independent of pagination/search — used for the list
// page's stat cards.
const getSummary = async (filter: Record<string, unknown>): Promise<JobSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const [totalJobs, openJobs, hiredCandidates, inProcessCandidates] = await Promise.all([
    JobModel.countDocuments(base),
    JobModel.countDocuments({ ...base, status: "Open" }),
    CandidateModel.countDocuments({ ...base, stage: "Hired" }),
    CandidateModel.countDocuments({ ...base, stage: { $nin: ["Hired", "Rejected"] } }),
  ]);
  return { totalJobs, openJobs, inProcessCandidates, hiredCandidates };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<jobDto | null> => {
  const data = await JobModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .populate("departmentId", "name")
    .populate("designationId", "title")
    .lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateJobInput> & { status?: string },
  filter: Record<string, unknown>
): Promise<JobResult> => {
  const existing = await JobModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  if (!existing) return { errorCode: "not_found", result: null };
  validateJobInput(data, existing);
  if (data.openings !== undefined && data.openings !== null) {
    const hired = await CandidateModel.countDocuments({ jobId: id, stage: "Hired", isDeleted: { $ne: true } });
    if (Number(data.openings) < hired) invalid(`${hired} candidate(s) are already hired for this job, so openings can't be lower than that.`);
  }
  const updatePayload: Record<string, unknown> = stripProtected(data);
  // The title always follows the designation (set below) — never typed in.
  delete updatePayload.title;
  delete updatePayload.jobCode;
  // Currency is locked to the tenant's own account currency — never
  // updatable via this endpoint no matter what the client sends.
  delete updatePayload.currency;
  // Salary band is owned by Designation — ignore any client-sent values.
  delete updatePayload.salaryMin;
  delete updatePayload.salaryMax;
  if (data.deadline) updatePayload.deadline = new Date(data.deadline);

  if (data.designationId || data.departmentId) {
    const departmentId = data.departmentId || String(existing.departmentId);
    const designationId = data.designationId || String(existing.designationId);
    const department = await DepartmentModel.findOne({ _id: departmentId, ...filter, isDeleted: { $ne: true } }).lean();
    if (!department) return { errorCode: "invalid_department", result: null };
    const designation = await DesignationModel.findOne({
      _id: designationId,
      departmentId,
      ...filter,
    }).lean();
    if (!designation) return { errorCode: "invalid_designation", result: null };
    updatePayload.title = designation.title;
    updatePayload.salaryMin = designation.minSalary ?? 0;
    updatePayload.salaryMax = designation.maxSalary ?? 0;
  }

  const updated = await JobModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).lean();
  if (!updated) return { errorCode: "not_found", result: null };
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// Marks the job Closed once every open position has been filled — called by
// the candidate-hire flow right after a candidate is marked Hired.
const closeIfPositionsFilled = async (jobId: string): Promise<void> => {
  const job = await JobModel.findById(jobId);
  if (!job || job.status === "Closed") return;

  const hiredCount = await CandidateModel.countDocuments({ jobId, stage: "Hired", isDeleted: { $ne: true } });
  if (hiredCount >= (job.openings || 1)) {
    job.status = "Closed";
    await job.save();
  }
};

// Soft delete. A job that has produced a hire is part of the employee's
// history, so it can't be removed; otherwise its candidates go with it.
const deleteByID = async (
  id: string,
  filter: Record<string, unknown>
): Promise<{ errorCode: "success" | "not_found" | "has_hires" }> => {
  const job = await JobModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  if (!job) return { errorCode: "not_found" };
  const hired = await CandidateModel.countDocuments({ jobId: id, stage: "Hired", isDeleted: { $ne: true } });
  if (hired > 0) return { errorCode: "has_hires" };
  await CandidateModel.updateMany({ jobId: id, isDeleted: { $ne: true } }, { $set: { isDeleted: true } });
  await JobModel.updateOne({ _id: id }, { $set: { isDeleted: true } });
  return { errorCode: "success" };
};

export { create, getAll, getSummary, get, update, closeIfPositionsFilled, deleteByID };
