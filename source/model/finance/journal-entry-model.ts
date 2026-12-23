import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export interface IJournalLine {
  accountId: mongoose.Types.ObjectId;
  debit: number;
  credit: number;
}

export interface IJournalEntryModel extends Document {
  journalNo?: string | null;
  date?: Date | null;
  memo?: string | null;
  status?: "Draft" | "Posted" | null;
  lines?: IJournalLine[];
  // Entered by hand on the Journal Entries screen. Manual entry is closed
  // now (every journal comes from a finance document); older manual entries
  // keep this flag and can still be reversed there, with a reason.
  isManual?: boolean | null;
  isClosing?: boolean | null;
  reversalOfId?: mongoose.Types.ObjectId | null;
  reversedById?: mongoose.Types.ObjectId | null;
  // Why the entry was reversed / voided / cancelled — on the reversal entry
  // and on the entry it reverses.
  reversalReason?: string | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

// Lines are embedded — a journal entry is always read/written as a whole
// with its lines, never queried independently of its header.
const journalLineSchema = new Schema<IJournalLine>(
  {
    accountId: { type: Schema.Types.ObjectId, ref: "ChartOfAccount", required: true },
    debit: { type: Number, default: 0 },
    credit: { type: Number, default: 0 },
  },
  { _id: false }
);

const journalEntrySchema: Schema<IJournalEntryModel> = new Schema(
  {
    journalNo: { type: String, required: true },
    date: { type: Date, required: true },
    memo: { type: String, required: false },
    status: { type: String, enum: ["Draft", "Posted"], default: "Draft" },
    lines: { type: [journalLineSchema], default: [] },
    isManual: { type: Boolean, default: false },
    isClosing: { type: Boolean, default: false },
    reversalOfId: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
    reversedById: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
    reversalReason: { type: String, default: null },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  {
    timestamps: true,
    collection: "journal_entry",
  }
);

// Serves journal-service.ts's getAll list (tenant-scoped, sorted _id:-1).
journalEntrySchema.index({ adminId: 1, merchantId: 1, _id: -1 });
journalEntrySchema.index({ adminId: 1, merchantId: 1, date: -1 }); // date-range reports (cash flow, journal list)
journalEntrySchema.index({ adminId: 1, merchantId: 1, journalNo: 1 }); // search
journalEntrySchema.index({ adminId: 1, merchantId: 1, memo: 1 }); // search

journalEntrySchema.plugin(auditPlugin);

export const JournalEntryModel: Model<IJournalEntryModel> = model<IJournalEntryModel>(
  "JournalEntry",
  journalEntrySchema
);
