import mongoose, { Schema, model } from "mongoose";

// One row per variant (warehouseId null = all warehouses together) and one per
// variant x warehouse that holds stock — the figures the Stock list and the
// Inventory overview page through, so they never walk every variant, level and
// batch. Rows are absolute and rewritten from the real data
// (service/warehouse/stock-level-service.ts), which stays the source of truth.
const schema = new Schema(
  {
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    variantId: { type: Schema.Types.ObjectId, required: true },
    warehouseId: { type: Schema.Types.ObjectId, default: null },
    productId: { type: Schema.Types.ObjectId, default: null },
    sku: { type: String, default: null },
    variantName: { type: String, default: null },
    unit: { type: String, default: null },
    costPrice: { type: Number, default: 0 },
    created: { type: Date, default: null }, // the variant's createdAt (list order)
    qty: { type: Number, default: 0 },
    minQty: { type: Number, default: 0 },
    status: { type: String, default: "out_of_stock" },
    value: { type: Number, default: 0 },
    inactive: { type: Boolean, default: false },
  },
  { collection: "stock_summary", versionKey: false }
);
schema.index({ adminId: 1, merchantId: 1, warehouseId: 1, variantId: 1 }, { unique: true });
schema.index({ adminId: 1, merchantId: 1, warehouseId: 1, created: -1, variantId: -1 });
schema.index({ adminId: 1, merchantId: 1, warehouseId: 1, status: 1, unit: 1, qty: 1, value: 1 });

const metaSchema = new Schema(
  {
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    watermark: { type: Date, required: true },
  },
  { collection: "stock_summary_meta", versionKey: false }
);
metaSchema.index({ adminId: 1, merchantId: 1 }, { unique: true });

export const StockSummaryModel = (mongoose.models.StockSummary as mongoose.Model<any>) || model("StockSummary", schema);
export const StockSummaryMetaModel = (mongoose.models.StockSummaryMeta as mongoose.Model<any>) || model("StockSummaryMeta", metaSchema);
