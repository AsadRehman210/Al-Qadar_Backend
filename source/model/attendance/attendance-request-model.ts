import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export type AttendanceRequestStatus = "Pending Manager" | "Pending HR" | "Approved" | "Rejected" | "Cancelled";

export interface IRequestDecision {
  status: "Approved" | "Rejected";
  byName?: string | null;
  at: Date;
  comments?: string | null;
}

/** An employee asking for a missed day to be recorded. Attendance changes only when HR approves. */
export interface IAttendanceRequestModel extends Document {
  employeeId: mongoose.Types.ObjectId;
  date: Date;
  checkIn?: string | null;
  checkOut?: string | null;
  onDuty?: boolean;
  reason: string;
  status: AttendanceRequestStatus;
  managerDecision?: IRequestDecision | null;
  hrDecision?: IRequestDecision | null;
  isDeleted?: boolean | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const decisionSchema = new Schema<IRequestDecision>(
  {
    status: { type: String, enum: ["Approved", "Rejected"], required: true },
    byName: { type: String, default: null },
    at: { type: Date, required: true },
    comments: { type: String, default: null },
  },
  { _id: false }
);

const attendanceRequestSchema: Schema<IAttendanceRequestModel> = new Schema(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    date: { type: Date, required: true },
    checkIn: { type: String, default: null },
    checkOut: { type: String, default: null },
    onDuty: { type: Boolean, default: false },
    reason: { type: String, required: true },
    status: { type: String, enum: ["Pending Manager", "Pending HR", "Approved", "Rejected", "Cancelled"], required: true },
    managerDecision: { type: decisionSchema, default: null },
    hrDecision: { type: decisionSchema, default: null },
    isDeleted: { type: Boolean, default: false },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  { timestamps: true, collection: "attendance_request" }
);

attendanceRequestSchema.index({ adminId: 1, merchantId: 1, createdAt: -1 });
attendanceRequestSchema.index({ adminId: 1, merchantId: 1, employeeId: 1, date: 1 });

attendanceRequestSchema.plugin(auditPlugin);

export const AttendanceRequestModel: Model<IAttendanceRequestModel> = model<IAttendanceRequestModel>(
  "AttendanceRequest",
  attendanceRequestSchema
);
