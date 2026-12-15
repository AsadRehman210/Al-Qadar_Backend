import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export type SpecialPaymentStatus = "Draft" | "Pending Approval" | "Approved" | "Paid" | "Cancelled" | "Reversed";
export type SpecialPaymentTarget = "all" | "department" | "individual" | "custom";

export interface ISpecialPaymentLine {
  employeeId?: mongoose.Types.ObjectId | null;
  /** Gross amount for the employee (before tax). */
  amount?: number | null;
  taxAmount?: number | null;
  /** amount - taxAmount: what reaches the employee. */
  netAmount?: number | null;
  paymentStatus?: "Pending" | "Paid" | "Reversed" | null;
}

const specialPaymentLineSchema = new Schema<ISpecialPaymentLine>(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    amount: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    netAmount: { type: Number, default: null },
    paymentStatus: { type: String, enum: ["Pending", "Paid", "Reversed"], default: "Pending" },
  },
  { _id: false }
);

export interface ISpecialPaymentModel extends Document {
  title?: string | null;
  typeId?: mongoose.Types.ObjectId | null;
  target?: SpecialPaymentTarget | null;
  departmentId?: mongoose.Types.ObjectId | null;
  employeeId?: mongoose.Types.ObjectId | null;
  customEmployeeIds?: mongoose.Types.ObjectId[];
  employees?: ISpecialPaymentLine[];
  totalAmount?: number | null;
  totalTax?: number | null;
  totalNet?: number | null;
  /** Salary month (YYYY-MM) the payment is for; % amounts use that month's salary. */
  period?: string | null;
  /** Tax rule copied from the type when the payment was created. */
  taxMode?: "none" | "fixed_pct" | "salary_pct" | null;
  taxPercent?: number | null;
  status?: SpecialPaymentStatus | null;
  notes?: string | null;
  approvedBy?: mongoose.Types.ObjectId | null;
  approvedOn?: Date | null;
  paidOn?: Date | null;
  reversedOn?: Date | null;
  reversedBy?: mongoose.Types.ObjectId | null;
  reversalReason?: string | null;
  isDeleted?: boolean | null;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const specialPaymentSchema: Schema<ISpecialPaymentModel> = new Schema(
  {
    title: { type: String, required: true },
    typeId: { type: Schema.Types.ObjectId, ref: "SpecialPaymentType", required: true },
    target: { type: String, enum: ["all", "department", "individual", "custom"], required: true },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department", default: null },
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", default: null },
    customEmployeeIds: { type: [Schema.Types.ObjectId], default: [] },
    employees: { type: [specialPaymentLineSchema], default: [] },
    totalAmount: { type: Number, default: 0 },
    totalTax: { type: Number, default: 0 },
    totalNet: { type: Number, default: null },
    period: { type: String, default: null },
    taxMode: { type: String, enum: ["none", "fixed_pct", "salary_pct"], default: "none" },
    taxPercent: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ["Draft", "Pending Approval", "Approved", "Paid", "Cancelled", "Reversed"],
      default: "Draft",
    },
    notes: { type: String, default: null },
    approvedBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    approvedOn: { type: Date, default: null },
    paidOn: { type: Date, default: null },
    reversedOn: { type: Date, default: null },
    reversedBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    reversalReason: { type: String, default: null },
    isDeleted: { type: Boolean, default: false },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  {
    timestamps: true,
    collection: "special_payment",
  }
);

// Serves special-payment-service.ts's getAll list (tenant-scoped, sorted _id:-1).
specialPaymentSchema.index({ adminId: 1, merchantId: 1, _id: -1 });

specialPaymentSchema.plugin(auditPlugin);

export const SpecialPaymentModel: Model<ISpecialPaymentModel> = model<ISpecialPaymentModel>(
  "SpecialPayment",
  specialPaymentSchema
);
