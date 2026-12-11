// Allow-list for update payloads. Services used to `$set` the raw request
// body, which let a client overwrite fields it must never control
// (adminId/merchantId — moving a record into another tenant — isDeleted,
// createdBy, a salary's employeeId/effective_to, a policy's endDate, ...).
// Every update path now passes the body through this first, so only the
// fields a form is actually meant to edit can reach the database.
// `undefined` values are dropped so a partial update never blanks a field
// the client simply didn't send.
export const pickAllowed = <T extends Record<string, any>, K extends keyof T>(
  data: T | null | undefined,
  keys: readonly K[]
): Partial<Pick<T, K>> => {
  const out: Partial<Pick<T, K>> = {};
  if (!data || typeof data !== "object") return out;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(data, key) && data[key] !== undefined) {
      out[key] = data[key];
    }
  }
  return out;
};

// Deny-list counterpart for update paths whose editable field set is broad
// and already validated piecemeal (Department, Designation, Job, Holiday):
// strips the fields no client may ever set, keeps everything else.
const PROTECTED_FIELDS = ["_id", "adminId", "merchantId", "isDeleted", "createdBy", "createdAt", "updatedAt", "__v"];

export const stripProtected = <T extends Record<string, any>>(data: T | null | undefined): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...(data || {}) };
  for (const key of PROTECTED_FIELDS) delete out[key];
  return out;
};
