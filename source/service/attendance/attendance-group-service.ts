import { AttendanceGroupModel } from "../../model/attendance/attendance-group-model";
import { AttendancePolicyModel } from "../../model/attendance/attendance-policy-model";
import { EmployeeModel, IWeeklyScheduleDay } from "../../model/employee/employee-model";
import { DepartmentModel } from "../../model/department/department-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { invalid, notFound } from "../../utility/helper/input-guard";
import { runInTransaction } from "../../utility/helper/transaction";
import { todayCalendarDate } from "../../utility/helper/date-only";
import { isWeeklyScheduleValid } from "../employee/employee-service";
import { historyWith, schedulesEqual } from "./schedule-history";
import { dateKey } from "./work-calendar";

export const DEFAULT_GROUP = "default";

interface GroupInput {
  name?: string;
  weeklySchedule?: IWeeklyScheduleDay[];
}

const tenant = (scope: TenantScope) => ({ adminId: scope.adminId ?? null, merchantId: scope.merchantId ?? null });

const OBJECT_ID = /^[a-f0-9]{24}$/i;

const findGroup = async (id: string, scope: TenantScope) => {
  const group = OBJECT_ID.test(id) ? await AttendanceGroupModel.findOne({ _id: id, ...tenant(scope) }).lean() : null;
  return group || notFound("Attendance group not found.");
};

const checkInput = async (data: GroupInput, scope: TenantScope, ownId?: string): Promise<void> => {
  if (data.name !== undefined) {
    const name = String(data.name).trim();
    if (name.length < 2 || name.length > 100) invalid("Group name must be 2 to 100 characters.");
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const same = await AttendanceGroupModel.findOne({ ...tenant(scope), name: new RegExp(`^${escaped}$`, "i") }).lean();
    if (same && String(same._id) !== ownId) invalid("A group with this name already exists.");
  }
  if (data.weeklySchedule?.length && !isWeeklyScheduleValid(data.weeklySchedule)) {
    invalid("At least one working day is required, and each working day needs a start and an end time that differ.");
  }
};

// Writes the group's hours onto members who have not been given their own.
const applySchedule = async (filter: Record<string, unknown>, schedule: IWeeklyScheduleDay[] | undefined) => {
  if (!schedule?.length) return;
  const members = await EmployeeModel.find({ ...filter, ownSchedule: { $ne: true }, isDeleted: { $ne: true } })
    .select("weekly_schedule weeklyScheduleHistory joining_date createdAt")
    .lean();
  for (const member of members) {
    if (schedulesEqual(schedule, member.weekly_schedule)) continue;
    await EmployeeModel.updateOne(
      { _id: member._id },
      { $set: { weekly_schedule: schedule, weeklyScheduleHistory: historyWith(member as never, schedule) } }
    );
  }
};

const toDto = (group: any, memberCount: number, policy: any) => ({
  id: String(group._id),
  name: group.name,
  weeklySchedule: group.weeklySchedule || [],
  memberCount,
  policyId: policy ? String(policy._id) : null,
  policyName: policy?.name || null,
});

/** The default group first, then the company's own groups. */
const getAll = async (scope: TenantScope) => {
  const [groups, policies, counts] = await Promise.all([
    AttendanceGroupModel.find(tenant(scope)).sort({ name: 1 }).lean(),
    AttendancePolicyModel.find({ ...tenant(scope), endDate: null }).lean(),
    EmployeeModel.aggregate<{ _id: unknown; count: number }>([
      { $match: { ...tenantIds(scope), isDeleted: { $ne: true } } },
      { $group: { _id: "$attendanceGroupId", count: { $sum: 1 } } },
    ]),
  ]);
  const countOf = (id: string) => counts.find((c) => String(c._id || "") === id)?.count || 0;
  const policyOf = (id: string) => policies.find((p) => String(p.groupId || "") === id);

  return [
    { ...toDto({ _id: DEFAULT_GROUP, name: null }, countOf(""), policyOf("")) },
    ...groups.map((g) => toDto(g, countOf(String(g._id)), policyOf(String(g._id)))),
  ];
};

// Aggregation does not cast ids the way queries do.
const tenantIds = (scope: TenantScope) => {
  const cast = (value: unknown) => (value ? EmployeeModel.base.Types.ObjectId.createFromHexString(String(value)) : null);
  return { adminId: cast(scope.adminId), merchantId: cast(scope.merchantId) };
};

const create = async (data: GroupInput, scope: TenantScope, createdBy: string) => {
  await checkInput({ ...data, name: data.name ?? "" }, scope);
  const group = await AttendanceGroupModel.create({
    name: String(data.name).trim(),
    weeklySchedule: data.weeklySchedule || [],
    ...tenant(scope),
    createdBy,
  });
  return toDto(group, 0, null);
};

const update = async (id: string, data: GroupInput, scope: TenantScope) => {
  const group = await findGroup(id, scope);
  await checkInput(data, scope, String(group._id));
  const changes: Record<string, unknown> = {};
  if (data.name !== undefined) changes.name = String(data.name).trim();
  if (data.weeklySchedule !== undefined) changes.weeklySchedule = data.weeklySchedule;
  await AttendanceGroupModel.updateOne({ _id: group._id }, { $set: changes });
  await applySchedule({ ...tenant(scope), attendanceGroupId: group._id }, data.weeklySchedule);
  return { id: String(group._id) };
};

const getMembers = async (id: string, scope: TenantScope) => {
  const groupId = id === DEFAULT_GROUP ? null : (await findGroup(id, scope))._id;
  const members = await EmployeeModel.find({ ...tenant(scope), attendanceGroupId: groupId, isDeleted: { $ne: true } })
    .select("first_name last_name employeeCode ownSchedule")
    .sort({ first_name: 1 })
    .lean();
  return members.map((m) => ({
    id: String(m._id),
    name: `${m.first_name || ""} ${m.last_name || ""}`.trim(),
    employeeCode: m.employeeCode || null,
    ownSchedule: Boolean(m.ownSchedule),
  }));
};

/** Moves employees (picked one by one, or a whole department) into a group, from today. */
const addMembers = async (id: string, data: { employeeIds?: string[]; departmentId?: string }, scope: TenantScope) => {
  const group = id === DEFAULT_GROUP ? null : await findGroup(id, scope);
  const ids = (data.employeeIds || []).map(String);
  if (ids.some((e) => !OBJECT_ID.test(e))) invalid("Choose valid employees.");
  if (data.departmentId) {
    const department = OBJECT_ID.test(data.departmentId)
      ? await DepartmentModel.findOne({ _id: data.departmentId, ...tenant(scope) }).lean()
      : null;
    if (!department) invalid("Department not found.");
  }
  if (!ids.length && !data.departmentId) invalid("Choose employees or a department.");

  const either: Record<string, unknown>[] = [];
  if (ids.length) either.push({ _id: { $in: ids } });
  if (data.departmentId) either.push({ departmentId: data.departmentId });
  const employees = await EmployeeModel.find({ ...tenant(scope), isDeleted: { $ne: true }, $or: either })
    .select("attendanceGroupId attendanceGroupHistory")
    .lean();

  const groupId = group ? group._id : null;
  const today = todayCalendarDate();
  const moved = employees.filter((e) => String(e.attendanceGroupId || "") !== String(groupId || ""));
  for (const employee of moved) {
    // One entry per day: a second move on the same day replaces the first.
    const history = (employee.attendanceGroupHistory || []).filter((h) => dateKey(h.effectiveFrom) !== dateKey(today));
    await EmployeeModel.updateOne(
      { _id: employee._id },
      { $set: { attendanceGroupId: groupId, attendanceGroupHistory: [...history, { groupId, effectiveFrom: today }] } }
    );
  }
  if (group) await applySchedule({ _id: { $in: moved.map((e) => e._id) } }, group.weeklySchedule);
  return { moved: moved.length };
};

/** Turning own hours off puts the member back on the group's hours from today. */
const setOwnSchedule = async (employeeId: string, ownSchedule: boolean, scope: TenantScope) => {
  const employee = OBJECT_ID.test(employeeId)
    ? await EmployeeModel.findOne({ _id: employeeId, ...tenant(scope), isDeleted: { $ne: true } })
        .select("attendanceGroupId")
        .lean()
    : null;
  if (!employee) return notFound("Employee not found.");
  await EmployeeModel.updateOne({ _id: employee._id }, { $set: { ownSchedule } });
  if (!ownSchedule && employee.attendanceGroupId) {
    const group = await findGroup(String(employee.attendanceGroupId), scope);
    await applySchedule({ _id: employee._id }, group.weeklySchedule);
  }
  return { id: String(employee._id), ownSchedule };
};

// Each of these writes several records; they commit together.
const updateTx = (...args: Parameters<typeof update>) => runInTransaction(() => update(...args));
const addMembersTx = (...args: Parameters<typeof addMembers>) => runInTransaction(() => addMembers(...args));
const setOwnScheduleTx = (...args: Parameters<typeof setOwnSchedule>) => runInTransaction(() => setOwnSchedule(...args));

export { getAll, getMembers, create, updateTx as update, addMembersTx as addMembers, setOwnScheduleTx as setOwnSchedule };
