import { AttendanceModel } from "../../model/attendance/attendance-model";
import { AttendancePunchModel } from "../../model/attendance/attendance-punch-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { toCalendarDate } from "../../utility/helper/date-only";
import { invalid } from "../../utility/helper/input-guard";
import { scheduledDay } from "./work-calendar";
import { markAttendance, validateMark } from "./attendance-service";

const MAX_ROWS = 10000;
/** A second touch within this long of the first is the same punch. */
const DOUBLE_PUNCH_MINUTES = 5;
const DAY_MS = 86400000;

interface PunchRow {
  code: string;
  date: string;
  time: string;
}

interface DayOutcome {
  code: string | null;
  employeeName: string;
  date: string;
  checkIn: string;
  checkOut: string | null;
  result: "new" | "update" | "unchanged" | "skipped";
  reason: string | null;
}

const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const shiftDate = (date: string, days: number): string => new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
const isDay = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(Date.parse(value) || 0).toISOString().slice(0, 10) === value;
const isTime = (value: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/**
 * The working day a punch belongs to. A night shift that started the evening
 * before owns the morning punches, up to halfway to its next start.
 */
const workDayOf = (employee: Parameters<typeof scheduledDay>[0], date: string, time: string): string => {
  const previous = scheduledDay(employee, toCalendarDate(shiftDate(date, -1)));
  if (!previous?.isWorking || !previous.start || !previous.end) return date;
  const [start, end] = [minutes(previous.start), minutes(previous.end)];
  return end < start && minutes(time) < (start + end) / 2 ? shiftDate(date, -1) : date;
};

/**
 * Machine export into attendance. Punches are kept, so importing overlapping
 * files adds to a day instead of replacing it. With `preview` nothing is written.
 */
const importPunches = async (
  body: { rows?: unknown; preview?: unknown; replace?: unknown },
  scope: TenantScope,
  createdBy: string
) => {
  const tenant = { adminId: scope.adminId ?? null, merchantId: scope.merchantId ?? null };
  const rows = Array.isArray(body.rows) ? (body.rows as PunchRow[]) : [];
  if (!rows.length) invalid("The file has no punches to import.");
  if (rows.length > MAX_ROWS) invalid("Import at most 10000 punches at a time; split the file.");
  const preview = body.preview !== false;

  const employees = await EmployeeModel.find({ ...tenant, isDeleted: { $ne: true } })
    .select("first_name last_name employeeCode biometricId weekly_schedule weeklyScheduleHistory")
    .lean();
  const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();
  const byCode = new Map<string, (typeof employees)[number]>();
  for (const e of employees) if (e.employeeCode) byCode.set(lower(e.employeeCode), e);
  // The machine's own number wins over an employee code that happens to match.
  for (const e of employees) if (e.biometricId) byCode.set(lower(e.biometricId), e);
  const byId = new Map(employees.map((e) => [String(e._id), e]));

  let badRows = 0;
  const unknown = new Map<string, number>();
  const incoming = new Map<string, Set<string>>(); // employeeId -> "date time"
  for (const row of rows) {
    const code = String(row?.code ?? "").trim();
    const date = String(row?.date ?? "");
    const time = String(row?.time ?? "");
    if (!code || !isDay(date) || !isTime(time)) {
      badRows += 1;
      continue;
    }
    const employee = byCode.get(lower(code));
    if (!employee) {
      unknown.set(code, (unknown.get(code) || 0) + 1);
      continue;
    }
    const id = String(employee._id);
    if (!incoming.has(id)) incoming.set(id, new Set());
    incoming.get(id)!.add(`${date} ${time}`);
  }

  const days: DayOutcome[] = [];
  for (const [employeeId, punches] of incoming) {
    const employee = byId.get(employeeId)!;
    const dates = [...punches].map((p) => p.slice(0, 10)).sort();
    const stored = await AttendancePunchModel.find({
      ...tenant,
      employeeId,
      at: { $gte: shiftDate(dates[0], -1), $lt: shiftDate(dates[dates.length - 1], 3) },
    })
      .select("at")
      .lean();

    const byDay = new Map<string, string[]>();
    const touched = new Set<string>();
    for (const at of new Set([...stored.map((p) => p.at), ...punches])) {
      const day = workDayOf(employee, at.slice(0, 10), at.slice(11));
      byDay.set(day, [...(byDay.get(day) || []), at]);
      if (punches.has(at)) touched.add(day);
    }

    if (!preview) {
      await AttendancePunchModel.bulkWrite(
        [...punches].map((at) => ({
          updateOne: { filter: { ...tenant, employeeId, at }, update: { $setOnInsert: { ...tenant, employeeId, at } }, upsert: true },
        })) as any
      );
    }

    for (const day of [...touched].sort()) {
      const list = byDay.get(day)!.sort();
      const first = list[0];
      const last = list[list.length - 1];
      const apart = (Date.parse(last.replace(" ", "T") + "Z") - Date.parse(first.replace(" ", "T") + "Z")) / 60000;
      const checkIn = first.slice(11);
      const checkOut = apart > DOUBLE_PUNCH_MINUTES ? last.slice(11) : null;
      const outcome: DayOutcome = {
        code: employee.employeeCode || null,
        employeeName: `${employee.first_name || ""} ${employee.last_name || ""}`.trim(),
        date: day,
        checkIn,
        checkOut,
        result: "new",
        reason: null,
      };
      days.push(outcome);

      const date = toCalendarDate(day);
      const check = await validateMark(employeeId, date, checkIn, checkOut, null, scope);
      if (check !== "success") {
        Object.assign(outcome, { result: "skipped", reason: check });
        continue;
      }
      const existing = await AttendanceModel.findOne({ ...tenant, employeeId, date, isDeleted: { $ne: true } }).lean();
      if (existing) {
        if (existing.source !== "machine" && body.replace !== true) {
          Object.assign(outcome, { result: "skipped", reason: "entered_by_hand" });
          continue;
        }
        if (existing.source === "machine" && existing.checkIn === checkIn && (existing.checkOut || null) === checkOut) {
          outcome.result = "unchanged";
          continue;
        }
        outcome.result = "update";
      }
      if (preview) continue;

      const saved = await markAttendance(
        {
          employeeId,
          date: day,
          checkIn,
          checkOut,
          // What HR noted or a manager excused stays with the day.
          shiftType: existing?.shiftType,
          notes: existing?.notes,
          lateApproved: Boolean(existing?.lateApproved),
          earlyApproved: Boolean(existing?.earlyApproved),
          overwrite: true,
        } as Parameters<typeof markAttendance>[0],
        scope,
        createdBy,
        "machine"
      );
      if (saved.errorCode !== "success") Object.assign(outcome, { result: "skipped", reason: saved.errorCode });
    }
  }

  days.sort((a, b) => a.date.localeCompare(b.date) || a.employeeName.localeCompare(b.employeeName));
  const count = (result: DayOutcome["result"]) => days.filter((d) => d.result === result).length;
  return {
    preview,
    totals: {
      punches: rows.length,
      badRows,
      new: count("new"),
      update: count("update"),
      unchanged: count("unchanged"),
      skipped: count("skipped"),
      incomplete: days.filter((d) => !d.checkOut && d.result !== "skipped").length,
    },
    unknown: [...unknown].map(([code, punches]) => ({ code, punches })),
    days,
  };
};

export { importPunches };
