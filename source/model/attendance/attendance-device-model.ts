import mongoose, { Schema } from "mongoose";

/** zkteco: the machine's own "cloud server" push (ZKTeco, eSSL and clones). http: anything that can send JSON. */
export const DEVICE_CONNECTIONS = ["zkteco", "http"] as const;
export type DeviceConnection = (typeof DEVICE_CONNECTIONS)[number];

export interface IAttendanceDevice {
  name: string;
  brand?: string;
  deviceModel?: string;
  connection: DeviceConnection;
  serialNumber?: string | null;
  keyHash?: string | null;
  /** Which fields of the sender's JSON hold the person and the moment. */
  codeField?: string;
  timeField?: string;
  /** When set, only requests from this address are taken. */
  allowedIp?: string | null;
  isActive: boolean;
  lastSeenAt?: Date | null;
  lastPunchAt?: Date | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  isDeleted?: boolean;
}

const attendanceDeviceSchema = new Schema<IAttendanceDevice>(
  {
    name: { type: String, required: true },
    brand: { type: String, default: "" },
    deviceModel: { type: String, default: "" },
    connection: { type: String, enum: DEVICE_CONNECTIONS, required: true },
    serialNumber: { type: String, default: null },
    keyHash: { type: String, default: null },
    codeField: { type: String, default: "code" },
    timeField: { type: String, default: "time" },
    allowedIp: { type: String, default: null },
    isActive: { type: Boolean, default: true },
    lastSeenAt: { type: Date, default: null },
    lastPunchAt: { type: Date, default: null },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

attendanceDeviceSchema.index({ adminId: 1, merchantId: 1 });
attendanceDeviceSchema.index({ serialNumber: 1 });
attendanceDeviceSchema.index({ keyHash: 1 });

export const AttendanceDeviceModel = mongoose.model<IAttendanceDevice>("AttendanceDevice", attendanceDeviceSchema);

/** A punch whose number no employee has yet; kept so it is not lost. */
const unmatchedPunchSchema = new Schema(
  {
    deviceId: { type: Schema.Types.ObjectId, ref: "AttendanceDevice", required: true },
    code: { type: String, required: true },
    date: { type: String, required: true },
    time: { type: String, required: true },
  },
  { timestamps: true }
);
unmatchedPunchSchema.index({ deviceId: 1, code: 1, date: 1, time: 1 }, { unique: true });

export const UnmatchedPunchModel = mongoose.model("AttendanceUnmatchedPunch", unmatchedPunchSchema);
