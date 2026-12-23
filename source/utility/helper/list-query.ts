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
  refs: { model: string; path: string; fields: string[]; on: string[]; kind?: "customer" | "supplier" }[],
  ownKind?: "sale_invoice" | "purchase_invoice"
): Promise<Record<string, unknown>> => {
  if (!search || !search.trim()) return {};
  const mongoose = require("mongoose");
  const { candidateIds } = require("./search-gram");
  const regex = new RegExp(escapeRegex(search.trim()), "i");
  const tenant: Record<string, unknown> = {};
  if (tenantFilter.adminId !== undefined) tenant.adminId = tenantFilter.adminId;
  if (tenantFilter.merchantId !== undefined) tenant.merchantId = tenantFilter.merchantId;
  const ownIds = ownKind ? await candidateIds(ownKind, tenantFilter, search) : null;
  const ownOr = ownFields.map((f) => ({ [f]: regex }));
  const or: Record<string, unknown>[] = ownIds ? [{ _id: { $in: ownIds }, $or: ownOr }] : ownOr;
  for (const ref of refs) {
    const mod = require(ref.path)[ref.model];
    const refIds = ref.kind ? await candidateIds(ref.kind, tenantFilter, search) : null;
    const ids = await mod
      .find({ ...tenant, ...(refIds ? { _id: { $in: refIds } } : {}), $or: ref.fields.map((f) => ({ [f]: regex })) })
      .select("_id")
      .limit(500)
      .lean();
    if (ids.length) for (const field of ref.on) or.push({ [field]: { $in: ids.map((d: { _id: unknown }) => d._id) } });
  }
  void mongoose;
  return { $or: or };
};

const hasRegex = (o: unknown): boolean => {
  if (o instanceof RegExp) return true;
  if (Array.isArray(o)) return o.some(hasRegex);
  if (o && typeof o === "object") return Object.values(o as Record<string, unknown>).some(hasRegex);
  return false;
};

const SEARCH_ID_CAP = 5000;

/**
 * One page of a list plus its total. A text search (regex) used to run twice —
 * once for the page, once for the count — and each run walks every candidate
 * key. Here the matching ids are found once (newest first); the count is their
 * number and the page is loaded by id. Searches matching more than
 * SEARCH_ID_CAP rows, and plain (non-search) lists, take the normal route with
 * the find and the count running side by side.
 */
export const pageWithCount = async (
  model: any,
  query: Record<string, unknown>,
  sort: Record<string, 1 | -1>,
  startIndex: number,
  limit: number,
  decorate: (cursor: any) => any = (c) => c
): Promise<{ data: any[]; count: number }> => {
  if (hasRegex(query)) {
    // No DB-side sort here: with one, the planner walks the sort index and
    // fetches every document to test the regex. Without it the regex runs on
    // the indexed keys and only matches are read; the (few) matches are
    // ordered here.
    const sortKeys = Object.keys(sort);
    const found: Record<string, any>[] = await model.find(query).select(["_id", ...sortKeys].join(" ")).limit(SEARCH_ID_CAP + 1).lean();
    const ids = found.sort((a, b) => {
      for (const k of sortKeys) {
        const av = a[k] instanceof Date ? a[k].getTime() : a[k];
        const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
        if (av !== bv) return (av > bv ? 1 : -1) * sort[k];
      }
      return String(b._id).localeCompare(String(a._id));
    });
    if (ids.length <= SEARCH_ID_CAP) {
      const pageIds = ids.slice(startIndex, startIndex + limit).map((d) => d._id);
      const rows: any[] = pageIds.length ? await decorate(model.find({ _id: { $in: pageIds } })).lean() : [];
      const byId = new Map(rows.map((r) => [String(r._id), r]));
      return { data: pageIds.map((id) => byId.get(String(id))).filter(Boolean), count: ids.length };
    }
  }
  const [data, count] = await Promise.all([
    decorate(model.find(query).skip(startIndex).limit(limit).sort(sort)).lean(),
    model.countDocuments(query),
  ]);
  return { data, count };
};

/**
 * Search condition for a list, narrowed through the trigram index when it can
 * be: `_id` must be one of the candidate ids AND the usual regex still matches
 * (so results equal a plain regex search). Falls back to the plain condition.
 */
export const buildSearchConditionFast = async (
  search: string | undefined | null,
  fields: string[],
  tenantFilter: Record<string, unknown>,
  kind: "customer" | "supplier" | "sale_invoice" | "purchase_invoice"
): Promise<Record<string, unknown>> => {
  const plain = buildSearchCondition(search, fields);
  if (!Object.keys(plain).length) return plain;
  const { candidateIds } = require("./search-gram");
  const ids = await candidateIds(kind, tenantFilter, search);
  return ids ? { ...plain, _id: { $in: ids } } : plain;
};
