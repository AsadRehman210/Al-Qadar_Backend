import { AssetModel } from "../../model/asset/asset-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import { assetDto } from "../../utility/dtos/asset/asset-dto";
import { mapDbToDto,mapDbListToDtoList } from "../../utility/mapper/asset/asset-mapper";
import { buildSearchCondition,buildExactFilters } from "../../utility/helper/list-query";
import { AssetListOptions,AssetSummary,POPULATE,round2 } from "./asset-shared";

export const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: AssetListOptions = {}
): Promise<{ totalCount: number; result: assetDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["name", "assetTag", "serialNumber"]),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      categoryId: "categoryId",
      assignedToId: "assignedToId",
      location: "location",
    }),
    ...(options.historyEmployeeId ? { "assignmentHistory.employeeId": options.historyEmployeeId } : {}),
    ...(options.unassignedOnly ? { assignedToId: null, status: { $nin: ["Disposed", "Voided"] } } : {}),
  };
  // Voided (recorded-by-mistake) assets only show when asked for.
  if (!options.status && !options.unassignedOnly) (query as any).status = { $ne: "Voided" };

  let cursor = AssetModel.find(query as any).skip(startIndex).limit(limit).sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
  const data = await cursor.lean();
  const count = await AssetModel.countDocuments(query as any);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

export const get = async (id: string, filter: Record<string, unknown>): Promise<assetDto | null> => {
  let cursor = AssetModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
  const data = await cursor.lean();
  return data ? mapDbToDto(data) : null;
};

// Stat cards above the (now server-paginated) list — reflects the tenant's
// whole asset register regardless of the list's own search/status/category
// filters, same convention Stock's summary cards already follow.
export const getSummary = async (filter: Record<string, unknown>): Promise<AssetSummary> => {
  // Grouped in the database — the register is never loaded into memory.
  const groups = await AssetModel.aggregate([
    { $match: { ...toAggregateFilter(filter), status: { $ne: "Voided" } } },
    {
      $group: {
        _id: { $ifNull: ["$status", "In storage"] },
        count: { $sum: 1 },
        cost: {
          $sum: {
            $cond: [{ $gt: [{ $ifNull: ["$purchaseCost", 0] }, 0] }, "$purchaseCost", { $ifNull: ["$currentValue", 0] }],
          },
        },
        book: { $sum: { $ifNull: ["$currentValue", 0] } },
      },
    },
  ]);

  const byStatus: Record<string, number> = {};
  let total = 0;
  let totalPurchaseCost = 0;
  let totalBookValue = 0;
  for (const g of groups) {
    byStatus[String(g._id)] = g.count;
    total += g.count;
    totalPurchaseCost += g.cost || 0;
    totalBookValue += g.book || 0;
  }

  return {
    total,
    totalPurchaseCost: round2(totalPurchaseCost),
    totalBookValue: round2(totalBookValue),
    byStatus,
  };
};

// Distinct, non-empty location strings this tenant's assets actually use —
// backs the location filter dropdown now that the main list is
// server-paginated (the frontend no longer has "every asset" in memory to
// derive this from client-side).
export const getDistinctLocations = async (filter: Record<string, unknown>): Promise<string[]> => {
  const locations = await AssetModel.distinct("location", { ...filter, location: { $ne: null } });
  return (locations as string[]).filter(Boolean).sort();
};

// Paginated + searchable variant for the location filter dropdown: one page
// of distinct locations (alphabetical), plus how many distinct ones exist.
export const getDistinctLocationsPaged = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  search?: string
): Promise<{ totalCount: number; result: string[] }> => {
  const match: Record<string, unknown> = {
    ...toAggregateFilter(filter),
    location: { $nin: [null, ""] },
    ...buildSearchCondition(search, ["location"]),
  };
  const [out] = await AssetModel.aggregate([
    { $match: match },
    { $group: { _id: "$location" } },
    { $sort: { _id: 1 } },
    { $facet: { rows: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: "n" }] } },
  ]);
  return {
    totalCount: out?.total?.[0]?.n || 0,
    result: (out?.rows || []).map((r: { _id: string }) => r._id),
  };
};
