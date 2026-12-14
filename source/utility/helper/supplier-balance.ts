/** Normalize money to 3 decimal places; negatives / NaN become 0. */
export const money = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 1000) / 1000;
};

export interface BalanceInvoice {
  _id?: unknown;
  total?: number | null;
  paymentHistory?: { amount?: number | null }[];
  refundHistory?: { amount?: number | null }[];
  // Only goods actually received are owed: a Draft/Ordered/Transit or
  // Cancelled invoice bills nothing (cash paid on it is an advance).
  stockApplied?: boolean | null;
}

export const sumOpeningPayments = (
  history: { amount?: number | null }[] | null | undefined
): number => (history || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

/** openingBalance − openingPayments + Σ(invoice.total) − Σ(payments) − Σ(debit notes) + Σ(refunds) */
export const computeSupplierBalance = (
  openingBalance: number,
  invoices: BalanceInvoice[],
  debitedByInvoice: Map<string, number>,
  openingPaymentsPaid = 0
): number => {
  return invoices.reduce((bal, inv) => {
    const paid = (inv.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
    const refunded = (inv.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
    const debited = inv._id ? debitedByInvoice.get(String(inv._id)) || 0 : 0;
    const billed = inv.stockApplied === false ? 0 : inv.total || 0;
    return bal + billed - paid - debited + refunded;
  }, openingBalance - openingPaymentsPaid);
};
