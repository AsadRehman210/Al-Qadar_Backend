import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export const DEDUCTION_MODES = ["none", "salary", "fixed"] as const;
export type DeductionMode = (typeof DEDUCTION_MODES)[number];

/** Rules saved before the choice existed: a rate meant "fixed", no rate "none". */
export const deductionModeOf = (rules?: { deductionMode?: string | null; deductionPerMinute?: number | null } | null) =>
  rules?.deductionMode || (Number(rules?.deductionPerMinute) > 0 ? "fixed" : "none");

export interface IAttendancePolicyRules {
  alwaysPresent?: boolean | null;
  lateGraceMinutes?: number | null;
  earlyGraceMinutes?: number | null;
  /** none, salary (rate from each employee's basic) or fixed (deductionPerMinute). */
  deductionMode?: DeductionMode | null;
  deductionPerMinute?: number | null;
  managerApprovalEnabled?: boolean | null;
  managerLateFullDay?: boolean | null;
  managerEarlyFullDay?: boolean | null;
  /** Fewer hours than this = Half-day / Absent. 0 = no limit. */
  halfDayBelowHours?: number | null;
  absentBelowHours?: number | null;
  /** How many working days back an employee may request a missed day. */
  requestBackDays?: number | null;
}

/** One saved edit: who changed what, and when. */
export interface IPolicyChange {
  at: Date;
  byName?: string | null;
  changes: { field: string; from: unknown; to: unknown }[];
}

export interface IAttendancePolicyModel extends Document {
  changeLog?: IPolicyChange[] | null;
  /** The attendance group these rules are for; null = the company default. */
  groupId?: mongoose.Types.ObjectId | null;
  name?: string | null;
  implementedDate?: Date | null;
  endDate?: Date | null;
  salaryCalculationDays?: number | null;
  notes?: string | null;
  rules?: IAttendancePolicyRules | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const rulesSchema = new Schema<IAttendancePolicyRules>(
  {
    alwaysPresent: { type: Boolean, default: false },
    lateGraceMinutes: { type: Number, default: 0 },
    earlyGraceMinutes: { type: Number, default: 0 },
    deductionMode: { type: String, enum: [...DEDUCTION_MODES, null], default: null },
    deductionPerMinute: { type: Number, default: 0 },
    managerApprovalEnabled: { type: Boolean, default: false },
    managerLateFullDay: { type: Boolean, default: false },
    managerEarlyFullDay: { type: Boolean, default: false },
    halfDayBelowHours: { type: Number, default: 0 },
    absentBelowHours: { type: Number, default: 0 },
    requestBackDays: { type: Number, default: 3 },
  },
  { _id: false }
);

const changeSchema = new Schema<IPolicyChange>(
  {
    at: { type: Date, required: true },
    byName: { type: String, default: null },
    changes: [{ _id: false, field: String, from: Schema.Types.Mixed, to: Schema.Types.Mixed }],
  },
  { _id: false }
);

// A list of time-versioned policies, not a singleton — only one per tenant
// ever has endDate: null (current); the rest are closed history, kept
// forever. See attendance-policy-service.ts's create() for the auto-close.
// Days off are no longer configured here — each Employee now has their own
// weekly_schedule (see employee-model.ts), so there is no single company-wide
// shift or weekly-off-days list to store.
const attendancePolicySchema: Schema<IAttendancePolicyModel> = new Schema(
  {
    name: { type: String, required: true },
    implementedDate: { type: Date, required: true },
    endDate: { type: Date, default: null },
    salaryCalculationDays: { type: Number, default: 30 },
    notes: { type: String, required: false },
    rules: { type: rulesSchema, default: () => ({}) },
    changeLog: { type: [changeSchema], default: [] },
    groupId: { type: Schema.Types.ObjectId, ref: "AttendanceGroup", default: null },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  {
    timestamps: true,
    collection: "attendance_policy",
  }
);

// Serves attendance-policy-service.ts's getAll list (tenant-scoped, sorted implementedDate:-1).
attendancePolicySchema.index({ adminId: 1, merchantId: 1, implementedDate: -1 });

attendancePolicySchema.plugin(auditPlugin);

export const AttendancePolicyModel: Model<IAttendancePolicyModel> = model<IAttendancePolicyModel>(
  "AttendancePolicy",
  attendancePolicySchema
);
