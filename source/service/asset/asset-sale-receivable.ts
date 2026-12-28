import { AssetModel } from "../../model/asset/asset-model";
import { CustomerModel } from "../../model/sales/customer-model";
import { toAggregateFilter } from "../../utility/helper/tenant-scope";
import { formatDateOnly } from "../../utility/helper/date-only";
import { upTo } from "../../utility/helper/as-of";

// An asset sold on credit leaves the customer owing its price (+ VAT) until
// they pay. Kept apart from asset-service so Sales code can read it without
// importing the whole asset module.

const round2 = (n: number) => Math.round(n * 100) / 100;

const owedOn = (disposal: any, cutoff: Date | null): number => {
  const receivable = Number(disposal?.receivable) || 0;
  if (receivable <= 0) return 0;
  if (cutoff && disposal.date && new Date(disposal.date).getTime() > cutoff.getTime()) return 0;
  const received = upTo(disposal.receipts || [], cutoff).reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0);
  return round2(receivable - received);
};

/** What each customer still owes for assets sold to them on credit. */
export const assetSaleOwedByCustomer = async (customerIds: string[]): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  if (!customerIds.length) return map;
  const assets = await AssetModel.find({ "disposal.customerId": { $in: customerIds }, status: "Disposed" })
    .select("disposal")
    .lean();
  for (const a of assets) {
    const owed = owedOn(a.disposal, null);
    if (owed <= 0) continue;
    const key = String((a.disposal as any).customerId);
    map.set(key, round2((map.get(key) || 0) + owed));
  }
  return map;
};

/** One customer's credit sales of assets and what was received for them, for their statement. */
export const assetSaleHistory = async (customerId: string) => {
  const assets = await AssetModel.find({ "disposal.customerId": customerId, status: "Disposed", "disposal.receivable": { $gt: 0 } })
    .select("assetTag disposal")
    .lean();
  return assets.map((a) => {
    const disposal = a.disposal as any;
    return {
      id: String(a._id),
      label: `Asset sale ${a.assetTag}`,
      date: (disposal.date || null) as Date | null,
      total: round2(Number(disposal.receivable) || 0),
      receipts: (disposal.receipts || []).map((r: any) => ({
        date: (r.date || null) as Date | null,
        amount: Number(r.amount) || 0,
        method: (r.method || null) as string | null,
        reference: (r.reference || null) as string | null,
      })),
    };
  });
};

/** Open asset-sale receivables as rows for the Receivables list / aging. */
export const listOpenAssetSaleReceivables = async (
  filter: Record<string, unknown>,
  options: { search?: string; customerId?: string } = {},
  cutoff: Date | null = null
) => {
  const query: Record<string, unknown> = {
    ...toAggregateFilter(filter),
    status: "Disposed",
    "disposal.receivable": { $gt: 0 },
    ...(options.customerId ? { "disposal.customerId": options.customerId } : {}),
  };
  const assets = await AssetModel.find(query).select("assetTag name disposal currency").lean();
  if (!assets.length) return [];
  const customers = await CustomerModel.find({ _id: { $in: assets.map((a) => (a.disposal as any).customerId).filter(Boolean) } })
    .select("name")
    .lean();
  const nameById = new Map(customers.map((c) => [String(c._id), c.name || null]));
  const needle = (options.search || "").trim().toLowerCase();
  const rows = [];
  for (const a of assets) {
    const balance = owedOn(a.disposal, cutoff);
    if (balance <= 0) continue;
    const customerId = (a.disposal as any).customerId ? String((a.disposal as any).customerId) : null;
    const customerName = customerId ? nameById.get(customerId) || null : null;
    const label = `Asset sale ${a.assetTag}`;
    if (needle && !`${label} ${a.name} ${customerName || ""}`.toLowerCase().includes(needle)) continue;
    rows.push({
      id: String(a._id),
      invoiceNumber: label,
      customerId,
      customerName,
      date: formatDateOnly((a.disposal as any).date),
      balanceDue: balance,
      refundDue: 0,
      currency: (a).currency || "SAR",
      source: "asset_sale" as const,
      total: round2(Number((a.disposal as any).receivable) || 0),
      paymentStatus: "Pending",
    });
  }
  return rows;
};
