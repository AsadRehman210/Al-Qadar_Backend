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
  response.total_pages = limit > 0 ? Math.ceil(total_records / limit) : 1;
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
// "employeeId" -> "Employee", "first_name" -> "First name", "products" -> "Products".
const humanizeField = (key: string): string => {
  const last = String(key).split(".").pop() || String(key);
  const words = last
    .replace(/\?$/, "")
    .replace(/(Id|_id)$/, "")
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : String(key);
};

// Mongoose "X validation failed: a: msg, b: msg" -> "A is required. B ..." so the
// reason reaches the toast instead of a bare "Invalid Data.".
const describeValidation = (text: string): string | null => {
  const body = text.split(/validation failed:\s*/i)[1];
  if (!body) return null;
  const parts = body.split(/,\s*(?=[\w.]+:\s)/).map((seg) => {
    const m = seg.match(/^([\w.]+):\s*(.*)$/);
    if (!m) return seg.trim();
    const label = humanizeField(m[1]);
    const msg = m[2].trim();
    if (/is required/i.test(msg)) return `${label} is required.`;
    const en = msg.match(/`([^`]*)` is not a valid enum value/);
    if (en) return `Invalid value "${en[1]}" for ${label}.`;
    if (/Cast to/i.test(msg)) return `Invalid value for ${label}.`;
    const mn = msg.match(/is less than minimum allowed value \((.*?)\)/);
    if (mn) return `${label} must be at least ${mn[1]}.`;
    const mx = msg.match(/is more than maximum allowed value \((.*?)\)/);
    if (mx) return `${label} must be at most ${mx[1]}.`;
    return msg.replace(/^Path `[^`]+`\s*/, `${label} `);
  });
  return parts.filter(Boolean).join(" ") || null;
};

const classifyException = (raw: unknown): { code: ErrorCode; message: string; detail: string } | null => {
  const text = String((raw as { message?: string })?.message ?? raw ?? "");
  // Thrown by utility/helper/input-guard.ts — the rest is the user message.
  if (text.startsWith("VALIDATION:")) {
    return { code: ErrorCode.failed, message: text.slice("VALIDATION:".length), detail: text.slice("VALIDATION:".length) };
  }
  if (text.startsWith("NOTFOUND:")) {
    return { code: ErrorCode.not_exist, message: text.slice("NOTFOUND:".length), detail: text.slice("NOTFOUND:".length) };
  }
  // The database went away while this request was running. The change may or may
  // not have been committed, and the driver's text names the server address.
  if (/ECONNREFUSED|ECONNRESET|buffering timed out|Server selection timed out|connection .*(closed|interrupted)|pool .*(closed|cleared)/i.test(text)) {
    const lost = "The database connection was lost. Check whether your change was saved before trying again.";
    return { code: ErrorCode.exception, message: lost, detail: lost };
  }
  if (/Cast to ObjectId failed/i.test(text)) {
    const p = text.match(/at path "([^"]+)"/)?.[1];
    const label = p && p !== "_id" ? ` for ${humanizeField(p)}` : "";
    return { code: ErrorCode.not_exist, message: `Record not found: invalid id${label}.`, detail: "Invalid id." };
  }
  if (/E11000 duplicate key/i.test(text)) {
    const field = text.match(/index: \S*?_?(\w+)_1\s+dup key/)?.[1];
    return {
      code: ErrorCode.duplicate_entry,
      message: field ? `A record with this ${humanizeField(field).toLowerCase()} already exists. Please use a unique value.` : message.Messages.MSG_DUPLICATE_ENTRY,
      detail: field ? `Duplicate value for "${field}".` : "Duplicate value.",
    };
  }
  const enumField = text.match(/`([^`]*)` is not a valid enum value for path `([^`]+)`/);
  if (enumField) {
    return { code: ErrorCode.failed, message: describeValidation(text) || `Invalid value "${enumField[1]}" for ${humanizeField(enumField[2])}.`, detail: text };
  }
  const castField = text.match(/Cast to (\w+) failed for value .*? at path "([^"]+)"/);
  if (castField) {
    return { code: ErrorCode.failed, message: describeValidation(text) || `Invalid ${castField[1].toLowerCase()} for ${humanizeField(castField[2])}.`, detail: text };
  }
  if (/validation failed/i.test(text)) {
    return { code: ErrorCode.failed, message: describeValidation(text) || message.Messages.MSG_INVALID_DATA, detail: text };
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

// Required-field guard response that names what is missing. Each entry is
// [field key, isMissing] so every call keeps its original truthiness rule.
const missingError = (checks: Array<[string, unknown]>): ApiResponse => {
  const missing = [...new Set(checks.filter(([, isMissing]) => Boolean(isMissing)).map(([k]) => humanizeField(k)))];
  const msg = missing.length
    ? `Required field${missing.length > 1 ? "s" : ""} missing: ${missing.join(", ")}.`
    : message.Messages.MSG_INVALID_DATA;
  return error(msg, ErrorCode.failed);
};

export { success, pagination, successList, error, missingError, humanizeField };
