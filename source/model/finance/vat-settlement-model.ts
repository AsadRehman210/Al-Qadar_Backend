import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

// One VAT return settled with the tax authority: the period's output VAT
// (2050) is offset against its input VAT (1150) and the difference, when
// output is higher, is paid from a bank/cash account. Posted once, never
// edited; a mistake is reversed (with a reason) and posted again.
export interface IVatSettlementModel extends Document {
  periodFrom?: Date | null;
  periodTo?: Date | null;
  date?: Date | null;
  outputVat?: number | null;
  inputVat?: number | null;
  // Input VAT actually offset; any extra input VAT stays in 1150 as a
  // credit carried forward to the next return.
  inputOffset?: number | null;
  amountPaid?: number | null;
  carriedForward?: number | null;
  currency?: string | null;
  bankAccountId?: mongoose.Types.ObjectId | null;
  reference?: string | null;
  notes?: string | null;
  journalEntryId?: mongoose.Types.ObjectId | null;
  status?: "Posted" | "Reversed" | null;
  reversedAt?: Date | null;
  reversedBy?: mongoose.Types.ObjectId | null;
  reverseReason?: string | null;
  reverseJournalEntryId?: mongoose.Types.ObjectId | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const vatSettlementSchema: Schema<IVatSettlementModel> = new Schema(
  {
    periodFrom: { type: Date, default: null },
    periodTo: { type: Date, required: true },
    date: { type: Date, required: true },
    outputVat: { type: Number, default: 0 },
    inputVat: { type: Number, default: 0 },
    inputOffset: { type: Number, default: 0 },
    amountPaid: { type: Number, default: 0 },
    carriedForward: { type: Number, default: 0 },
    currency: { type: String, default: "SAR" },
    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", default: null },
    reference: { type: String, default: null },
    notes: { type: String, default: null },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
    status: { type: String, enum: ["Posted", "Reversed"], default: "Posted" },
    reversedAt: { type: Date, default: null },
    reversedBy: { type: Schema.Types.ObjectId, default: null },
    reverseReason: { type: String, default: null },
    reverseJournalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  { timestamps: true, collection: "vat_settlement" }
);

vatSettlementSchema.index({ adminId: 1, merchantId: 1, periodTo: -1 });

vatSettlementSchema.plugin(auditPlugin);

export const VatSettlementModel: Model<IVatSettlementModel> = model<IVatSettlementModel>(
  "VatSettlement",
  vatSettlementSchema
);
