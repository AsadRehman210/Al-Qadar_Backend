import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";
import type { IWeeklyScheduleDay } from "../employee/employee-model";

/**
 * A set of employees who share attendance rules (their own policy versions) and,
 * optionally, duty hours. Employees in no group use the company's default policy.
 */
export interface IAttendanceGroupModel extends Document {
  name?: string | null;
  /** Empty = members keep their own hours. */
  weeklySchedule?: IWeeklyScheduleDay[];
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const groupScheduleSchema = new Schema<IWeeklyScheduleDay>(
  {
    day: { type: String, enum: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], required: true },
    isWorking: { type: Boolean, default: true },
    start: { type: String, default: null },
    end: { type: String, default: null },
  },
  { _id: false }
);

const attendanceGroupSchema: Schema<IAttendanceGroupModel> = new Schema(
  {
    name: { type: String, required: true },
    weeklySchedule: { type: [groupScheduleSchema], default: [] },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  { timestamps: true, collection: "attendance_group" }
);

attendanceGroupSchema.index({ adminId: 1, merchantId: 1, name: 1 });

attendanceGroupSchema.plugin(auditPlugin);

export const AttendanceGroupModel: Model<IAttendanceGroupModel> = model<IAttendanceGroupModel>(
  "AttendanceGroup",
  attendanceGroupSchema
);
