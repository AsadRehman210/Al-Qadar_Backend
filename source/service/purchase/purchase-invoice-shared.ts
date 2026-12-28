import { PurchaseInvoiceModel } from "../../model/purchase/purchase-invoice-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { purchaseInvoiceDto } from "../../utility/dtos/purchase/purchase-invoice-dto";

export const POPULATE: [string, string][] = [
  ["supplierId", "name"],
  ["warehouseId", "name"],
  ["products.variantId", "variantName sku"],
];

export const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

// Only an Applied debit note is a real, financially-recognized debit —
// Draft/Approved haven't posted their journal entry yet, and Voided never
// will. Bulk version powers getAll (one query for a whole page).
export const getDebitedAmounts = async (invoiceIds: string[], asOf: Date | null = null): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  if (!invoiceIds.length) return map;
  const notes = await DebitNoteModel.find({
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

// Attaches debitedAmount/refundDue/refundedAmount onto an already-mapped
// dto — paymentHistory only ever holds real cash paid to the supplier (see
// debit-note-service.ts's updateStatus), so paidAmount here is pure cash.
// Floating-point subtraction across several payment/debit amounts can land
// a hair off zero — rounded to cents so a fully settled invoice never shows
// a phantom balance/refund due to binary float imprecision.
export const round2 = (n: number): number => Math.round(n * 100) / 100;

// The list filters read the stored status, so it has to follow returns and refunds.
export const storeReturnStatus = async (invoiceId: string): Promise<void> => {
  const invoice = await PurchaseInvoiceModel.findById(invoiceId).lean();
  if (!invoice) return;
  const credited = (await getDebitedAmounts([invoiceId])).get(invoiceId) || 0;
  const { paymentStatus } = applyReturnFigures(
    { paymentHistory: invoice.paymentHistory, refundHistory: invoice.refundHistory, total: invoice.total, status: invoice.status } as any,
    credited
  );
  await PurchaseInvoiceModel.updateOne({ _id: invoiceId }, { $set: { paymentStatus } });
};

export const applyReturnFigures = (dto: purchaseInvoiceDto, debitedAmount: number): purchaseInvoiceDto => {
  const paidAmount = (dto.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const refundedAmount = (dto.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  // A cancelled order bills nothing, so anything paid on it is refundable.
  const netTotal = dto.status === "Cancelled" ? 0 : (dto.total || 0) - debitedAmount;
  dto.debitedAmount = round2(debitedAmount);
  dto.balanceDue = round2(Math.max(0, netTotal - paidAmount));
  dto.refundDue = round2(Math.max(0, paidAmount - netTotal - refundedAmount));
  dto.refundedAmount = round2(refundedAmount);
  dto.paidAmount = round2(paidAmount);
  // paymentStatus recomputed here rather than trusted from the stored field
  // — see Sale Invoice's identical fix for the full reasoning. "Cleared" is
  // reserved for genuinely settled; a pending refund from the supplier keeps
  // it "Partial".
  if (paidAmount === 0) dto.paymentStatus = "Pending";
  else if (dto.balanceDue > 0 || dto.refundDue > 0) dto.paymentStatus = "Partial";
  else dto.paymentStatus = "Cleared";
  // Everything billed came back and no money is owed either way.
  if (debitedAmount > 0 && netTotal <= 0.005 && dto.balanceDue === 0 && dto.refundDue === 0) dto.paymentStatus = "Returned";
  return dto;
};

export interface PurchaseInvoiceResult {
  errorCode: "success" | "not_found" | "invalid_status" | "exceeds_balance" | "exceeds_refund" | "missing_coa";
  result: purchaseInvoiceDto | null;
}
