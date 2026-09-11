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
}

export const sumOpeningPayments = (
  history: { amount?: number | null }[] | null | undefined
): number => (history || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

/** openingBalance − openingPayments + Σ(invoice.total) − Σ(payments) − Σ(credit notes) + Σ(refunds) */
export const computeCustomerBalance = (
  openingBalance: number,
  invoices: BalanceInvoice[],
  creditedByInvoice: Map<string, number>,
  openingPaymentsPaid = 0
): number => {
  return invoices.reduce((bal, inv) => {
    const paid = (inv.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
    const refunded = (inv.refundHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
    const credited = inv._id ? creditedByInvoice.get(String(inv._id)) || 0 : 0;
    return bal + (inv.total || 0) - paid - credited + refunded;
  }, openingBalance - openingPaymentsPaid);
};
