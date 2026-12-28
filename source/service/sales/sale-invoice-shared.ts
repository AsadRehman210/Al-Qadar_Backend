import { SaleInvoiceModel } from "../../model/sales/sale-invoice-model";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { saleInvoiceDto } from "../../utility/dtos/sales/sale-invoice-dto";

export const POPULATE: [string, string][] = [
  ["customerId", "name"],
  ["warehouseId", "name"],
  ["products.variantId", "variantName sku"],
];

export const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

// Only an Applied credit note is a real, financially-recognized credit —
// Draft/Approved haven't posted their journal entry yet, and Voided never
// will. Bulk version powers getAll (one query for a whole page); the single-
// invoice callers below just read the one entry back out of the same map.
export const getCreditedAmounts = async (invoiceIds: string[], asOf: Date | null = null): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  if (!invoiceIds.length) return map;
  const notes = await CreditNoteModel.find({
    originalInvoiceId: { $in: invoiceIds },
    status: "Applied",
    ...(asOf ? { date: { $lte: asOf } } : {}),
  }).lean();
  for (const note of notes) {
    const key = String(note.originalInvoiceId);
    map.set(key, (map.get(key) || 0) + (note.total || 0));
  }
  return map;
};

// Attaches creditedAmount/refundDue/refundedAmount onto an already-mapped
// dto — paymentHistory only ever holds real cash now (see credit-note-
// service.ts's updateStatus), so paidAmount here is pure cash received.
// Floating-point subtraction across several payment/credit amounts can land
// a hair off zero (e.g. 0.049999999999998934) — rounded to cents so a fully
// settled invoice never shows a phantom balance/refund due to binary
// float imprecision.
export const round2 = (n: number): number => Math.round(n * 100) / 100;

// The list filters read the stored status, so it has to follow returns and refunds.
export const storeReturnStatus = async (invoiceId: string): Promise<void> => {
  const invoice = await SaleInvoiceModel.findById(invoiceId).lean();
  if (!invoice) return;
  const credited = (await getCreditedAmounts([invoiceId])).get(invoiceId) || 0;
  const { paymentStatus } = applyReturnFigures(
    { paymentHistory: invoice.paymentHistory, refundHistory: invoice.refundHistory, total: invoice.total, deliveryStatus: invoice.deliveryStatus } as any,
    credited
  );
  await SaleInvoiceModel.updateOne({ _id: invoiceId }, { $set: { paymentStatus } });
};

export const applyReturnFigures = (dto: saleInvoiceDto, creditedAmount: number): saleInvoiceDto => {
  const paidAmount = (dto.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const refundedAmount = (dto.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  // A cancelled invoice bills nothing: no balance is due, and whatever was paid is refundable.
  const netTotal = dto.deliveryStatus === "Cancelled" ? 0 : (dto.total || 0) - creditedAmount;
  dto.creditedAmount = round2(creditedAmount);
  dto.balanceDue = round2(Math.max(0, netTotal - paidAmount));
  dto.refundDue = round2(Math.max(0, paidAmount - netTotal - refundedAmount));
  dto.refundedAmount = round2(refundedAmount);
  dto.paidAmount = round2(paidAmount);
  // paymentStatus is recomputed here rather than trusted from the stored
  // field — the stored value only ever updates inside addPayment, so it goes
  // stale the moment a credit note changes what's actually owed. "Paid" is
  // reserved for genuinely settled (nothing owed either direction); an
  // invoice sitting on an unpaid refund is still "Partial", never "Paid" —
  // showing Paid there would read as "nothing left to resolve" when the
  // business still owes the customer money back.
  if (paidAmount === 0) dto.paymentStatus = "Pending";
  else if (dto.balanceDue > 0 || dto.refundDue > 0) dto.paymentStatus = "Partial";
  else dto.paymentStatus = "Paid";
  // Everything billed came back and no money is owed either way.
  if (creditedAmount > 0 && netTotal <= 0.005 && dto.balanceDue === 0 && dto.refundDue === 0) dto.paymentStatus = "Returned";
  return dto;
};

export interface StockShortage {
  variantId: string;
  variantName: string | null;
  sku: string | null;
  available: number;
  requested: number;
  // Present only for a batch-level shortage (a line's chosen batch doesn't
  // have enough remainingQty) — absent for the aggregate warehouse-level check.
  batchId?: string;
}

export interface SaleInvoiceResult {
  errorCode: "success" | "not_found" | "invalid_status" | "exceeds_balance" | "exceeds_refund" | "insufficient_stock";
  result: saleInvoiceDto | null;
  shortages?: StockShortage[];
}
