import mongoose, { Schema, model } from "mongoose";

// Daily purchase figures per tenant (see helper/purchase-rollup.ts).
const scope = { adminId: { type: Schema.Types.ObjectId, default: null }, merchantId: { type: Schema.Types.ObjectId, default: null } };
const dayS = new Schema({ ...scope, day: { type: Date, required: true }, count: { type: Number, default: 0 }, subtotal: { type: Number, default: 0 } }, { collection: "purchase_day", versionKey: false });
dayS.index({ adminId: 1, merchantId: 1, day: 1 });
const supS = new Schema({ ...scope, day: { type: Date, required: true }, supplierId: { type: Schema.Types.ObjectId, default: null }, count: { type: Number, default: 0 }, subtotal: { type: Number, default: 0 } }, { collection: "purchase_day_supplier", versionKey: false });
supS.index({ adminId: 1, merchantId: 1, day: 1, supplierId: 1, subtotal: 1, count: 1 });
const varS = new Schema({ ...scope, day: { type: Date, required: true }, variantId: { type: Schema.Types.ObjectId, default: null }, productName: { type: String, default: null }, qty: { type: Number, default: 0 }, amount: { type: Number, default: 0 } }, { collection: "purchase_day_variant", versionKey: false });
varS.index({ adminId: 1, merchantId: 1, day: 1, variantId: 1, qty: 1, amount: 1 });
const refS = new Schema({ ...scope, invoiceId: { type: Schema.Types.ObjectId, required: true }, day: { type: Date, default: null } }, { collection: "purchase_day_ref", versionKey: false });
refS.index({ adminId: 1, merchantId: 1, invoiceId: 1 }, { unique: true });
const metaS = new Schema({ ...scope, watermark: { type: Date, required: true } }, { collection: "purchase_day_meta", versionKey: false });
metaS.index({ adminId: 1, merchantId: 1 }, { unique: true });
const m = (name: string, s: Schema) => (mongoose.models[name] as mongoose.Model<any>) || model(name, s);
export const PurchaseDayModel = m("PurchaseDay", dayS);
export const PurchaseDayRefModel = m("PurchaseDayRef", refS);
export const PurchaseDayMetaModel = m("PurchaseDayMeta", metaS);
export const PurchaseDaySupplierModel = m("PurchaseDaySupplier", supS);
export const PurchaseDayVariantModel = m("PurchaseDayVariant", varS);
