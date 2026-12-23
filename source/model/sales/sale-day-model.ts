import mongoose, { Schema, model } from "mongoose";

// Daily sales figures per tenant (all, per customer, per product) so the
// Dashboard / Top Products never walk every invoice. Rows are absolute and
// rebuilt per affected day from the invoices themselves, which stay the source
// of truth. Kept by helper/sales-rollup.ts.
const base = {
  adminId: { type: Schema.Types.ObjectId, default: null },
  merchantId: { type: Schema.Types.ObjectId, default: null },
  day: { type: Date, required: true },
};
const dayS = new Schema({ ...base, count: { type: Number, default: 0 }, subtotal: { type: Number, default: 0 } }, { collection: "sale_day", versionKey: false });
dayS.index({ adminId: 1, merchantId: 1, day: 1 });

const custS = new Schema(
  { ...base, customerId: { type: Schema.Types.ObjectId, default: null }, count: { type: Number, default: 0 }, subtotal: { type: Number, default: 0 } },
  { collection: "sale_day_customer", versionKey: false }
);
custS.index({ adminId: 1, merchantId: 1, day: 1, customerId: 1, subtotal: 1, count: 1 });

const varS = new Schema(
  {
    ...base,
    variantId: { type: Schema.Types.ObjectId, default: null },
    productName: { type: String, default: null },
    qty: { type: Number, default: 0 },
    revenue: { type: Number, default: 0 },
    profit: { type: Number, default: 0 },
  },
  { collection: "sale_day_variant", versionKey: false }
);
varS.index({ adminId: 1, merchantId: 1, variantId: 1 });
varS.index({ adminId: 1, merchantId: 1, day: 1, variantId: 1, qty: 1, revenue: 1, profit: 1 });

// Same per-variant figures rolled up by calendar month, so wide / all-time
// ranges read a few thousand rows instead of one per day.
const monS = new Schema(
  { ...base, variantId: { type: Schema.Types.ObjectId, default: null }, productName: { type: String, default: null }, qty: { type: Number, default: 0 }, revenue: { type: Number, default: 0 }, profit: { type: Number, default: 0 } },
  { collection: "sale_month_variant", versionKey: false }
);
monS.index({ adminId: 1, merchantId: 1, day: 1, variantId: 1, qty: 1, revenue: 1, profit: 1 });

// All-time totals per variant, ordered by index so the best sellers are read
// off the top instead of summing every row.
const totS = new Schema(
  { ...base, variantId: { type: Schema.Types.ObjectId, default: null }, productName: { type: String, default: null }, qty: { type: Number, default: 0 }, revenue: { type: Number, default: 0 }, profit: { type: Number, default: 0 } },
  { collection: "sale_variant_total", versionKey: false }
);
totS.index({ adminId: 1, merchantId: 1, variantId: 1 });
totS.index({ adminId: 1, merchantId: 1, qty: -1, revenue: -1 });
totS.index({ adminId: 1, merchantId: 1, revenue: -1, qty: -1 });
totS.index({ adminId: 1, merchantId: 1, profit: -1, revenue: -1 });

// Which day each invoice was last counted on (so an edited date also fixes the old day).
const refS = new Schema(
  { adminId: { type: Schema.Types.ObjectId, default: null }, merchantId: { type: Schema.Types.ObjectId, default: null }, invoiceId: { type: Schema.Types.ObjectId, required: true }, day: { type: Date, required: true } },
  { collection: "sale_day_ref", versionKey: false }
);
refS.index({ adminId: 1, merchantId: 1, invoiceId: 1 }, { unique: true });

const metaS = new Schema(
  { adminId: { type: Schema.Types.ObjectId, default: null }, merchantId: { type: Schema.Types.ObjectId, default: null }, watermark: { type: Date, required: true } },
  { collection: "sale_day_meta", versionKey: false }
);
metaS.index({ adminId: 1, merchantId: 1 }, { unique: true });

const m = <T>(name: string, s: Schema) => (mongoose.models[name] as mongoose.Model<any>) || model(name, s);
export const SaleDayModel = m("SaleDay", dayS);
export const SaleDayCustomerModel = m("SaleDayCustomer", custS);
export const SaleDayVariantModel = m("SaleDayVariant", varS);
export const SaleDayRefModel = m("SaleDayRef", refS);
export const SaleDayMetaModel = m("SaleDayMeta", metaS);
export const SaleMonthVariantModel = m("SaleMonthVariant", monS);
export const SaleVariantTotalModel = m("SaleVariantTotal", totS);
