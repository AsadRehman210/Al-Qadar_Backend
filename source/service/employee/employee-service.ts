import { todayCalendarDate } from "../../utility/helper/date-only";
import { nextCode } from "../../utility/helper/sequence";
import { runInTransaction, transactional } from "../../utility/helper/transaction";
import {
  EmployeeModel,
  IEducation,
  ICertificate,
  ISkill,
  IEmployeeDocuments,
  IWeeklyScheduleDay,
  IWeeklyScheduleHistoryEntry,
  EmployeeStatus,
} from "../../model/employee/employee-model";
import { historyWith, schedulesEqual } from "../attendance/schedule-history";
import { DepartmentModel } from "../../model/department/department-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { SalaryModel } from "../../model/salary/salary-model";
import { LoanModel } from "../../model/loan/loan-model";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { ExitModel } from "../../model/offboarding/exit-model";
import { AssetModel } from "../../model/asset/asset-model";
import mongoose from "mongoose";
import { employeeDto } from "../../utility/dtos/employee/employee-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/employee/employee-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { buildPersonSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { pickAllowed } from "../../utility/helper/pick";
import { invalid, validEmail } from "../../utility/helper/input-guard";
import { toCalendarDate } from "../../utility/helper/date-only";

interface CreateEmployeeInput {
  employeeCode?: string;
  first_name: string;
  last_name?: string;
  email?: string;
  phone?: string;
  gender?: string;
  dob?: string;
  address?: string;
  emergency_contact?: string;
  blood_group?: string;
  marital_status?: string;
  nationality?: string;
  national_id?: string;
  national_id_expiry?: string;
  nationality_type?: string;
  work_permit_no?: string;
  work_permit_expiry?: string;
  image?: string;

  departmentId: string;
  designationId: string;
  weekly_schedule?: IWeeklyScheduleDay[];
  joining_date?: string;
  managerEmployeeId?: string;
  work_location?: string;
  biometricId?: string | null;
  employment_type?: string;
  probation_end?: string;
  status?: EmployeeStatus;
  resignation_date?: string;
  retirement_date?: string;
  termination_date?: string;
  last_seen_date?: string;

  education?: IEducation[];
  certificates?: ICertificate[];
  skills?: ISkill[];
  documents?: IEmployeeDocuments;
}

// Every field the Add/Edit Employee form may change — tenant fields,
// isDeleted, createdBy and weeklyScheduleHistory are deliberately absent.
const EMPLOYEE_EDITABLE_FIELDS = [
  "employeeCode", "first_name", "last_name", "email", "phone", "gender", "dob", "address",
  "emergency_contact", "blood_group", "marital_status", "nationality", "national_id",
  "national_id_expiry", "nationality_type", "work_permit_no", "work_permit_expiry", "image",
  "departmentId", "designationId", "weekly_schedule", "joining_date", "managerEmployeeId",
  "work_location", "biometricId", "employment_type", "probation_end", "status", "resignation_date",
  "retirement_date", "termination_date", "last_seen_date", "education", "certificates",
  "skills", "documents",
] as const;

type EmployeeErrorCode =
  | "success"
  | "not_found"
  | "invalid_department"
  | "invalid_designation"
  | "invalid_manager"
  | "manager_cycle"
  | "invalid_weekly_schedule"
  | "duplicate_entry"
  | "use_offboarding"
  | "invalid_status"
  | "invalid_date"
  | "has_open_loan"
  | "in_open_payroll"
  | "has_active_exit"
  | "inactive_department"
  | "designation_mismatch"
  | "duplicate_email"
  | "duplicate_phone"
  | "duplicate_national_id";

// Leaving statuses are set ONLY by Offboarding (final settlement), so
// clearance / settlement can't be bypassed by editing the status (HR audit 1.2).
const EXIT_STATUSES = ["resigned", "retired", "terminated", "absconding", "contract_ended"];

interface EmployeeResult {
  errorCode: EmployeeErrorCode;
  result: employeeDto | null;
}

const DAY_MS = 86400000;
const PHONE_RE = /^\+?[0-9][0-9\s\-()]{5,19}$/;
const ENUMS: Record<string, string[]> = {
  gender: ["male", "female"],
  blood_group: ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"],
  marital_status: ["single", "married"],
  nationality_type: ["Saudi", "Expatriate"],
  employment_type: ["permanent", "contract", "trainee"],
  status: ["probation", "active", "resigned", "retired", "terminated", "absconding", "contract_ended"],
};
const MAX_LEN: Record<string, [string, number]> = {
  employeeCode: ["Employee code", 20],
  last_name: ["Last name", 100],
  address: ["Address", 500],
  nationality: ["Nationality", 50],
  national_id: ["National ID", 30],
  work_permit_no: ["Work permit number", 30],
  work_location: ["Work location", 100],
  biometricId: ["Attendance machine ID", 30],
};

const parseDay = (value: unknown, label: string): Date => {
  const d = toCalendarDate(value as string);
  if (Number.isNaN(d.getTime())) invalid(`${label} is not a valid date.`);
  return d;
};

// Shape/range checks for the person's own fields. findOneAndUpdate skips the
// schema's enum validators, so every enum and length is checked here for both
// create and update. `partial` = update (absent fields are left alone).
const validateEmployeeInput = (data: Partial<CreateEmployeeInput>, partial: boolean): void => {
  const d = data as Record<string, any>;
  if (!partial || d.first_name !== undefined) {
    const name = String(d.first_name ?? "").trim();
    if (name.length < 1 || name.length > 100) invalid("First name must be 1 to 100 characters.");
    d.first_name = name;
  }
  for (const [field, [label, max]] of Object.entries(MAX_LEN)) {
    const v = d[field];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string") invalid(`${label} must be text.`);
    if (v.length > max) invalid(`${label} can be at most ${max} characters.`);
  }
  for (const [field, allowed] of Object.entries(ENUMS)) {
    const v = d[field];
    if (v === undefined || v === null || v === "") continue;
    if (!allowed.includes(String(v))) invalid(`${field.replace(/_/g, " ")} has an invalid value.`);
  }
  validEmail(d.email);
  if (typeof d.email === "string" && d.email.length > 100) invalid("Email can be at most 100 characters.");
  for (const f of ["phone", "emergency_contact"]) {
    if (d[f] && !PHONE_RE.test(String(d[f]).trim())) invalid(`${f === "phone" ? "Phone number" : "Emergency contact"} is not valid.`);
  }

  const today = todayCalendarDate().getTime();
  const dob = d.dob ? parseDay(d.dob, "Date of birth") : null;
  if (dob) {
    if (dob.getTime() > today) invalid("Date of birth cannot be in the future.");
    const age = (today - dob.getTime()) / (365.25 * DAY_MS);
    if (age < 15) invalid("Employee must be at least 15 years old.");
    if (age > 100) invalid("Date of birth is not valid.");
  }
  const joined = d.joining_date ? parseDay(d.joining_date, "Joining date") : null;
  if (joined) {
    if (joined.getUTCFullYear() < 1950) invalid("Joining date is too far in the past.");
    if (joined.getTime() > today + 365 * DAY_MS) invalid("Joining date must be within a year from today.");
    if (dob && joined.getTime() < dob.getTime() + 15 * 365 * DAY_MS) invalid("Joining date cannot be before the employee turned 15.");
  }
  if (d.probation_end) {
    const pe = parseDay(d.probation_end, "Probation end date");
    if (joined && pe < joined) invalid("Probation end date cannot be before the joining date.");
    if (pe.getTime() > today + 5 * 365 * DAY_MS) invalid("Probation end date is too far ahead.");
  }
  for (const [f, label] of [
    ["national_id_expiry", "National ID expiry"],
    ["work_permit_expiry", "Work permit expiry"],
    ["resignation_date", "Resignation date"],
    ["retirement_date", "Retirement date"],
    ["termination_date", "Termination date"],
    ["last_seen_date", "Last seen date"],
  ] as const) {
    if (d[f]) parseDay(d[f], label);
  }

  for (const [f, label] of [["education", "Education"], ["certificates", "Certificates"], ["skills", "Skills"]] as const) {
    if (d[f] === undefined || d[f] === null) continue;
    if (!Array.isArray(d[f])) invalid(`${label} must be a list.`);
    if (d[f].length > 30) invalid(`${label} can have at most 30 entries.`);
  }
  for (const sk of (d.skills || []) as Array<Record<string, any>>) {
    if (sk.proficiency_level && !["beginner", "intermediate", "advanced", "expert"].includes(sk.proficiency_level)) invalid("Skill proficiency level is not valid.");
    if (sk.skill_type && !["technical", "soft_skill", "language"].includes(sk.skill_type)) invalid("Skill type is not valid.");
    if (sk.years_experience !== undefined && sk.years_experience !== null && sk.years_experience !== "") {
      const y = Number(sk.years_experience);
      if (!Number.isFinite(y) || y < 0 || y > 60) invalid("Skill years of experience must be between 0 and 60.");
    }
  }
  if (Array.isArray(d.weekly_schedule)) {
    const days = d.weekly_schedule.map((x) => x?.day);
    const valid = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    if (days.some((x: string) => !valid.includes(x)) || new Set(days).size !== days.length) invalid("Weekly schedule has an invalid or repeated day.");
  }
};

const isId = (v: unknown): boolean => mongoose.isValidObjectId(v);

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const departmentExists = async (departmentId: string, scope: TenantScope): Promise<boolean> => {
  const department = await DepartmentModel.findOne({ _id: departmentId, ...inTenant(scope) }).select("_id").lean();
  return Boolean(department);
};

const designationExists = async (designationId: string, scope: TenantScope): Promise<boolean> => {
  const designation = await DesignationModel.findOne({ _id: designationId, ...inTenant(scope) }).select("_id").lean();
  return Boolean(designation);
};

// At least one working day, each with two different times. An end earlier than
// the start is a night shift that finishes the next morning. Mirrors the
// frontend's own isWeeklyScheduleValid check.
const isWeeklyScheduleValid = (schedule?: IWeeklyScheduleDay[]): boolean => {
  if (!schedule || !schedule.length) return true; // absent -> model default applies
  const hasWorkingDay = schedule.some((d) => d.isWorking);
  if (!hasWorkingDay) return false;
  return schedule.every((d) => !d.isWorking || (d.start && d.end && d.start !== d.end));
};


const managerExists = async (managerEmployeeId: string, scope: TenantScope): Promise<boolean> => {
  const manager = await EmployeeModel.findOne({ _id: managerEmployeeId, ...inTenant(scope) }).select("_id").lean();
  return Boolean(manager);
};

// Walks the proposed manager's own chain looking for `employeeId` — catches
// both direct self-reference (managerEmployeeId === employeeId, employeeId
// undefined on create so that case can't occur there) and an indirect cycle
// (A's manager is B, B's manager is being set to A). Without this, Org
// Chart's recursive tree render (admin/src/pages/OrgChart/index.jsx) has no
// visited-set guard and stack-overflows on any cyclic chain.
const wouldCreateManagerCycle = async (
  employeeId: string | undefined,
  managerEmployeeId: string,
  scope: TenantScope
): Promise<boolean> => {
  if (!employeeId) return false;
  if (managerEmployeeId === employeeId) return true;

  let currentId: string | null = managerEmployeeId;
  const visited = new Set<string>();
  while (currentId) {
    if (visited.has(currentId)) return false; // pre-existing unrelated cycle, not ours to fix here
    visited.add(currentId);
    const current: { managerEmployeeId?: unknown } | null = await EmployeeModel.findOne(
      { _id: currentId, ...inTenant(scope) },
      { managerEmployeeId: 1 }
    ).lean();
    if (!current || !current.managerEmployeeId) return false;
    const nextId: string = String(current.managerEmployeeId);
    if (nextId === employeeId) return true;
    currentId = nextId;
  }
  return false;
};

/** Two people on one machine number would take each other's punches. */
const checkBiometricId = async (data: Partial<CreateEmployeeInput>, scope: TenantScope, employeeId?: string): Promise<void> => {
  if (data.biometricId === undefined) return;
  data.biometricId = String(data.biometricId ?? "").trim() || null;
  if (!data.biometricId) return;
  const clash = await EmployeeModel.exists({ ...inTenant(scope), biometricId: data.biometricId, ...(employeeId ? { _id: { $ne: employeeId } } : {}) });
  if (clash) invalid("This attendance machine ID is already used by another employee.");
};

const generateEmployeeCode = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: EmployeeModel, field: "employeeCode", prefix: "EMP-", pad: 4, scope });

const sameId = (a: unknown, b: unknown): boolean => a != null && b != null && String(a) === String(b);

/**
 * A new placement must go into an Active department, and the designation must
 * belong to that department. Only enforced when the department / designation
 * actually changes, so editing other fields of an employee whose department was
 * later deactivated keeps working.
 */
const validateDepartmentAndDesignation = async (
  data: Partial<CreateEmployeeInput>,
  scope: TenantScope,
  employeeId?: string
): Promise<EmployeeErrorCode | null> => {
  if (!data.departmentId && !data.designationId) return null;
  const current = employeeId
    ? await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope) }).select("departmentId designationId").lean()
    : null;
  const deptId = data.departmentId ?? current?.departmentId;
  const desigId = data.designationId ?? current?.designationId;
  const deptChanged = !current || !sameId(deptId, current.departmentId);
  const desigChanged = !current || !sameId(desigId, current.designationId);
  if (deptId && deptChanged) {
    const dept = await DepartmentModel.findOne({ _id: deptId, ...inTenant(scope) }).select("status").lean();
    if (dept && dept.status === "Inactive") return "inactive_department";
  }
  if (deptId && desigId && (deptChanged || desigChanged)) {
    const desig = await DesignationModel.findOne({ _id: desigId, ...inTenant(scope) }).select("departmentId").lean();
    if (desig && desig.departmentId && !sameId(desig.departmentId, deptId)) return "designation_mismatch";
  }
  return null;
};

/** Email, phone and National ID identify a person — no two employees of a tenant may share them. */
const findDuplicateIdentity = async (
  data: Partial<CreateEmployeeInput>,
  scope: TenantScope,
  employeeId?: string
): Promise<EmployeeErrorCode | null> => {
  const base: Record<string, unknown> = {
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
    ...(employeeId ? { _id: { $ne: employeeId } } : {}),
  };
  // On edit only a value that actually CHANGES is checked — records that
  // already share a value (data from before this rule) must stay editable.
  const current = employeeId
    ? await EmployeeModel.findOne({ _id: employeeId }).select("email phone national_id").lean()
    : null;
  const changed = (field: "email" | "phone" | "national_id") =>
    !current || String(current[field] ?? "").trim().toLowerCase() !== String(data[field] ?? "").trim().toLowerCase();
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const email = typeof data.email === "string" ? data.email.trim() : "";
  if (email && changed("email") && (await EmployeeModel.exists({ ...base, email: new RegExp(`^${escape(email)}$`, "i") }))) {
    return "duplicate_email";
  }
  const phone = typeof data.phone === "string" ? data.phone.replace(/[\s-]/g, "") : "";
  if (phone && changed("phone") && (await EmployeeModel.exists({ ...base, phone: data.phone }))) return "duplicate_phone";
  const nid = typeof data.national_id === "string" ? data.national_id.trim() : "";
  if (nid && changed("national_id") && (await EmployeeModel.exists({ ...base, national_id: new RegExp(`^${escape(nid)}$`, "i") }))) {
    return "duplicate_national_id";
  }
  return null;
};

const validateReferences = async (
  data: Partial<CreateEmployeeInput>,
  scope: TenantScope,
  employeeId?: string
): Promise<EmployeeErrorCode | null> => {
  if (data.departmentId && (!isId(data.departmentId) || !(await departmentExists(data.departmentId, scope)))) {
    return "invalid_department";
  }
  if (data.designationId && (!isId(data.designationId) || !(await designationExists(data.designationId, scope)))) {
    return "invalid_designation";
  }
  if (data.managerEmployeeId && !isId(data.managerEmployeeId)) return "invalid_manager";
  const orgError = await validateDepartmentAndDesignation(data, scope, employeeId);
  if (orgError) return orgError;
  const dupError = await findDuplicateIdentity(data, scope, employeeId);
  if (dupError) return dupError;
  if (data.managerEmployeeId && !(await managerExists(data.managerEmployeeId, scope))) {
    return "invalid_manager";
  }
  if (data.managerEmployeeId) {
    const mgrNow = employeeId
      ? await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope) }).select("managerEmployeeId").lean()
      : null;
    if (!mgrNow || !sameId(mgrNow.managerEmployeeId, data.managerEmployeeId)) {
      const mgr = await EmployeeModel.findOne({ _id: data.managerEmployeeId, ...inTenant(scope) }).select("status").lean();
      if (!mgr || !["active", "probation"].includes(String(mgr.status))) return "invalid_manager";
    }
  }
  if (data.managerEmployeeId && (await wouldCreateManagerCycle(employeeId, data.managerEmployeeId, scope))) {
    return "manager_cycle";
  }
  if (!isWeeklyScheduleValid(data.weekly_schedule)) {
    return "invalid_weekly_schedule";
  }
  return null;
};

const create = async (
  data: CreateEmployeeInput,
  scope: TenantScope,
  createdBy: string
): Promise<EmployeeResult> => {
  data = pickAllowed(data, EMPLOYEE_EDITABLE_FIELDS) as CreateEmployeeInput;
  validateEmployeeInput(data, false);
  // A new employee can't start in an exit status — exits go through Offboarding.
  if (data.status && EXIT_STATUSES.includes(String(data.status))) return { errorCode: "use_offboarding", result: null };
  const invalidRef = await validateReferences(data, scope);
  if (invalidRef) {
    return { errorCode: invalidRef, result: null };
  }

  await checkBiometricId(data, scope);

  if (data.employeeCode) {
    const existing = await EmployeeModel.findOne({
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      employeeCode: data.employeeCode,
      isDeleted: { $ne: true },
    }).select("_id").lean();
    if (existing) {
      return { errorCode: "duplicate_entry", result: null };
    }
  }

  const employeeCode = data.employeeCode || (await generateEmployeeCode(scope));

  const employee = await EmployeeModel.create({
    ...data,
    employeeCode,
    managerEmployeeId: data.managerEmployeeId || null,
    status: data.status || "probation",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return { errorCode: "success", result: mapDbToDto(employee) };
};

export interface EmployeeListOptions {
  search?: string;
  status?: string;
  departmentId?: string;
  designationId?: string;
}

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: EmployeeListOptions = {}
): Promise<{ totalCount: number; result: employeeDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildPersonSearchCondition(options.search, ["first_name", "last_name", "employeeCode", "email"]),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      departmentId: "departmentId",
      designationId: "designationId",
    }),
  } as Record<string, unknown>;
  // `status=active,probation` → any of those statuses.
  if (typeof query.status === "string" && query.status.includes(",")) {
    query.status = { $in: query.status.split(",").map((s) => s.trim()).filter(Boolean) };
  }

  const data = await EmployeeModel.find(query)
    .populate("departmentId", "name")
    .populate("designationId", "title")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await EmployeeModel.countDocuments(query);

  // Salary is its own collection (see salary-model.ts) — batch-fetch each
  // listed employee's latest record (by effective_from) rather than a
  // per-row query, and merge net_salary into the DTO for display only.
  const employeeIds = data.map((e) => e._id);
  const salaries = await SalaryModel.find({ employeeId: { $in: employeeIds } }).sort({ effective_from: -1 }).lean();
  const netSalaryByEmployee: Record<string, number | null> = {};
  for (const s of salaries) {
    const key = String(s.employeeId);
    if (!(key in netSalaryByEmployee)) netSalaryByEmployee[key] = s.net_salary ?? null;
  }

  const result = mapDbListToDtoList(data).map((e) => ({
    ...e,
    net_salary: netSalaryByEmployee[e.id] ?? null,
  }));

  return { totalCount: count, result };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<employeeDto | null> => {
  // Populated only for the names (departmentName/designationName) — the
  // mapper still returns plain id strings for departmentId/designationId.
  const data = await EmployeeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .populate("departmentId", "name")
    .populate("designationId", "title")
    .lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateEmployeeInput>,
  filter: Record<string, unknown>,
  scope: TenantScope,
  options: { fromOffboarding?: boolean } = {}
): Promise<EmployeeResult> => {
  data = pickAllowed(data as CreateEmployeeInput, EMPLOYEE_EDITABLE_FIELDS);
  validateEmployeeInput(data, true);
  if (data.status && !options.fromOffboarding) {
    const current = await EmployeeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).select("status").lean();
    if (!current) return { errorCode: "not_found", result: null };
    const changing = current.status !== data.status;
    // Into a leaving status, or back out of one: only through Offboarding.
    if (changing && (EXIT_STATUSES.includes(String(data.status)) || EXIT_STATUSES.includes(String(current.status)))) {
      return { errorCode: "use_offboarding", result: null };
    }
  }
  const invalidRef = await validateReferences(data, scope, id);
  if (invalidRef) {
    return { errorCode: invalidRef, result: null };
  }

  await checkBiometricId(data, scope, id);

  if (data.employeeCode) {
    const clash = await EmployeeModel.findOne({
      _id: { $ne: id },
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      employeeCode: data.employeeCode,
      isDeleted: { $ne: true },
    }).select("_id").lean();
    if (clash) {
      return { errorCode: "duplicate_entry", result: null };
    }
  }

  const updateData: Partial<CreateEmployeeInput> & { weeklyScheduleHistory?: IWeeklyScheduleHistoryEntry[]; ownSchedule?: boolean } = { ...data };

  // Record the schedule that was actually in effect before this change, so
  // the attendance calendar can later tell which days were weekly-off at any
  // given past date instead of applying today's schedule retroactively.
  if (data.weekly_schedule) {
    const existing = await EmployeeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });
    if (existing && !schedulesEqual(data.weekly_schedule, existing.weekly_schedule)) {
      updateData.weeklyScheduleHistory = historyWith(existing.toObject(), data.weekly_schedule);
      // Changed by hand while in a group: the group must not overwrite it later.
      if (existing.attendanceGroupId) updateData.ownSchedule = true;
    }
  }

  const updated = await EmployeeModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: updateData },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }

  // An employee who leaves active/probation can't remain a department's HOD —
  // clear it wherever they're currently set (see department-service.ts, which
  // also blocks assigning a non-eligible employee as HOD in the first place).
  if (data.status && data.status !== "active" && data.status !== "probation") {
    await DepartmentModel.updateMany(
      { hodEmployeeId: updated._id, adminId: scope.adminId, merchantId: scope.merchantId },
      { $set: { hodEmployeeId: null } }
    );
  }

  return { errorCode: "success", result: mapDbToDto(updated) };
};

/**
 * Delete (soft) an employee — refused while something still depends on them
 * (HR audit 1.1): an open loan, a payroll run that isn't finished, or an
 * exit in progress. Their direct reports move up to their own manager, and
 * any department they head loses them as HOD.
 */
const deleteByID = async (
  id: string,
  filter: Record<string, unknown>
): Promise<{ errorCode: "success" | "not_found" | "has_open_loan" | "in_open_payroll" | "has_active_exit" | "has_assets" }> => {
  const employee = await EmployeeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  if (!employee) return { errorCode: "not_found" };
  const tenant = { adminId: employee.adminId, merchantId: employee.merchantId };
  if (await LoanModel.exists({ employeeId: id, ...tenant, status: { $in: ["Pending Manager", "Pending HR", "Pending", "Approved", "Ongoing"] }, isDeleted: { $ne: true } })) {
    return { errorCode: "has_open_loan" };
  }
  if (await PayrollRunModel.exists({ ...tenant, status: { $in: ["Draft", "Pending Approval", "Approved", "Processing"] }, "employees.employeeId": employee._id, isDeleted: { $ne: true } })) {
    return { errorCode: "in_open_payroll" };
  }
  if (await ExitModel.exists({ employeeId: id, ...tenant, status: { $in: ["Notice Period", "Clearance", "Settlement"] }, isDeleted: { $ne: true } })) {
    return { errorCode: "has_active_exit" };
  }
  if (await AssetModel.exists({ assignedToId: employee._id, ...tenant, status: { $nin: ["Disposed", "Voided"] }, isDeleted: { $ne: true } })) {
    return { errorCode: "has_assets" };
  }
  const result = await EmployeeModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: { isDeleted: true } },
    { returnDocument: "after" }
  ).select("_id").lean();
  if (!result) return { errorCode: "not_found" };
  await reassignReports(String(employee._id), employee.managerEmployeeId ? String(employee.managerEmployeeId) : null, tenant);
  return { errorCode: "success" };
};

/** Direct reports move up to the leaver's manager; HOD posts are cleared. */
const reassignReports = async (
  employeeId: string,
  newManagerId: string | null,
  tenant: { adminId?: unknown; merchantId?: unknown }
): Promise<void> => {
  await EmployeeModel.updateMany(
    { managerEmployeeId: employeeId, adminId: tenant.adminId, merchantId: tenant.merchantId } as any,
    { $set: { managerEmployeeId: newManagerId } }
  );
  await DepartmentModel.updateMany(
    { hodEmployeeId: employeeId, adminId: tenant.adminId, merchantId: tenant.merchantId } as any,
    { $set: { hodEmployeeId: null } }
  );
};

/**
 * Probation never ends by itself (tenant decision) — HR either confirms the
 * employee or extends probation to a new date.
 */
const confirmProbation = async (id: string, filter: Record<string, unknown>, actorId: string): Promise<EmployeeResult> => {
  const updated = await EmployeeModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true }, status: "probation" },
    { $set: { status: "active", confirmedOn: new Date(), confirmedBy: new mongoose.Types.ObjectId(actorId) } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) {
    const exists = await EmployeeModel.exists({ _id: id, ...filter, isDeleted: { $ne: true } });
    return { errorCode: exists ? "invalid_status" : "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const extendProbation = async (
  id: string,
  filter: Record<string, unknown>,
  data: { newEndDate?: string; reason?: string },
  actorId: string
): Promise<EmployeeResult> => {
  const employee = await EmployeeModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });
  if (!employee) return { errorCode: "not_found", result: null };
  if (employee.status !== "probation") return { errorCode: "invalid_status", result: null };
  const newEnd = data.newEndDate ? new Date(data.newEndDate) : null;
  if (!newEnd || Number.isNaN(newEnd.getTime())) return { errorCode: "invalid_date", result: null };
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const floor = employee.probation_end && employee.probation_end > today ? employee.probation_end : today;
  if (newEnd <= floor) return { errorCode: "invalid_date", result: null };
  if (newEnd.getTime() > today.getTime() + 2 * 365 * DAY_MS) invalid("Probation cannot be extended more than 2 years ahead.");
  if (data.reason && String(data.reason).length > 500) invalid("Reason can be at most 500 characters.");
  employee.probationHistory = [
    ...(employee.probationHistory || []),
    { previousEnd: employee.probation_end || null, newEnd, reason: data.reason || null, by: new mongoose.Types.ObjectId(actorId), on: new Date() },
  ];
  employee.probation_end = newEnd;
  await employee.save();
  return { errorCode: "success", result: mapDbToDto(employee) };
};

// Employee + department HOD / direct-report changes commit together.
const updateTx = transactional(update);
const deleteByIDTx = transactional(deleteByID);
const reassignReportsTx = (...args: Parameters<typeof reassignReports>) => runInTransaction(() => reassignReports(...args));

export {
  isWeeklyScheduleValid,
  create,
  getAll,
  get,
  updateTx as update,
  deleteByIDTx as deleteByID,
  confirmProbation,
  extendProbation,
  reassignReportsTx as reassignReports,
};
