import { CandidateModel } from "../../model/recruitment/candidate-model";
import { transactional } from "../../utility/helper/transaction";
import { JobModel } from "../../model/recruitment/job-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { candidateDto } from "../../utility/dtos/recruitment/candidate-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/recruitment/candidate-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import * as employeeService from "../employee/employee-service";
import * as onboardingService from "../onboarding/onboarding-service";
import * as jobService from "./job-service";
import { onboardingDto } from "../../utility/dtos/onboarding/onboarding-dto";
import { invalid, validEmail } from "../../utility/helper/input-guard";

const validateCandidate = (data: Partial<ApplyInput>): void => {
  const name = String(data.name ?? "").trim();
  if (name.length < 2 || name.length > 100) invalid("Candidate name must be 2 to 100 characters.");
  if (data.email) {
    validEmail(data.email, "Email");
    if (String(data.email).length > 254) invalid("Email is too long.");
  }
  if (data.phone && !/^\+?[0-9][0-9\s\-()]{5,19}$/.test(String(data.phone).trim())) invalid("Phone number is not valid.");
  if (data.experience && String(data.experience).length > 100) invalid("Experience must be 100 characters or fewer.");
  if (data.currentCompany && String(data.currentCompany).length > 150) invalid("Current company must be 150 characters or fewer.");
  if (data.notes && String(data.notes).length > 2000) invalid("Notes must be 2000 characters or fewer.");
};

interface ApplyInput {
  jobId: string;
  name: string;
  email?: string;
  phone?: string;
  experience?: string;
  currentCompany?: string;
  notes?: string;
}

type CandidateErrorCode =
  | "success"
  | "invalid_job"
  | "not_found"
  | "job_closed"
  | "duplicate_candidate"
  | "invalid_stage"
  | "hire_via_endpoint";

// Pipeline order. A candidate moves forward (stages may be skipped) or to
// Rejected; nothing comes back from Hired / Rejected, and Hired is only ever
// set by hire(), which also creates the employee.
const PIPELINE = ["Applied", "Screening", "Interview", "Offer"];

interface CandidateResult {
  errorCode: CandidateErrorCode;
  result: candidateDto | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

// A joining date is a real start date: valid, and within a year either way
// (an old backdate or a far-future date would corrupt attendance and payroll).
const validateJoiningDate = (value?: string): void => {
  if (!value) return;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) invalid("Joining date is not a valid date.");
  const now = Date.now();
  const year = 365 * 24 * 60 * 60 * 1000;
  if (d.getTime() < now - year || d.getTime() > now + year) invalid("Joining date must be within a year of today.");
};

const apply = async (data: ApplyInput, scope: TenantScope, createdBy: string): Promise<CandidateResult> => {
  validateCandidate(data);
  const job = await JobModel.findOne({ _id: data.jobId, ...inTenant(scope) }).lean();
  if (!job) return { errorCode: "invalid_job", result: null };
  // Only an Open job whose deadline hasn't passed takes applications.
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (job.status !== "Open" || (job.deadline && new Date(job.deadline) < today)) {
    return { errorCode: "job_closed", result: null };
  }
  const email = (data.email || "").trim().toLowerCase();
  if (email) {
    // Case-insensitive match (older rows may not be lower-cased).
    const dup = await CandidateModel.findOne({ jobId: data.jobId, ...inTenant(scope), email })
      .collation({ locale: "en", strength: 2 })
      .select("_id")
      .lean();
    if (dup) return { errorCode: "duplicate_candidate", result: null };
  }

  const candidate = await CandidateModel.create({
    jobId: data.jobId,
    name: String(data.name).trim(),
    email: email || null,
    phone: data.phone || null,
    experience: data.experience || null,
    currentCompany: data.currentCompany || null,
    stage: "Applied",
    notes: data.notes || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(candidate) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number
): Promise<{ totalCount: number; result: candidateDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = { ...filter, isDeleted: { $ne: true } };

  const data = await CandidateModel.find(query).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await CandidateModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const getByJob = async (
  jobId: string,
  filter: Record<string, unknown>,
  page: number,
  limit: number
): Promise<{ totalCount: number; result: candidateDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = { jobId, ...filter, isDeleted: { $ne: true } };
  const data = await CandidateModel.find(query).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await CandidateModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const findCandidate = async (id: string, filter: Record<string, unknown>) =>
  CandidateModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });

const updateStage = async (
  id: string,
  stage: string,
  filter: Record<string, unknown>
): Promise<CandidateResult> => {
  const candidate = await findCandidate(id, filter);
  if (!candidate) return { errorCode: "not_found", result: null };
  if (stage === "Hired") return { errorCode: "hire_via_endpoint", result: null };
  const from = candidate.stage || "Applied";
  const fromIdx = PIPELINE.indexOf(from);
  const toIdx = PIPELINE.indexOf(stage);
  const allowed =
    fromIdx >= 0 && (stage === "Rejected" || (toIdx >= 0 && toIdx > fromIdx));
  if (!allowed) return { errorCode: "invalid_stage", result: null };

  // Conditional on the stage we validated against (two tabs can't race).
  const updated = await CandidateModel.findOneAndUpdate(
    { _id: candidate._id, stage: from },
    { $set: { stage } },
    { returnDocument: "after" }
  );
  if (!updated) return { errorCode: "invalid_stage", result: null };
  return { errorCode: "success", result: mapDbToDto(updated) };
};

interface HireInput {
  joiningDate?: string;
}

type HireErrorCode =
  | "success"
  | "not_found"
  | "invalid_job"
  | "positions_filled"
  | "invalid_department"
  | "invalid_designation"
  | "invalid_manager"
  | "manager_cycle"
  | "invalid_weekly_schedule"
  | "duplicate_entry"
  | "not_at_offer";

interface HireResult {
  errorCode: HireErrorCode;
  result: { candidate: candidateDto; employeeId: string; onboarding: onboardingDto | null } | null;
}

/**
 * Orchestrates the Recruitment -> Employee -> Onboarding bridge (HR audit
 * 9.1/9.3/9.4):
 *  - only a candidate at the Offer stage can be hired;
 *  - the candidate is CLAIMED (Offer -> Hired) atomically first, so a double
 *    click can't create two employees, and the opening count can't be beaten;
 *  - the created employee is stored on the candidate straight away, so if
 *    onboarding fails, a retry reuses that employee instead of creating a
 *    second one;
 *  - the new employee is flagged setupPending (no salary / manager /
 *    schedule yet) until HR completes the setup.
 * If creating the employee fails, the claim is released (back to Offer).
 */
const hire = async (
  id: string,
  data: HireInput,
  scope: TenantScope,
  createdBy: string
): Promise<HireResult> => {
  validateJoiningDate(data.joiningDate);
  const candidate = await findCandidate(id, inTenant(scope));
  if (!candidate) return { errorCode: "not_found", result: null };

  const job = await JobModel.findOne({ _id: candidate.jobId, ...inTenant(scope) }).lean();
  if (!job || !job.departmentId || !job.designationId) return { errorCode: "invalid_job", result: null };

  // Retry of a hire whose employee already exists: finish onboarding only.
  if (candidate.stage === "Hired" && candidate.employeeId) {
    const existing = await onboardingService.getByCandidate(id, inTenant(scope));
    const onboarding =
      existing ||
      (
        await onboardingService.create(
          { employeeId: String(candidate.employeeId), candidateId: id, jobId: String(job._id), joiningDate: data.joiningDate },
          scope,
          createdBy
        )
      ).result;
    return { errorCode: "success", result: { candidate: mapDbToDto(candidate), employeeId: String(candidate.employeeId), onboarding } };
  }
  if (candidate.stage !== "Offer") return { errorCode: "not_at_offer", result: null };

  const hiredCount = await CandidateModel.countDocuments({ jobId: job._id, stage: "Hired", isDeleted: { $ne: true } });
  if (hiredCount >= (job.openings || 1)) return { errorCode: "positions_filled", result: null };

  const claimed = await CandidateModel.findOneAndUpdate(
    { _id: candidate._id, stage: "Offer", employeeId: null },
    { $set: { stage: "Hired" } },
    { returnDocument: "after" }
  );
  if (!claimed) return { errorCode: "not_at_offer", result: null };

  let employeeId: string | null = null;
  try {
    const [first_name, ...rest] = (candidate.name || "").trim().split(/\s+/);
    const employeeResult = await employeeService.create(
      {
        first_name: first_name || candidate.name || "New Hire",
        last_name: rest.join(" ") || undefined,
        email: candidate.email || undefined,
        phone: candidate.phone || undefined,
        departmentId: String(job.departmentId),
        designationId: String(job.designationId),
        joining_date: data.joiningDate || undefined,
        status: "probation",
      },
      scope,
      createdBy
    );
    if (employeeResult.errorCode !== "success" || !employeeResult.result) {
      return { errorCode: employeeResult.errorCode as HireErrorCode, result: null };
    }
    employeeId = employeeResult.result.id;
    await CandidateModel.updateOne({ _id: candidate._id }, { $set: { employeeId } });
    await EmployeeModel.updateOne({ _id: employeeId }, { $set: { setupPending: true } });
  } finally {
    if (!employeeId) await CandidateModel.updateOne({ _id: candidate._id, stage: "Hired" }, { $set: { stage: "Offer" } });
  }

  await jobService.closeIfPositionsFilled(String(job._id));
  const onboardingResult = await onboardingService.create(
    { employeeId, candidateId: id, jobId: String(job._id), joiningDate: data.joiningDate },
    scope,
    createdBy
  );
  const fresh = await CandidateModel.findById(candidate._id);
  return {
    errorCode: "success",
    result: { candidate: mapDbToDto(fresh || claimed), employeeId, onboarding: onboardingResult.result },
  };
};

// Hire writes candidate + employee + onboarding + job status: all or nothing.
const hireTx = transactional(hire);

// Soft delete. A hired candidate is now an employee, so only the others can go.
const deleteByID = async (
  id: string,
  filter: Record<string, unknown>
): Promise<{ errorCode: "success" | "not_found" | "hired" }> => {
  const candidate = await findCandidate(id, filter);
  if (!candidate) return { errorCode: "not_found" };
  if (candidate.stage === "Hired") return { errorCode: "hired" };
  await CandidateModel.updateOne({ _id: candidate._id }, { $set: { isDeleted: true } });
  return { errorCode: "success" };
};

export { apply, getAll, getByJob, updateStage, hireTx as hire, deleteByID };
