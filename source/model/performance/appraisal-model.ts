import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export type AppraisalStatus = "Draft" | "Submitted" | "Under Review" | "Finalized";

export interface IKpiItem {
  id?: string | null;
  category?: string | null;
  goal?: string | null;
  targetScore?: number | null;
  weight?: number | null;
  achievedScore?: number | null;
  comments?: string | null;
}

export interface IAppraisalModel extends Document {
  appraisalNo?: string | null;
  employeeId?: mongoose.Types.ObjectId | null;
  employeeName?: string | null;
  reviewerId?: mongoose.Types.ObjectId | null;
  reviewerName?: string | null;
  department?: string | null;
  cycle?: string | null;
  year?: number | null;
  period?: string | null;
  selfComment?: string | null;
  managerComment?: string | null;
  hrComment?: string | null;
  status?: AppraisalStatus | null;
  kpis?: IKpiItem[] | null;
  overallRating?: number | null;
  submittedAt?: Date | null;
  reviewStartedAt?: Date | null;
  finalizedAt?: Date | null;
  /** Increment applied when the appraisal was finalized (optional). */
  salaryRevision?: { percent?: number | null; oldBasic?: number | null; newBasic?: number | null; effectiveFrom?: Date | null; salaryId?: mongoose.Types.ObjectId | null } | null;
  isDeleted?: boolean | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const kpiItemSchema = new Schema<IKpiItem>(
  {
    id: { type: String, default: null },
    category: { type: String, default: null },
    goal: { type: String, default: null },
    targetScore: { type: Number, default: null },
    weight: { type: Number, default: null },
    achievedScore: { type: Number, default: null },
    comments: { type: String, default: null },
  },
  { _id: false }
);

const appraisalSchema: Schema<IAppraisalModel> = new Schema(
  {
    appraisalNo: { type: String, required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    employeeName: { type: String, default: null },
    reviewerId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    reviewerName: { type: String, default: null },
    department: { type: String, default: null },
    cycle: { type: String, default: "Annual" },
    year: { type: Number, required: true },
    period: { type: String, default: null },
    selfComment: { type: String, default: null },
    managerComment: { type: String, default: null },
    hrComment: { type: String, default: null },
    status: {
      type: String,
      enum: ["Draft", "Submitted", "Under Review", "Finalized"],
      default: "Draft",
    },
    kpis: { type: [kpiItemSchema], default: [] },
    overallRating: { type: Number, default: null, min: 1, max: 5 },
    submittedAt: { type: Date, default: null },
    reviewStartedAt: { type: Date, default: null },
    finalizedAt: { type: Date, default: null },
    salaryRevision: {
      type: new Schema(
        { percent: Number, oldBasic: Number, newBasic: Number, effectiveFrom: Date, salaryId: { type: Schema.Types.ObjectId, ref: "Salary" } },
        { _id: false }
      ),
      default: null,
    },
    isDeleted: { type: Boolean, default: false },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  {
    timestamps: true,
    collection: "appraisal",
  }
);

// Serves performance-service.ts getAll (tenant-scoped, sorted _id:-1).
appraisalSchema.index({ adminId: 1, merchantId: 1, _id: -1 });
// Serves appraisalNo lookup / uniqueness within a tenant year.
appraisalSchema.index({ adminId: 1, merchantId: 1, appraisalNo: 1 }, { unique: true });
// Serves employee-scoped lists.
appraisalSchema.index({ employeeId: 1, _id: -1 });

appraisalSchema.plugin(auditPlugin);

export const AppraisalModel: Model<IAppraisalModel> = model<IAppraisalModel>("Appraisal", appraisalSchema);
