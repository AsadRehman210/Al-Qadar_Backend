import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { StockLevelModel } from "../../model/warehouse/stock-level-model";
import { QuarantineLotModel } from "../../model/inventory/quarantine-lot-model";

/**
 * True if any of the variants ever received stock (batch / level / quarantine),
 * even when current remaining qty is 0.
 */
const variantsHaveStockHistory = async (
  variantIds: string[],
  filter: Record<string, unknown> = {}
): Promise<boolean> => {
  const withHistory = await variantIdsWithStockHistory(variantIds, filter);
  return withHistory.size > 0;
};

/** Set of variant ids (from the input list) that have any stock history. */
const variantIdsWithStockHistory = async (
  variantIds: string[],
  filter: Record<string, unknown> = {}
): Promise<Set<string>> => {
  const ids = (variantIds || []).map(String).filter(Boolean);
  const found = new Set<string>();
  if (!ids.length) return found;

  const stockFilter = { variantId: { $in: ids }, ...filter };
  // Sequential: may run inside a transaction, which cannot run parallel operations.
  const batches = await StockBatchModel.find(stockFilter).select("variantId").lean();
  const levels = await StockLevelModel.find(stockFilter).select("variantId").lean();
  const lots = await QuarantineLotModel.find(stockFilter).select("variantId").lean();
  for (const row of [...batches, ...levels, ...lots]) {
    if (row.variantId) found.add(String(row.variantId));
  }
  return found;
};

export { variantsHaveStockHistory, variantIdsWithStockHistory };
