import mongoose, { Document, Schema, Model, model } from "mongoose";

// One interest credit per PF account per period, credited when a payroll run
// is paid (only for employees in that run). Period is "YYYY-MM" when
// the tenant credits monthly, "YYYY" when yearly (PF policy
// interestCreditFrequency). Kept apart from PF contributions, which are
// one-per-employee-per-month and would collide with payroll's row.
export interface IPFInterestCreditModel extends Document {
  employeeId?: mongoose.Types.ObjectId | null;
  pfAccountId?: mongoose.Types.ObjectId | null;
  period?: string | null;
  frequency?: "monthly" | "yearly" | null;
  rate?: number | null;
  openingBalance?: number | null;
  amount?: number | null;
  balanceAfter?: number | null;
  /** The payroll run whose payment credited it. */
  payrollRunId?: mongoose.Types.ObjectId | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const pfInterestCreditSchema: Schema<IPFInterestCreditModel> = new Schema(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    pfAccountId: { type: Schema.Types.ObjectId, ref: "PFAccount", required: true },
    period: { type: String, required: true },
    frequency: { type: String, enum: ["monthly", "yearly"], required: true },
    rate: { type: Number, default: 0 },
    openingBalance: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    balanceAfter: { type: Number, default: 0 },
    payrollRunId: { type: Schema.Types.ObjectId, ref: "PayrollRun", default: null, index: true },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  { timestamps: true, collection: "pf_interest_credit" }
);

pfInterestCreditSchema.index({ adminId: 1, merchantId: 1, pfAccountId: 1, period: 1 }, { unique: true });

export const PFInterestCreditModel: Model<IPFInterestCreditModel> = model<IPFInterestCreditModel>(
  "PFInterestCredit",
  pfInterestCreditSchema
);
