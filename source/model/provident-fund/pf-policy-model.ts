import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

// One per tenant — enforced via upsert in pf-policy-service.ts rather than a
// pre-save guard, since "create-or-update the tenant's single policy" is
// exactly what findOneAndUpdate(..., {upsert:true}) already gives us atomically.
export interface IPFPolicySnapshot {
  employeeRate?: number | null;
  employerRate?: number | null;
  employerContributionMultiplier?: number | null;
  minServiceMonths?: number | null;
  vestingYears?: number | null;
  interestRate?: number | null;
  /** How often interestRate (annual %) is credited — company policy. */
  interestCreditFrequency?: "monthly" | "yearly" | null;
  /** Yearly crediting only: on exit before the yearly credit, pay the months of this year pro-rata ("prorata") or nothing ("none"). */
  exitInterest?: "none" | "prorata" | null;
}

// A past policy and the date it stopped being current — appended to
// whenever the policy is actually changed, so the settings page can show
// "current" alongside the one right before it (and payroll runs already
// computed under the old values are never touched by a later change).
export interface IPFPolicyHistoryEntry extends IPFPolicySnapshot {
  effectiveFrom: Date;
}

export interface IPFPolicyModel extends Document, IPFPolicySnapshot {
  policyHistory?: IPFPolicyHistoryEntry[];
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const pfPolicyHistorySchema = new Schema<IPFPolicyHistoryEntry>(
  {
    employeeRate: { type: Number },
    employerRate: { type: Number },
    employerContributionMultiplier: { type: Number },
    minServiceMonths: { type: Number },
    vestingYears: { type: Number },
    interestRate: { type: Number },
    interestCreditFrequency: { type: String },
    exitInterest: { type: String },
    effectiveFrom: { type: Date, required: true },
  },
  { _id: false }
);

const pfPolicySchema: Schema<IPFPolicyModel> = new Schema(
  {
    employeeRate: { type: Number, required: true },
    employerRate: { type: Number, required: true },
    employerContributionMultiplier: { type: Number, default: 1 },
    minServiceMonths: { type: Number, default: 0 },
    vestingYears: { type: Number, default: 0 },
    interestRate: { type: Number, default: 0 },
    interestCreditFrequency: { type: String, enum: ["monthly", "yearly"], default: "yearly" },
    exitInterest: { type: String, enum: ["none", "prorata"], default: "none" },
    policyHistory: { type: [pfPolicyHistorySchema], default: [] },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  {
    timestamps: true,
    collection: "pf_policy",
  }
);

pfPolicySchema.index({ adminId: 1, merchantId: 1 }, { unique: true });

pfPolicySchema.plugin(auditPlugin);

export const PFPolicyModel: Model<IPFPolicyModel> = model<IPFPolicyModel>("PFPolicy", pfPolicySchema);
