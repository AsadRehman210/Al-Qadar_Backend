import mongoose, { Schema } from "mongoose";

/** One punch as the machine reported it; the day's times are worked out from these. */
export interface IAttendancePunch {
  employeeId: mongoose.Types.ObjectId;
  /** Local wall-clock time of the machine: "YYYY-MM-DD HH:mm". */
  at: string;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
}

const attendancePunchSchema = new Schema<IAttendancePunch>(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    at: { type: String, required: true },
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

attendancePunchSchema.index({ adminId: 1, merchantId: 1, employeeId: 1, at: 1 }, { unique: true });

export const AttendancePunchModel = mongoose.model<IAttendancePunch>("AttendancePunch", attendancePunchSchema);
