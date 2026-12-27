import { AttendanceDeviceModel, IAttendanceDevice, UnmatchedPunchModel } from "../../model/attendance/attendance-device-model";
import { importPunches } from "./attendance-import-service";

export interface Punch {
  code: string;
  date: string;
  time: string;
}

export type Device = IAttendanceDevice & { _id: unknown };

const CHUNK = 5000;

// One machine at a time per company: two requests working on the same day
// would otherwise race to create its record.
const queues = new Map<string, Promise<unknown>>();
const inTurn = <T>(key: string, job: () => Promise<T>): Promise<T> => {
  const run = (queues.get(key) || Promise.resolve()).then(job, job);
  queues.set(key, run.catch(() => undefined));
  return run;
};

/**
 * Takes a machine's punches into attendance. Days entered by hand are never
 * overwritten. Returns how many punches found an employee and how many did not.
 */
export const takePunches = (device: Device, punches: Punch[]) =>
  inTurn(`${device.adminId}:${device.merchantId}`, async () => {
    const scope = { adminId: device.adminId ? String(device.adminId) : null, merchantId: device.merchantId ? String(device.merchantId) : null };
    const unknown = new Set<string>();
    for (let i = 0; i < punches.length; i += CHUNK) {
      const result = await importPunches({ rows: punches.slice(i, i + CHUNK), preview: false }, scope, String(device.createdBy));
      for (const u of result.unknown) unknown.add(u.code);
    }
    const unmatched = punches.filter((p) => unknown.has(p.code));
    if (unmatched.length) {
      await UnmatchedPunchModel.bulkWrite(
        unmatched.map((p) => ({
          updateOne: { filter: { deviceId: device._id, ...p }, update: { $setOnInsert: { deviceId: device._id, ...p } }, upsert: true },
        })) as any
      );
    }
    if (punches.length) await AttendanceDeviceModel.updateOne({ _id: device._id }, { $set: { lastPunchAt: new Date(), lastSeenAt: new Date() } });
    return { accepted: punches.length - unmatched.length, unmatched: unmatched.length };
  });

const WALL_CLOCK = /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)(?::\d{2}(?:\.\d+)?)?(?:[+-]\d{2}:?\d{2})?$/;

/** The clock time as the machine shows it. A UTC ("Z") time is refused: it is not the company's clock. */
export const readMoment = (value: unknown): { date: string; time: string } | null => {
  const m = typeof value === "string" ? value.trim().match(WALL_CLOCK) : null;
  return m ? { date: m[1], time: `${m[2]}:${m[3]}` } : null;
};

/** ZKTeco attendance lines: PIN <tab> YYYY-MM-DD HH:MM:SS <tab> status <tab> ... */
export const readZkLines = (body: string): Punch[] =>
  body.split(/\r?\n/).flatMap((line) => {
    const [code, at] = line.split("\t");
    const moment = readMoment(at);
    return code?.trim() && moment ? [{ code: code.trim(), ...moment }] : [];
  });

const pick = (item: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined), item);

/** Any sender's JSON: a list, {records|data|punches: list}, or one punch. */
export const readJson = (device: Device, body: unknown): { punches: Punch[]; bad: number } => {
  const holder = body as Record<string, unknown> | undefined;
  const list = Array.isArray(body) ? body : ((holder?.records ?? holder?.data ?? holder?.punches) as unknown);
  const items = Array.isArray(list) ? list : body && typeof body === "object" ? [body] : [];
  const punches: Punch[] = [];
  for (const item of items) {
    const code = String(pick(item, device.codeField || "code") ?? "").trim();
    const moment = readMoment(pick(item, device.timeField || "time"));
    if (code && moment) punches.push({ code, ...moment });
  }
  return { punches, bad: items.length - punches.length };
};
