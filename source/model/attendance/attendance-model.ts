import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export type AttendanceStatus = "Present" | "Absent" | "Leave" | "Holiday" | "Half-day" | "On duty" | "Incomplete";
export type AttendanceShiftType = "Day" | "Night" | "Flexible";

export interface IAttendanceModel extends Document {
  employeeId?: mongoose.Types.ObjectId | null;
  date?: Date | null;
  status?: AttendanceStatus | null;
  checkIn?: string | null;
  checkOut?: string | null;
  shiftType?: AttendanceShiftType | null;
  overtimeHours?: number | null;
  lateMinutes?: number | null;
  earlyLeaveMinutes?: number | null;
  /** Set when this day was written by an approved Leave (see leave-service). */
  leaveId?: mongoose.Types.ObjectId | null;
  /** "machine" when the times came from the attendance machine; null = entered by a person. */
  source?: string | null;
  /** That leave's type is paid — no payroll deduction for the day. */
  leavePaid?: boolean | null;
  /** Manager approved the late arrival / early checkout (policy rule). */
  lateApproved?: boolean | null;
  earlyApproved?: boolean | null;
  notes?: string | null;
  isDeleted?: boolean | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const attendanceSchema: Schema<IAttendanceModel> = new Schema(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    date: { type: Date, required: true },
    status: {
      type: String,
      enum: ["Present", "Absent", "Leave", "Holiday", "Half-day", "On duty", "Incomplete"],
      required: true,
    },
    checkIn: { type: String, default: null },
    checkOut: { type: String, default: null },
    shiftType: { type: String, enum: ["Day", "Night", "Flexible"], default: null },
    overtimeHours: { type: Number, default: 0 },
    lateMinutes: { type: Number, default: 0 },
    earlyLeaveMinutes: { type: Number, default: 0 },
    leaveId: { type: Schema.Types.ObjectId, ref: "Leave", default: null },
    source: { type: String, default: null },
    leavePaid: { type: Boolean, default: null },
    lateApproved: { type: Boolean, default: false },
    earlyApproved: { type: Boolean, default: false },
    notes: { type: String, required: false },
    isDeleted: { type: Boolean, default: false },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  {
    timestamps: true,
    collection: "attendance",
  }
);

// One record per employee per day per tenant — marking again upserts instead
// of duplicating (see attendance-service.ts).
attendanceSchema.index({ adminId: 1, merchantId: 1, employeeId: 1, date: 1 }, { unique: true });
attendanceSchema.index({ adminId: 1, merchantId: 1, date: -1 }); // list newest-first without an in-memory sort
attendanceSchema.index({ adminId: 1, merchantId: 1, isDeleted: 1, date: -1 }); // list + count without fetching documents
attendanceSchema.index({ adminId: 1, merchantId: 1, date: -1, isDeleted: 1, status: 1, employeeId: 1 }); // day roster + trend answered from the index alone

attendanceSchema.plugin(auditPlugin);

export const AttendanceModel: Model<IAttendanceModel> = model<IAttendanceModel>(
  "Attendance",
  attendanceSchema
);
