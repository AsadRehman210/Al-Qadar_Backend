import mongoose, { Schema, model } from "mongoose";

// Daily cash-flow groups per tenant: the Cash Flow report's (bucket, counterpart)
// totals, summed per day, so the report reads a few thousand rows instead of
// every journal. journal_entry stays the source of truth (see
// helper/cashflow-rollup.ts for how it is kept current).
const schema = new Schema(
  {
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    date: { type: Date, required: true },
    bucket: { type: String, required: true },
    counterpart: { type: Schema.Types.ObjectId, default: null },
    inn: { type: Number, default: 0 },
    out: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
  },
  { collection: "cashflow_rollup", versionKey: false }
);
schema.index({ adminId: 1, merchantId: 1, date: 1, bucket: 1, counterpart: 1 });

const meta = new Schema(
  {
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    watermark: { type: Schema.Types.ObjectId, required: true },
    cashSig: { type: String, required: true }, // which accounts counted as cash when it was built
  },
  { collection: "cashflow_rollup_meta", versionKey: false }
);
meta.index({ adminId: 1, merchantId: 1 }, { unique: true });

export const CashflowRollupModel = (mongoose.models.CashflowRollup as mongoose.Model<any>) || model("CashflowRollup", schema);
export const CashflowRollupMetaModel = (mongoose.models.CashflowRollupMeta as mongoose.Model<any>) || model("CashflowRollupMeta", meta);
