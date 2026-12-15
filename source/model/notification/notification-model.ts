import mongoose, { Document, Schema, Model, model } from "mongoose";

// In-app alerts (header bell) produced by the daily tenant-alerts job.
// One row per tenant per alert type per day (refKey), so re-running the job
// the same day never duplicates. readBy holds the people (owner id or
// sub-user id) who have opened it.
export type NotificationType =
  | "low_stock"
  | "payment_due"
  | "leave_approval"
  | "payroll_reminder"
  | "asset_expiry"
  | "budget_overrun"
  | "asset_depreciation";

export interface INotificationModel extends Document {
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  type: NotificationType;
  title: string;
  message: string;
  lines?: string[];
  link?: string | null;
  count?: number;
  refKey: string;
  emailStatus?: "sent" | "failed" | "skipped" | null;
  readBy?: mongoose.Types.ObjectId[];
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const notificationSchema: Schema<INotificationModel> = new Schema(
  {
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    type: {
      type: String,
      enum: ["low_stock", "payment_due", "leave_approval", "payroll_reminder", "asset_expiry", "budget_overrun", "asset_depreciation"],
      required: true,
    },
    title: { type: String, required: true },
    message: { type: String, required: true },
    lines: { type: [String], default: [] },
    link: { type: String, default: null },
    count: { type: Number, default: 0 },
    refKey: { type: String, required: true },
    emailStatus: { type: String, enum: ["sent", "failed", "skipped", null], default: null },
    readBy: { type: [Schema.Types.ObjectId], default: [] },
  },
  { timestamps: true, collection: "notification" }
);

notificationSchema.index({ adminId: 1, merchantId: 1, refKey: 1 }, { unique: true });
notificationSchema.index({ adminId: 1, merchantId: 1, createdAt: -1 });

export const NotificationModel: Model<INotificationModel> = model<INotificationModel>("Notification", notificationSchema);
