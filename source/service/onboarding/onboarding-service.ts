import { OnboardingModel, IOnboardingTask } from "../../model/onboarding/onboarding-model";
import { OnboardingTemplateModel } from "../../model/onboarding/onboarding-template-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { onboardingDto } from "../../utility/dtos/onboarding/onboarding-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/onboarding/onboarding-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { buildPersonSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { invalid } from "../../utility/helper/input-guard";

export interface OnboardingListOptions {
  search?: string;
  status?: string;
  employeeId?: string;
}

interface CreateOnboardingInput {
  employeeId: string;
  candidateId?: string;
  jobId?: string;
  joiningDate?: string;
}

type OnboardingErrorCode = "success" | "not_found" | "invalid_employee";

interface OnboardingResult {
  errorCode: OnboardingErrorCode;
  result: onboardingDto | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

// An empty checklist (no templates set up yet) is not a finished onboarding —
// `[].every()` would otherwise mark every such new hire Completed on day one.
const computeStatus = (tasks: IOnboardingTask[]): "In Progress" | "Completed" =>
  tasks.length > 0 && tasks.filter((t) => t.required).every((t) => t.done) ? "Completed" : "In Progress";

/** Snapshots the tenant's currently-active templates into task rows for a new onboarding record. */
const snapshotTasks = async (scope: TenantScope): Promise<IOnboardingTask[]> => {
  const templates = await OnboardingTemplateModel.find({ ...inTenant(scope), active: true }).sort({ order: 1 }).lean();
  return templates.map((tpl) => ({
    templateId: tpl._id,
    label: tpl.label,
    category: tpl.category,
    required: tpl.required,
    done: false,
    doneAt: null,
  }));
};

const create = async (
  data: CreateOnboardingInput,
  scope: TenantScope,
  createdBy: string
): Promise<OnboardingResult> => {
  if (data.joiningDate) {
    const d = new Date(data.joiningDate);
    if (Number.isNaN(d.getTime())) invalid("Joining date is not a valid date.");
    const year = 365 * 24 * 60 * 60 * 1000;
    if (d.getTime() < Date.now() - year || d.getTime() > Date.now() + year) invalid("Joining date must be within a year of today.");
  }
  const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
  if (!employee) return { errorCode: "invalid_employee", result: null };
  if (await OnboardingModel.exists({ employeeId: data.employeeId, ...inTenant(scope) })) {
    invalid("This employee already has an onboarding checklist.");
  }

  const tasks = await snapshotTasks(scope);
  const onboarding = await OnboardingModel.create({
    employeeId: data.employeeId,
    candidateId: data.candidateId || null,
    jobId: data.jobId || null,
    joiningDate: data.joiningDate ? new Date(data.joiningDate) : null,
    tasks,
    status: computeStatus(tasks),
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(onboarding) };
};

const findOnboarding = async (id: string, filter: Record<string, unknown>) =>
  OnboardingModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });

/**
 * Flips one task's done state and recomputes the record's overall status.
 * Completing onboarding no longer ends probation (HR audit 10.1/10.2):
 * probation ends only when HR confirms the employee (or extends it) —
 * see employee-service confirmProbation / extendProbation.
 */
const toggleTask = async (
  id: string,
  templateId: string,
  filter: Record<string, unknown>,
  _scope: TenantScope
): Promise<OnboardingResult> => {
  const onboarding = await findOnboarding(id, filter);
  if (!onboarding) return { errorCode: "not_found", result: null };

  if (!(onboarding.tasks || []).some((t) => String(t.templateId) === templateId)) {
    return { errorCode: "not_found", result: null };
  }
  const tasks = (onboarding.tasks || []).map((t) => {
    if (String(t.templateId) !== templateId) return t;
    const done = !t.done;
    return {
      templateId: t.templateId,
      label: t.label,
      category: t.category,
      required: t.required,
      done,
      doneAt: done ? new Date() : null,
    };
  });

  onboarding.tasks = tasks;
  onboarding.status = computeStatus(tasks);
  await onboarding.save();

  return { errorCode: "success", result: mapDbToDto(onboarding) };
};

// Records saved before the empty-checklist fix were stored as "Completed"
// with no tasks at all; correct them (tenant-scoped) before reading so the
// list, filters and stat tiles agree with computeStatus().
const healEmptyCompleted = (filter: Record<string, unknown>) =>
  OnboardingModel.updateMany(
    { ...filter, isDeleted: { $ne: true }, status: "Completed", tasks: { $size: 0 } },
    { $set: { status: "In Progress" } }
  );

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: OnboardingListOptions = {}
): Promise<{ totalCount: number; result: onboardingDto[] }> => {
  await healEmptyCompleted(filter);
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildExactFilters(options as Record<string, unknown>, { status: "status", employeeId: "employeeId" }),
  };

  if (options.search) {
    const matches = await EmployeeModel.find(
      { ...filter, ...buildPersonSearchCondition(options.search, ["first_name", "last_name", "employeeCode"]) },
      "_id"
    ).lean();
    query.employeeId = { $in: matches.map((e) => e._id) };
  }

  const data = await OnboardingModel.find(query)
    .populate({
      path: "employeeId",
      select: "first_name last_name employeeCode departmentId designationId",
      populate: [
        { path: "departmentId", select: "name" },
        { path: "designationId", select: "title" },
      ],
    })
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  // Same as the detail view: records with no tasks pick up the checklist
  // once templates exist, so the cards' progress isn't stuck at 0/0.
  await Promise.all(data.map((doc) => fillEmptyChecklist(doc)));
  const count = await OnboardingModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

interface OnboardingSummary {
  total: number;
  inProgress: number;
  completed: number;
}

// Tenant-wide totals independent of pagination/search — used for the list
// page's stat cards.
const getSummary = async (filter: Record<string, unknown>): Promise<OnboardingSummary> => {
  await healEmptyCompleted(filter);
  const base = { ...filter, isDeleted: { $ne: true } };
  const [total, inProgress, completed] = await Promise.all([
    OnboardingModel.countDocuments(base),
    OnboardingModel.countDocuments({ ...base, status: "In Progress" }),
    OnboardingModel.countDocuments({ ...base, status: "Completed" }),
  ]);
  return { total, inProgress, completed };
};

/**
 * A record created before any checklist template existed has no tasks. Once
 * templates are set up, pull them in when the record is opened so it can
 * actually be worked through and completed.
 */
const fillEmptyChecklist = async (doc: any): Promise<void> => {
  if (!doc || (doc.tasks || []).length) return;
  const tasks = await snapshotTasks({ adminId: doc.adminId ?? null, merchantId: doc.merchantId ?? null } as TenantScope);
  if (!tasks.length) {
    // Still no template: an empty checklist is never "Completed" (older
    // records were saved that way) — heal it wherever it's opened.
    if (doc.status === "Completed") {
      await OnboardingModel.updateOne({ _id: doc._id }, { $set: { status: "In Progress" } });
      doc.status = "In Progress";
    }
    return;
  }
  await OnboardingModel.updateOne({ _id: doc._id }, { $set: { tasks, status: computeStatus(tasks) } });
  doc.tasks = tasks;
  doc.status = computeStatus(tasks);
};

const get = async (id: string, filter: Record<string, unknown>): Promise<onboardingDto | null> => {
  const data = await findOnboarding(id, filter);
  if (!data) return null;
  await fillEmptyChecklist(data);
  return mapDbToDto(data);
};

const getByEmployee = async (employeeId: string, filter: Record<string, unknown>): Promise<onboardingDto | null> => {
  const data = await OnboardingModel.findOne({ employeeId, ...filter, isDeleted: { $ne: true } }).lean();
  if (!data) return null;
  await fillEmptyChecklist(data);
  return mapDbToDto(data);
};

const getByCandidate = async (candidateId: string, filter: Record<string, unknown>): Promise<onboardingDto | null> => {
  const data = await OnboardingModel.findOne({ candidateId, ...filter, isDeleted: { $ne: true } }).lean();
  return data ? mapDbToDto(data) : null;
};

export { create, toggleTask, getAll, getSummary, get, getByEmployee, getByCandidate };
