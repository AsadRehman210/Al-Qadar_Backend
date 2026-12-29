import moment from "moment";
import { transactional } from "../../utility/helper/transaction";
import { AttendancePolicyModel, IAttendancePolicyRules, DEDUCTION_MODES, deductionModeOf } from "../../model/attendance/attendance-policy-model";
import { attendancePolicyDto } from "../../utility/dtos/attendance/attendance-policy-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/attendance/attendance-policy-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { pickAllowed } from "../../utility/helper/pick";
import { AttendanceGroupModel } from "../../model/attendance/attendance-group-model";
import { notFound, cleanText } from "../../utility/helper/input-guard";
import { currentActor, lookupActorName } from "../../utility/helper/audit";
import { tenantToday } from "../../utility/helper/tenant-books";
import { dateKey } from "./work-calendar";
import { toCalendarDate } from "../../utility/helper/date-only";

interface CreateAttendancePolicyInput {
  name: string;
  implementedDate: string;
  salaryCalculationDays?: number;
  notes?: string;
  rules?: IAttendancePolicyRules;
  /** Empty or "default" = the company's default rules. */
  groupId?: string | null;
}

const groupKey = (groupId: unknown): string | null => (groupId && groupId !== "default" ? String(groupId) : null);

type AttendancePolicyErrorCode = "success" | "not_found" | "is_historical" | "invalid_implemented_date" | "starts_tomorrow" | "invalid_rules";

/**
 * Salary calculation days must be 1–31 and every numeric rule 0 or more —
 * a negative deduction per minute (or grace) turned lateness into extra pay,
 * and 0 / negative days broke the daily rate.
 */
const invalidPolicyNumbers = (data: Partial<CreateAttendancePolicyInput>): boolean => {
  if (data.salaryCalculationDays !== undefined && data.salaryCalculationDays !== null) {
    const d = Number(data.salaryCalculationDays);
    if (!Number.isFinite(d) || d < 1 || d > 31) return true;
  }
  const rules = (data.rules || {}) as Record<string, unknown>;
  const badNumber = (key: string, max: number) => {
    const v = rules[key];
    if (v === undefined || v === null || v === "") return false;
    return !Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > max;
  };
  if (rules.deductionMode && !(DEDUCTION_MODES as readonly unknown[]).includes(rules.deductionMode)) return true;
  if (["lateGraceMinutes", "earlyGraceMinutes"].some((k) => badNumber(k, 1440)) || badNumber("deductionPerMinute", 999_999_999)) return true;
  if (badNumber("halfDayBelowHours", 24) || badNumber("absentBelowHours", 24)) return true;
  if (badNumber("requestBackDays", 31) || !Number.isInteger(Number(rules.requestBackDays || 0))) return true;
  const half = Number(rules.halfDayBelowHours || 0);
  return half > 0 && Number(rules.absentBelowHours || 0) > half;
};

const RULE_FIELDS = [
  "alwaysPresent", "lateGraceMinutes", "earlyGraceMinutes", "deductionMode", "deductionPerMinute",
  "managerApprovalEnabled", "managerLateFullDay", "managerEarlyFullDay",
  "halfDayBelowHours", "absentBelowHours", "requestBackDays",
] as const;

interface PolicyValues {
  name?: string | null;
  implementedDate?: Date | string | null;
  salaryCalculationDays?: number | null;
  notes?: string | null;
  rules?: IAttendancePolicyRules | null;
}

// A policy as comparable values; a missing number or switch is 0 / off, and
// dates are compared as calendar days.
const valuesOf = (policy: PolicyValues): Record<string, unknown> => {
  const rules = (policy.rules || {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {
    name: policy.name || "",
    implementedDate: policy.implementedDate ? dateKey(toCalendarDate(policy.implementedDate)) : "",
    salaryCalculationDays: Number(policy.salaryCalculationDays ?? 30),
    notes: policy.notes || "",
  };
  for (const field of RULE_FIELDS) {
    const isNumber = field.endsWith("Minutes") || field.endsWith("Hours") || field === "deductionPerMinute";
    if (field === "deductionMode") out[field] = deductionModeOf(rules);
    else if (field === "requestBackDays") out[field] = Number(rules[field] ?? 3);
    else out[field] = isNumber ? Number(rules[field] || 0) : Boolean(rules[field]);
  }
  return out;
};

const diff = (before: PolicyValues, after: PolicyValues) => {
  const from = valuesOf(before);
  const to = valuesOf(after);
  return Object.keys(to)
    .filter((field) => from[field] !== to[field])
    .map((field) => ({ field, from: from[field], to: to[field] }));
};

// Changes to these alter what a day is worth, so they start a new version.
const AFFECTS_SALARY = new Set<string>([...RULE_FIELDS, "salaryCalculationDays"]);

const logEntry = async (changes: ReturnType<typeof diff>) => {
  const actor = currentActor();
  return { at: new Date(), byName: actor ? await lookupActorName(actor) : null, changes };
};

interface AttendancePolicyResult {
  errorCode: AttendancePolicyErrorCode;
  result: attendancePolicyDto | null;
}

// Auto-closes the tenant's existing current policy (endDate: null) the same
// way salary-service.ts closes an employee's prior salary record — the
// client never has to remember to do this itself.
const create = async (
  data: CreateAttendancePolicyInput,
  scope: TenantScope,
  createdBy: string
): Promise<AttendancePolicyResult> => {
  cleanText(data.name, "Policy name", { max: 100 });
  cleanText(data.notes, "Notes", { max: 1000 });
  if (invalidPolicyNumbers(data)) return { errorCode: "invalid_rules", result: null };
  if (!moment(data.implementedDate).isValid()) return { errorCode: "invalid_implemented_date", result: null };
  const groupId = groupKey(data.groupId);
  if (groupId) {
    const group = /^[a-f0-9]{24}$/i.test(groupId)
      ? await AttendanceGroupModel.exists({ _id: groupId, adminId: scope.adminId ?? null, merchantId: scope.merchantId ?? null })
      : null;
    if (!group) notFound("Attendance group not found.");
  }
  const current = await AttendancePolicyModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    groupId,
    endDate: null,
  });
  // Replacing rules that people are already under starts tomorrow at the
  // soonest; so does a group's first policy when it takes over from the default.
  // Only rules where there were none may start today or earlier.
  const replacing =
    current ||
    (groupId && (await AttendancePolicyModel.exists({ adminId: scope.adminId, merchantId: scope.merchantId, groupId: null })));
  if (replacing && dateKey(toCalendarDate(data.implementedDate as string)) <= (await tenantToday({ ...scope }))) {
    return { errorCode: "starts_tomorrow", result: null };
  }
  // Calendar days only: parsing in the server's own time zone stored them a day early.
  const starts = toCalendarDate(data.implementedDate as string);
  if (current) {
    // New implementedDate must be strictly after the current policy's own
    // start, or `dayBefore` lands before it — an inverted endDate <
    // implementedDate window on the record being closed (same bug class as
    // salary-service.ts's identical auto-close, fixed in the same pass).
    if (!moment.utc(starts).isAfter(moment.utc(toCalendarDate(current.implementedDate as Date)), "day")) {
      return { errorCode: "invalid_implemented_date", result: null };
    }
    const dayBefore = moment.utc(starts).subtract(1, "day").toDate();
    current.endDate = dayBefore;
    await current.save();
  }

  const changes = current ? diff(current, data) : [];
  const policy = await AttendancePolicyModel.create({
    changeLog: changes.length ? [await logEntry(changes)] : [],
    name: data.name,
    implementedDate: starts,
    endDate: null,
    groupId,
    salaryCalculationDays: data.salaryCalculationDays ?? 30,
    notes: data.notes || null,
    rules: data.rules || {},
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(policy) };
};

const getAll = async (filter: Record<string, unknown>): Promise<attendancePolicyDto[]> => {
  const data = await AttendancePolicyModel.find(filter).sort({ implementedDate: -1 }).lean();
  return mapDbListToDtoList(data);
};

const getById = async (id: string, filter: Record<string, unknown>): Promise<attendancePolicyDto | null> => {
  const data = await AttendancePolicyModel.findOne({ _id: id, ...filter }).lean();
  return data ? mapDbToDto(data) : null;
};

const getCurrentPolicy = async (filter: Record<string, unknown>, groupId?: unknown): Promise<attendancePolicyDto | null> => {
  const data = await AttendancePolicyModel.findOne({ ...filter, groupId: groupKey(groupId), endDate: null }).lean();
  return data ? mapDbToDto(data) : null;
};

// Only usable while a policy is still current — editing closed history would
// silently rewrite the past, so it's rejected outright. For the same reason a
// change to any rule does not overwrite the current version: it closes it and
// saves a new one, so earlier days keep the rules they were worked under.
const update = async (
  id: string,
  data: Partial<CreateAttendancePolicyInput>,
  filter: Record<string, unknown>
): Promise<AttendancePolicyResult> => {
  cleanText(data.name, "Policy name", { max: 100 });
  cleanText(data.notes, "Notes", { max: 1000 });
  if (invalidPolicyNumbers(data)) return { errorCode: "invalid_rules", result: null };
  const existing = await AttendancePolicyModel.findOne({ _id: id, ...filter })
    .select("endDate implementedDate adminId merchantId")
    .lean();
  if (!existing) {
    return { errorCode: "not_found", result: null };
  }
  if (existing.endDate !== null) {
    return { errorCode: "is_historical", result: null };
  }

  // endDate / tenant fields / createdBy are never client-editable.
  const changes: Record<string, unknown> = pickAllowed(data, [
    "name", "salaryCalculationDays", "notes", "rules", "implementedDate",
  ] as const);

  const stored = (await AttendancePolicyModel.findOne({ _id: id, ...filter }).lean())!;
  // Fields left out of the request keep their value.
  const next: PolicyValues = {
    ...stored,
    ...changes,
    rules: { ...(stored.rules || {}), ...((changes.rules as IAttendancePolicyRules) || {}) },
  };
  const changed = diff(stored, next);
  if (!changed.length) return { errorCode: "success", result: mapDbToDto(stored) };
  if (changes.rules) changes.rules = next.rules;

  // Nothing an edit does may reach today or an earlier day: rules change from
  // tomorrow at the soonest, and a start date can only be moved while the
  // version has not started yet.
  const today = await tenantToday(filter);
  const tomorrow = moment.utc(today).add(1, "day").format("YYYY-MM-DD");
  const started = dateKey(toCalendarDate(stored.implementedDate as Date));
  const asked = dateKey(toCalendarDate(next.implementedDate as Date));
  if (asked !== started && asked <= today) return { errorCode: "starts_tomorrow", result: null };
  const hasStarted = started <= today;

  if (hasStarted && changed.some((c) => AFFECTS_SALARY.has(c.field))) {
    const effective = asked > today ? asked : tomorrow;
    await AttendancePolicyModel.updateOne(
      { _id: id, ...filter },
      { $set: { endDate: moment.utc(effective).subtract(1, "day").toDate() } }
    );
    const version = await AttendancePolicyModel.create({
      name: next.name,
      implementedDate: toCalendarDate(effective),
      endDate: null,
      groupId: stored.groupId ?? null,
      salaryCalculationDays: next.salaryCalculationDays ?? 30,
      notes: next.notes || null,
      rules: next.rules || {},
      changeLog: [await logEntry(diff(stored, { ...next, implementedDate: effective }))],
      adminId: stored.adminId,
      merchantId: stored.merchantId,
    });
    return { errorCode: "success", result: mapDbToDto(version) };
  }

  // Moving the current policy's start date must keep the history chain
  // intact: still strictly after the previous policy's own start, and the
  // previous policy's endDate follows it to the day before.
  if (hasStarted) delete changes.implementedDate;
  const logged = hasStarted ? changed.filter((c) => c.field !== "implementedDate") : changed;
  if (!logged.length) return { errorCode: "success", result: mapDbToDto(stored) };

  if (changes.implementedDate) {
    const newStart = moment.utc(toCalendarDate(changes.implementedDate as string));
    const previous = await AttendancePolicyModel.findOne({
      adminId: existing.adminId,
      merchantId: existing.merchantId,
      groupId: stored.groupId ?? null,
      _id: { $ne: id },
      endDate: { $ne: null },
    }).sort({ implementedDate: -1 });
    if (previous) {
      if (!newStart.isAfter(moment.utc(toCalendarDate(previous.implementedDate as Date)), "day")) {
        return { errorCode: "invalid_implemented_date", result: null };
      }
      previous.endDate = newStart.clone().subtract(1, "day").toDate();
      await previous.save();
    }
    changes.implementedDate = newStart.toDate();
  }

  const updated = await AttendancePolicyModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: changes, $push: { changeLog: await logEntry(logged) } },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// Closing the previous policy and saving the new one commit together.
const createTx = transactional(create);
const updateTx = transactional(update);

export { createTx as create, getAll, getById, getCurrentPolicy, updateTx as update };
