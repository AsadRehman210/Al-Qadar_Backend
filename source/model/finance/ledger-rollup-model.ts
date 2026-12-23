import mongoose, { Schema, model } from "mongoose";

// Daily totals per tenant x account (x closing flag) — a summary of ledger_line
// so balance reports read a few thousand rows instead of millions of lines.
// ledger_line stays the source of truth; this is rebuilt/extended from it by
// helper/ledger-rollup.ts (see there for the watermark scheme).
const rollupSchema = new Schema(
  {
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    accountId: { type: Schema.Types.ObjectId, required: true },
    date: { type: Date, required: true }, // calendar day (UTC midnight)
    isClosing: { type: Boolean, default: false },
    debit: { type: Number, default: 0 },
    credit: { type: Number, default: 0 },
    lines: { type: Number, default: 0 },
  },
  { collection: "ledger_rollup", versionKey: false }
);
rollupSchema.index({ adminId: 1, merchantId: 1, accountId: 1, date: 1, isClosing: 1 }, { unique: true });
rollupSchema.index({ adminId: 1, merchantId: 1, date: 1 });

// One per tenant: every ledger line with _id <= watermark is already folded in.
const metaSchema = new Schema(
  {
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    watermark: { type: Schema.Types.ObjectId, required: true },
    refreshedAt: { type: Date, default: Date.now },
  },
  { collection: "ledger_rollup_meta", versionKey: false }
);
metaSchema.index({ adminId: 1, merchantId: 1 }, { unique: true });

export const LedgerRollupModel = (mongoose.models.LedgerRollup as mongoose.Model<any>) || model("LedgerRollup", rollupSchema);
export const LedgerRollupMetaModel = (mongoose.models.LedgerRollupMeta as mongoose.Model<any>) || model("LedgerRollupMeta", metaSchema);
