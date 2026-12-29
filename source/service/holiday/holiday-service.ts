import { invalid, cleanText } from "../../utility/helper/input-guard";
import { toCalendarDate } from "../../utility/helper/date-only";
import { HolidayModel } from "../../model/holiday/holiday-model";
import { holidayDto } from "../../utility/dtos/holiday/holiday-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/holiday/holiday-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { stripProtected } from "../../utility/helper/pick";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";

export interface HolidayListOptions {
  search?: string;
  type?: string;
  recurring?: string;
}

interface CreateHolidayInput {
  name: string;
  date: string;
  type?: string;
  recurring?: boolean;
}

interface HolidayResult {
  errorCode: "success" | "not_found" | "duplicate";
  result: holidayDto | null;
}

const HOLIDAY_TYPES = ["Public", "Company", "Optional"];

/** findOneAndUpdate skips the schema, so create and update are both checked here. */
const validateInput = (data: Partial<CreateHolidayInput>, partial: boolean): void => {
  if (!partial || data.name !== undefined) data.name = cleanText(data.name, "Holiday name", { max: 100, required: true });
  if (!partial || data.date !== undefined) {
    const day = toCalendarDate(data.date as string);
    if (!data.date || Number.isNaN(day.getTime())) invalid("Holiday date is not a valid date.");
    if (day.getUTCFullYear() < 2000 || day.getUTCFullYear() > 2100) invalid("Holiday date must be between 2000 and 2100.");
  }
  if (data.type && !HOLIDAY_TYPES.includes(String(data.type))) invalid("Holiday type must be Public, Company or Optional.");
};

/** The same holiday (name and date) is entered once per company. */
const sameHoliday = (name: string, date: Date, owner: Record<string, unknown>, excludeId?: string) =>
  HolidayModel.exists({
    ...owner,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    isDeleted: { $ne: true },
    date,
    name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
  });

const create = async (
  data: CreateHolidayInput,
  scope: TenantScope,
  createdBy: string
): Promise<HolidayResult> => {
  validateInput(data, false);
  const date = toCalendarDate(data.date);
  const clash = await sameHoliday(data.name, date, { adminId: scope.adminId, merchantId: scope.merchantId });
  if (clash) return { errorCode: "duplicate", result: null };
  const holiday = await HolidayModel.create({
    name: data.name,
    date,
    type: data.type || "Public",
    // Not recurring unless asked: a lunar holiday (Eid…) falls on a different
    // date every year, so repeating it on the same date was wrong.
    recurring: data.recurring ?? false,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return { errorCode: "success", result: mapDbToDto(holiday) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: HolidayListOptions = {}
): Promise<{ totalCount: number; result: holidayDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["name"]),
    ...buildExactFilters(options as Record<string, unknown>, { type: "type" }),
  };
  if (options.recurring !== undefined && options.recurring !== "") {
    query.recurring = options.recurring === "true";
  }

  const data = await HolidayModel.find(query).skip(startIndex).limit(limit).sort({ date: 1 }).lean();
  const count = await HolidayModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

interface HolidaySummary {
  total: number;
  upcoming: number;
  next: holidayDto | null;
}

// Tenant-wide totals independent of pagination/search — used for the list
// page's stat cards ("total", "upcoming", "next holiday").
const getSummary = async (filter: Record<string, unknown>): Promise<HolidaySummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const [total, upcoming, nextDoc] = await Promise.all([
    HolidayModel.countDocuments(base),
    HolidayModel.countDocuments({ ...base, date: { $gte: todayStart } }),
    HolidayModel.findOne({ ...base, date: { $gte: todayStart } }).sort({ date: 1 }).lean(),
  ]);

  return { total, upcoming, next: nextDoc ? mapDbToDto(nextDoc) : null };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<holidayDto | null> => {
  const data = await HolidayModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (
  id: string,
  data: Partial<CreateHolidayInput>,
  filter: Record<string, unknown>
): Promise<HolidayResult> => {
  validateInput(data, true);
  const current = await HolidayModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } }).select("name date adminId merchantId").lean();
  if (!current) return { errorCode: "not_found", result: null };
  const clash = await sameHoliday(
    String(data.name ?? current.name),
    data.date ? toCalendarDate(data.date) : (current.date as Date),
    { adminId: current.adminId, merchantId: current.merchantId },
    id
  );
  if (clash) return { errorCode: "duplicate", result: null };
  const updatePayload: Record<string, unknown> = stripProtected(data);
  // Same calendar-date storage as create (new Date() could shift it a day).
  if (data.date) updatePayload.date = toCalendarDate(data.date);

  const updated = await HolidayModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).lean();

  if (!updated) return { errorCode: "not_found", result: null };
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<boolean> => {
  const result = await HolidayModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: { isDeleted: true } },
    { returnDocument: "after" }
  ).select("_id").lean();
  return Boolean(result);
};

/**
 * Used by Attendance marking to auto-detect a holiday for a given date —
 * `recurring` holidays match on month+day across any year, others match
 * the exact stored date.
 */
const getForDate = async (dateStr: string, filter: Record<string, unknown>): Promise<holidayDto | null> => {
  const target = new Date(dateStr);
  const month = target.getUTCMonth();
  const day = target.getUTCDate();

  const query = { ...filter, isDeleted: { $ne: true } };
  const candidates = await HolidayModel.find(query).lean();

  const match = candidates.find((h) => {
    if (!h.date) return false;
    if (h.recurring) {
      return h.date.getUTCMonth() === month && h.date.getUTCDate() === day;
    }
    return (
      h.date.getUTCFullYear() === target.getUTCFullYear() &&
      h.date.getUTCMonth() === month &&
      h.date.getUTCDate() === day
    );
  });

  return match ? mapDbToDto(match) : null;
};

export { create, getAll, getSummary, get, update, deleteByID, getForDate };
