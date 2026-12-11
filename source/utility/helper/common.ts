import { HttpStatus, ErrorCode, ErrorCodeInternal } from "./constants/enum";
import * as message from "./constants/message";

// Mongoose's `timestamps: true` sets createdAt and updatedAt to the exact
// same instant on insert (a single `now` shared by both fields internally) —
// so "updatedAt still equals createdAt" is a reliable, universal signal that
// a record has never actually been updated since creation. Every controller
// in this codebase routes its response through success()/pagination()/
// successList() below, so stripping the field there (rather than in each of
// the 50+ individual mappers) fixes this app-wide in one place: a freshly
// created record's response carries only createdAt; updatedAt only appears
// once a real update has moved it away from createdAt.
const stripUnchangedUpdatedAt = (value: any, seen: Set<any> = new Set()): any => {
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return value;
  }
  if (seen.has(value)) return value;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) stripUnchangedUpdatedAt(item, seen);
    return value;
  }

  if (
    Object.prototype.hasOwnProperty.call(value, "createdAt") &&
    Object.prototype.hasOwnProperty.call(value, "updatedAt") &&
    value.createdAt &&
    value.updatedAt
  ) {
    const createdTime = new Date(value.createdAt).getTime();
    const updatedTime = new Date(value.updatedAt).getTime();
    if (!Number.isNaN(createdTime) && createdTime === updatedTime) {
      delete value.updatedAt;
      // The audit plugin also stamps updatedBy on insert; a never-updated
      // record has no "updated by" either.
      delete value.updatedBy;
      delete value.updatedByName;
    }
  }

  for (const key of Object.keys(value)) {
    stripUnchangedUpdatedAt(value[key], seen);
  }
  return value;
};

interface ApiResponse {
  error_code?: number | null;
  success?: boolean | null;
  status?: HttpStatus | null;
  total_records?: number | null;
  page_number?: number | null;
  total_pages?: number | null;
  message?: string | null;
  error_message?: any | null;
  result?: any | null;
  // Optional extra payload alongside a paginated `result` — e.g. filter-aware
  // summary stats for a list's stat cards, computed over the same query as
  // the page itself rather than requiring a separate endpoint/request.
  misc_data?: any | null;
}

const createApiResponsePagination = (): ApiResponse => ({
  error_code: null,
  success: null,
  status: null,
  total_records: null,
  page_number: null,
  total_pages: null,
  message: null,
  error_message: null,
  result: null,
  misc_data: null,
});

const createApiResponse = (): ApiResponse => ({
  error_code: null,
  success: null,
  status: null,
  message: null,
  error_message: null,
  result: null,
});

const success = <T>(message: string, error_code: ErrorCode, data?: T): ApiResponse => {
  const response: ApiResponse = createApiResponse();
  response.error_code = error_code;
  response.success = true;
  response.status = HttpStatus.ok;
  response.message = message;
  response.result = stripUnchangedUpdatedAt(data) ?? null;
  return response;
};

const pagination = <T>(
  data: T,
  total_records: number,
  page: number,
  limit: number,
  misc_data?: unknown
): ApiResponse => {
  const response: ApiResponse = createApiResponsePagination();
  response.error_code = ErrorCode.success;
  response.success = true;
  response.status = HttpStatus.ok;
  response.message = message.Messages.MSG_DATA_FOUND;
  response.total_records = total_records;
  response.page_number = page;
  response.total_pages = Math.ceil(total_records / limit);
  response.result = stripUnchangedUpdatedAt(data);
  if (misc_data !== undefined) response.misc_data = misc_data;
  return response;
};

const successList = <T>(list: T[] = [], message: string, error_code: ErrorCode): ApiResponse => {
  const response: ApiResponse = createApiResponse();
  response.error_code = error_code;
  response.success = true;
  response.status = HttpStatus.ok;
  response.message = message;
  response.result = stripUnchangedUpdatedAt(list);
  return response;
};

/**
 * Controllers wrap every handler in try/catch and report caught errors as
 * `exception` (500). Most of those are really bad input that Mongoose rejected
 * (a malformed id in the URL, an unknown enum value, an unparseable date, a
 * unique-index clash), so map them here — once — to the client errors they are.
 */
const classifyException = (raw: unknown): { code: ErrorCode; message: string; detail: string } | null => {
  const text = String((raw as { message?: string })?.message ?? raw ?? "");
  // Thrown by utility/helper/input-guard.ts — the rest is the user message.
  if (text.startsWith("VALIDATION:")) {
    return { code: ErrorCode.failed, message: text.slice("VALIDATION:".length), detail: text.slice("VALIDATION:".length) };
  }
  if (text.startsWith("NOTFOUND:")) {
    return { code: ErrorCode.not_exist, message: text.slice("NOTFOUND:".length), detail: text.slice("NOTFOUND:".length) };
  }
  if (/Cast to ObjectId failed/i.test(text)) {
    return { code: ErrorCode.not_exist, message: message.Messages.MSG_NO_RECORD, detail: "Invalid id." };
  }
  if (/E11000 duplicate key/i.test(text)) {
    const field = text.match(/index: \S*?_?(\w+)_1\s+dup key/)?.[1];
    return {
      code: ErrorCode.duplicate_entry,
      message: message.Messages.MSG_DUPLICATE_ENTRY,
      detail: field ? `Duplicate value for "${field}".` : "Duplicate value.",
    };
  }
  const enumField = text.match(/`([^`]*)` is not a valid enum value for path `([^`]+)`/);
  if (enumField) {
    return { code: ErrorCode.failed, message: `Invalid value "${enumField[1]}" for ${enumField[2]}.`, detail: text };
  }
  const castField = text.match(/Cast to (\w+) failed for value .*? at path "([^"]+)"/);
  if (castField) {
    return { code: ErrorCode.failed, message: `Invalid ${castField[1].toLowerCase()} for ${castField[2]}.`, detail: text };
  }
  if (/validation failed/i.test(text)) {
    return { code: ErrorCode.failed, message: message.Messages.MSG_INVALID_DATA, detail: text };
  }
  return null;
};

const error = (message: string, error_code: ErrorCode | ErrorCodeInternal, error?: any): ApiResponse => {
  if (error_code === ErrorCode.exception && error) {
    const mapped = classifyException(error);
    if (mapped) {
      const r: ApiResponse = createApiResponse();
      r.error_code = mapped.code;
      r.success = false;
      r.status = HttpStatus.ok;
      r.message = mapped.message;
      r.result = null;
      r.error_message = mapped.detail;
      return r;
    }
  }
  const response: ApiResponse = createApiResponse();
  response.error_code = error_code;
  response.success = false;
  response.status = HttpStatus.ok;
  response.message = message;
  response.result = null;
  response.error_message = error || null;
  return response;
};

export { success, pagination, successList, error };
