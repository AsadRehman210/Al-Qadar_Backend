/**
 * Shared helpers for building server-side search + filter conditions on
 * list (`getAll`) endpoints, so search/filtering never has to happen
 * client-side.
 */

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Builds a case-insensitive `$or` regex condition across the given fields.
 * Returns `{}` (no-op) when `search` is empty, so it can always be spread
 * into a query object safely.
 */
export const buildSearchCondition = (
  search: string | undefined | null,
  fields: string[]
): Record<string, unknown> => {
  if (!search || !search.trim()) return {};
  const regex = new RegExp(escapeRegex(search.trim()), "i");
  return { $or: fields.map((field) => ({ [field]: regex })) };
};

/**
 * Like buildSearchCondition, plus a match on "<firstField> <lastField>" so a
 * full-name search ("Ali Khan") finds the person — each field alone never
 * contains the space-joined text.
 */
export const buildPersonSearchCondition = (
  search: string | undefined | null,
  fields: string[],
  firstField = "first_name",
  lastField = "last_name"
): Record<string, unknown> => {
  if (!search || !search.trim()) return {};
  const pattern = escapeRegex(search.trim());
  const regex = new RegExp(pattern, "i");
  return {
    $or: [
      ...fields.map((field) => ({ [field]: regex })),
      {
        $expr: {
          $regexMatch: {
            input: { $concat: [{ $ifNull: [`$${firstField}`, ""] }, " ", { $ifNull: [`$${lastField}`, ""] }] },
            regex: pattern,
            options: "i",
          },
        },
      },
    ],
  };
};

/**
 * Builds an exact-match condition for a set of `{queryField: dbField}`
 * pairs, skipping any that are absent/empty on the incoming query object.
 * Keeps controller/service getAll functions from repeating the same
 * `if (query.x) filter.x = query.x` boilerplate per field.
 */
/**
 * Extracts display fields from a `.populate("employeeId", "first_name last_name employeeCode")`
 * result. Works transparently against the unpopulated (plain ObjectId) case
 * too, returning nulls — so mappers can call this unconditionally.
 */
export const populatedEmployeeFields = (
  value: unknown
): { id: string | null; name: string | null; code: string | null } => {
  const doc = value as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return { id: value ? String(value) : null, name: null, code: null };
  if (!("first_name" in doc)) return { id: String(value), name: null, code: null };
  const name = `${doc.first_name || ""} ${doc.last_name || ""}`.toString().trim();
  return { id: doc._id ? String(doc._id) : null, name: name || null, code: (doc.employeeCode as string) || null };
};

export const buildExactFilters = (
  query: Record<string, unknown>,
  fieldMap: Record<string, string>
): Record<string, unknown> => {
  const conditions: Record<string, unknown> = {};
  Object.entries(fieldMap).forEach(([queryField, dbField]) => {
    const value = query[queryField];
    if (value !== undefined && value !== null && value !== "") {
      conditions[dbField] = value;
    }
  });
  return conditions;
};

/**
 * Search for records that belong to an employee (loans, expenses, requests…):
 * matches the record's own reference fields OR the owning employee's name /
 * code, so typing an employee's name in the list's search box finds their rows.
 * `tenantFilter` keeps the employee lookup inside the caller's tenant.
 */
export const buildEmployeeOwnedSearch = async (
  search: string | undefined | null,
  ownFields: string[],
  tenantFilter: Record<string, unknown>,
  employeeField = "employeeId"
): Promise<Record<string, unknown>> => {
  if (!search || !search.trim()) return {};
  // Lazy require: list-query is imported by models' services; avoid a cycle.
  const { EmployeeModel } = require("../../model/employee/employee-model");
  const tenant: Record<string, unknown> = {};
  if (tenantFilter.adminId !== undefined) tenant.adminId = tenantFilter.adminId;
  if (tenantFilter.merchantId !== undefined) tenant.merchantId = tenantFilter.merchantId;
  const employees = await EmployeeModel.find({
    ...tenant,
    ...buildPersonSearchCondition(search, ["first_name", "last_name", "employeeCode"]),
  })
    .select("_id")
    .limit(500)
    .lean();
  const regex = new RegExp(escapeRegex(search.trim()), "i");
  return {
    $or: [
      ...ownFields.map((field) => ({ [field]: regex })),
      ...(employees.length ? [{ [employeeField]: { $in: employees.map((e: { _id: unknown }) => e._id) } }] : []),
    ],
  };
};

/**
 * Attaches `employeeCount` (current staff: active + probation) to each row of a
 * department / designation list, counted in ONE aggregate for the page.
 */
export const withEmployeeCounts = async <T extends { id?: string | null }>(
  rows: T[],
  field: "departmentId" | "designationId"
): Promise<(T & { employeeCount: number })[]> => {
  if (!rows.length) return [];
  const mongoose = require("mongoose");
  const { EmployeeModel } = require("../../model/employee/employee-model");
  const ids = rows.map((r) => r.id).filter(Boolean).map((id) => new mongoose.Types.ObjectId(String(id)));
  const counts: { _id: unknown; n: number }[] = await EmployeeModel.aggregate([
    { $match: { [field]: { $in: ids }, isDeleted: { $ne: true }, status: { $in: ["active", "probation"] } } },
    { $group: { _id: "$" + field, n: { $sum: 1 } } },
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c.n]));
  return rows.map((r) => ({ ...r, employeeCount: byId.get(String(r.id)) || 0 }));
};

/**
 * Search a document by its own fields OR by the name of records it references
 * (sale invoice → customer name, purchase → supplier name, production →
 * product/variant name, transfer → warehouse name …). Each `refs` entry finds
 * matching ids in another collection (inside the same tenant) and matches the
 * given field(s) of this document against them.
 */
export const buildRefSearch = async (
  search: string | undefined | null,
  ownFields: string[],
  tenantFilter: Record<string, unknown>,
  refs: { model: string; path: string; fields: string[]; on: string[] }[]
): Promise<Record<string, unknown>> => {
  if (!search || !search.trim()) return {};
  const mongoose = require("mongoose");
  const regex = new RegExp(escapeRegex(search.trim()), "i");
  const tenant: Record<string, unknown> = {};
  if (tenantFilter.adminId !== undefined) tenant.adminId = tenantFilter.adminId;
  if (tenantFilter.merchantId !== undefined) tenant.merchantId = tenantFilter.merchantId;
  const or: Record<string, unknown>[] = ownFields.map((f) => ({ [f]: regex }));
  for (const ref of refs) {
    const mod = require(ref.path)[ref.model];
    const ids = await mod
      .find({ ...tenant, $or: ref.fields.map((f) => ({ [f]: regex })) })
      .select("_id")
      .limit(500)
      .lean();
    if (ids.length) for (const field of ref.on) or.push({ [field]: { $in: ids.map((d: { _id: unknown }) => d._id) } });
  }
  void mongoose;
  return { $or: or };
};
