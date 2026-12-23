import mongoose, { Schema, model } from "mongoose";

// One row per invoice that still has a balance (or a refund) outstanding, so
// Receivables / Payables and their totals are an index read instead of a pass
// over every invoice. Rows hold absolute figures (never increments) and are
// rewritten from the invoice itself, so a refresh can safely overlap.
// Maintained by helper/open-balances.ts; the invoices stay the source of truth.
const schema = new Schema(
  {
    kind: { type: String, required: true }, // "sale" | "purchase"
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    invoiceId: { type: Schema.Types.ObjectId, required: true },
    d: { type: Date, default: null }, // the date the list is sorted by
    c: { type: Date, default: null }, // createdAt (tie-break)
    bal: { type: Number, default: 0 },
    ref: { type: Number, default: 0 },
  },
  { collection: "open_invoice", versionKey: false }
);
schema.index({ kind: 1, adminId: 1, merchantId: 1, invoiceId: 1 }, { unique: true });
schema.index({ kind: 1, adminId: 1, merchantId: 1, d: -1, c: -1, invoiceId: -1, bal: 1, ref: 1 });

const metaSchema = new Schema(
  {
    kind: { type: String, required: true },
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    watermark: { type: Date, required: true },
    // Running totals of the rows above (kept in step on every refresh and
    // re-checked from the rows by the periodic warm-up).
    n: { type: Number, default: 0 },
    bal: { type: Number, default: 0 },
    ref: { type: Number, default: 0 },
  },
  { collection: "open_invoice_meta", versionKey: false }
);
metaSchema.index({ kind: 1, adminId: 1, merchantId: 1 }, { unique: true });

export const OpenInvoiceModel = (mongoose.models.OpenInvoice as mongoose.Model<any>) || model("OpenInvoice", schema);
export const OpenInvoiceMetaModel = (mongoose.models.OpenInvoiceMeta as mongoose.Model<any>) || model("OpenInvoiceMeta", metaSchema);
