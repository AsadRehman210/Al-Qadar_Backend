import mongoose, { Schema, model } from "mongoose";

export const ACCOUNT_EVENT_TYPES = ["locked", "unlocked", "activated", "deactivated", "expired", "stock_imported", "stock_unlocked"] as const;
export type AccountEventType = (typeof ACCOUNT_EVENT_TYPES)[number];

/** What happened to an Admin / Merchant account, why and by whom. */
export interface IAccountEventModel {
  accountId: mongoose.Types.ObjectId;
  type: AccountEventType;
  reason?: string | null;
  /** null = done by the system (failed logins, expiry, a payment). */
  actorId?: mongoose.Types.ObjectId | null;
  at: Date;
  lockedUntil?: Date | null;
}

const schema = new Schema<IAccountEventModel>(
  {
    accountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    type: { type: String, enum: ACCOUNT_EVENT_TYPES, required: true },
    reason: { type: String, default: null },
    actorId: { type: Schema.Types.ObjectId, default: null },
    at: { type: Date, required: true },
    lockedUntil: { type: Date, default: null },
  },
  { collection: "account_event" }
);

schema.index({ accountId: 1, at: -1 });

export const AccountEventModel = model<IAccountEventModel>("AccountEvent", schema);
