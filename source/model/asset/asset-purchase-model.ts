import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export type AssetPurchaseStatus = "Draft" | "Posted" | "Voided";
export type AssetPurchasePaymentStatus = "Pending" | "Partial" | "Cleared";

export interface IAssetPurchaseLine {
  name?: string | null;
  categoryId?: mongoose.Types.ObjectId | null;
  qty?: number | null;
  price?: number | null;
  taxPercent?: number | null;
  taxAmount?: number | null;
  unitCost?: number | null;
  serialNumber?: string | null;
  location?: string | null;
  usefulLifeYears?: number | null;
}

export interface IAssetPurchasePayment {
  date?: Date | null;
  amount?: number | null;
  method?: string | null;
  reference?: string | null;
  bankAccountId?: mongoose.Types.ObjectId | null;
  _id?: mongoose.Types.ObjectId;
  journalEntryId?: mongoose.Types.ObjectId | null;
  reversedAt?: Date | null;
  reverseReason?: string | null;
  reverseJournalEntryId?: mongoose.Types.ObjectId | null;
}

export interface IAssetPurchaseModel extends Document {
  purchaseNumber?: string | null;
  supplierId?: mongoose.Types.ObjectId | null;
  date?: Date | null;
  lines: IAssetPurchaseLine[];
  subtotal?: number | null;
  taxPercent?: number | null;
  taxAmount?: number | null;
  taxRecoverable?: boolean | null;
  total?: number | null;
  status?: AssetPurchaseStatus | null;
  voidedAt?: Date | null;
  voidReason?: string | null;
  voidJournalEntryId?: mongoose.Types.ObjectId | null;
  posted?: boolean | null;
  paymentStatus?: AssetPurchasePaymentStatus | null;
  paymentHistory?: IAssetPurchasePayment[];
  /** Draft intent — applied as first payment when the purchase is Posted. */
  initialPaidAmount?: number | null;
  initialBankAccountId?: mongoose.Types.ObjectId | null;
  initialPaymentMethod?: string | null;
  initialPaymentDate?: Date | null;
  initialPaymentReference?: string | null;
  notes?: string | null;
  currency?: string | null;
  journalEntryId?: mongoose.Types.ObjectId | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const lineSchema = new Schema<IAssetPurchaseLine>(
  {
    name: { type: String, required: true },
    categoryId: { type: Schema.Types.ObjectId, ref: "AssetCategory", required: true },
    qty: { type: Number, required: true },
    price: { type: Number, required: true },
    taxPercent: { type: Number, default: null },
    taxAmount: { type: Number, default: 0 },
    unitCost: { type: Number, default: 0 },
    serialNumber: { type: String, default: null },
    location: { type: String, default: null },
    usefulLifeYears: { type: Number, default: null },
  },
  { _id: false }
);

const paymentSchema = new Schema<IAssetPurchasePayment>(
  {
    date: { type: Date, default: Date.now },
    amount: { type: Number, required: true },
    method: { type: String, default: null },
    reference: { type: String, default: null },
    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", default: null },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
    reversedAt: { type: Date, default: null },
    reverseReason: { type: String, default: null },
    reverseJournalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
  },
  { _id: true }
);

const assetPurchaseSchema: Schema<IAssetPurchaseModel> = new Schema(
  {
    purchaseNumber: { type: String, required: true },
    supplierId: { type: Schema.Types.ObjectId, ref: "Supplier", required: true },
    date: { type: Date, required: true },
    lines: { type: [lineSchema], default: [] },
    subtotal: { type: Number, default: 0 },
    taxPercent: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    taxRecoverable: { type: Boolean, default: true },
    total: { type: Number, default: 0 },
    status: { type: String, enum: ["Draft", "Posted", "Voided"], default: "Draft" },
    voidedAt: { type: Date, default: null },
    voidReason: { type: String, default: null },
    voidJournalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
    posted: { type: Boolean, default: false },
    paymentStatus: { type: String, enum: ["Pending", "Partial", "Cleared"], default: "Pending" },
    paymentHistory: { type: [paymentSchema], default: [] },
    initialPaidAmount: { type: Number, default: null },
    initialBankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount", default: null },
    initialPaymentMethod: { type: String, default: null },
    initialPaymentDate: { type: Date, default: null },
    initialPaymentReference: { type: String, default: null },
    notes: { type: String, default: null },
    currency: { type: String, default: "SAR" },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry", default: null },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  {
    timestamps: true,
    collection: "asset_purchase",
  }
);

assetPurchaseSchema.index({ adminId: 1, merchantId: 1, createdAt: -1 });
assetPurchaseSchema.index({ adminId: 1, merchantId: 1, supplierId: 1, date: 1 });

assetPurchaseSchema.plugin(auditPlugin);

export const AssetPurchaseModel: Model<IAssetPurchaseModel> = model<IAssetPurchaseModel>(
  "AssetPurchase",
  assetPurchaseSchema
);
