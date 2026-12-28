import { AssetPurchaseModel } from "../../model/asset/asset-purchase-model";

// A posted asset purchase is money owed to its supplier, like any purchase
// invoice. Kept apart from asset-purchase-service so Purchase code can read it
// without importing the whole asset module.

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface AssetPurchaseStatement {
  id: string;
  supplierId: string;
  label: string;
  date: Date | null;
  total: number;
  payments: { date: Date | null; amount: number; method: string | null; reference: string | null }[];
}

/** Posted (not voided) asset purchases of these suppliers, with their live payments. */
export const assetPurchaseHistory = async (supplierIds: string[]): Promise<AssetPurchaseStatement[]> => {
  if (!supplierIds.length) return [];
  const purchases = await AssetPurchaseModel.find({ supplierId: { $in: supplierIds }, posted: true, status: { $ne: "Voided" } } as any)
    .select("supplierId purchaseNumber date total paymentHistory")
    .lean();
  return purchases.map((p: any) => ({
    id: String(p._id),
    supplierId: String(p.supplierId),
    label: `Asset purchase ${p.purchaseNumber}`,
    date: p.date || null,
    total: round2(Number(p.total) || 0),
    payments: (p.paymentHistory || [])
      .filter((pay: any) => !pay.reversedAt)
      .map((pay: any) => ({
        date: pay.date || null,
        amount: Number(pay.amount) || 0,
        method: pay.method || null,
        reference: pay.reference || null,
      })),
  }));
};

export const assetPaidTotal = (history: AssetPurchaseStatement[]): number =>
  round2(history.reduce((sum, p) => sum + p.payments.reduce((s, pay) => s + pay.amount, 0), 0));

/** What is still owed to each supplier for assets. */
export const assetPurchaseOwedBySupplier = async (supplierIds: string[]): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  for (const p of await assetPurchaseHistory(supplierIds)) {
    map.set(p.supplierId, round2((map.get(p.supplierId) || 0) + p.total - assetPaidTotal([p])));
  }
  return map;
};
