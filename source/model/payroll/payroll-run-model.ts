import mongoose, { Document, Schema, Model, model } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

export type PayrollRunStatus = "Draft" | "Pending Approval" | "Approved" | "Processing" | "Paid" | "Cancelled" | "Reversed";

/** One loan installment a payroll line recovers (exact, due-dated). */
export interface IPayrollLoanInstallment {
  loanId?: mongoose.Types.ObjectId | null;
  installmentNo?: number | null;
  amount?: number | null;
}

/** A journal line as posted, kept so a Paid run can be reversed exactly. */
export interface IPostedJournalLine {
  code?: string | null;
  debit?: number | null;
  credit?: number | null;
}

/** A loan installment payroll actually settled when the run was paid. */
export interface IPayrollLoanSettlement {
  loanId?: string | null;
  installmentNo?: number | null;
  principal?: number | null;
  interest?: number | null;
}

export interface IPayrollLine {
  employeeId?: mongoose.Types.ObjectId | null;
  basic?: number | null;
  hra?: number | null;
  medical?: number | null;
  transport?: number | null;
  food?: number | null;
  mobile?: number | null;
  travel?: number | null;
  otherAllowances?: number | null;
  overtimeHours?: number | null;
  /** Hours HR typed in for this line (null = taken from attendance). Kept so a later edit of another field doesn't drop it. */
  overtimeOverride?: number | null;
  overtimeRate?: number | null;
  overtime?: number | null;
  bonus?: number | null;
  arrears?: number | null;
  grossEarnings?: number | null;
  pfEmployee?: number | null;
  pfEmployer?: number | null;
  // The rate/multiplier actually used to compute the two figures above,
  // captured at compute time — so if the employee's Salary % or the PF
  // Policy multiplier changes later, this run still records what was
  // genuinely used for it (matches the pfEmployee/pfEmployer amounts,
  // never a value looked up after the fact).
  pfPercentage?: number | null;
  pfEmployerMultiplier?: number | null;
  incomeTax?: number | null;
  insurance?: number | null;
  loanDeduction?: number | null;
  advance?: number | null;
  attendanceDeduction?: number | null;
  /** Days of the month the person was employed (joining / exit proration). */
  employedDays?: number | null;
  daysInMonth?: number | null;
  absentDays?: number | null;
  unpaidLeaveDays?: number | null;
  halfDays?: number | null;
  lateMinutes?: number | null;
  lateDeduction?: number | null;
  /** Absence / late charges beyond what the pay could cover. */
  uncollectedDeduction?: number | null;
  /** Half run: salary paid ahead. The later full run takes it back. */
  advanceGiven?: number | null;
  advanceRecovered?: number | null;
  /** Set when attendance was counted only up to this day (month still
   *  running); the days after it are charged in the next month's run. */
  countedUntil?: Date | null;
  /** Previous month's days after countedUntil, charged in this line
   *  (already inside attendanceDeduction / lateDeduction). */
  carriedDeduction?: number | null;
  carriedDays?: number | null;
  loanInstallments?: IPayrollLoanInstallment[];
  otherDeductions?: number | null;
  totalDeductions?: number | null;
  netPay?: number | null;
  employerCost?: number | null;
  paymentStatus?: "Pending" | "Paid" | "Reversed" | null;
  paymentDate?: Date | null;
  paymentRef?: string | null;
  /** Snapshots taken when the line is computed, so reports show the
   *  department and bank account as they were for this run. */
  departmentId?: mongoose.Types.ObjectId | null;
  bankName?: string | null;
  bankBranch?: string | null;
  bankAccountNo?: string | null;
}

const payrollLineSchema = new Schema<IPayrollLine>(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    basic: { type: Number, default: 0 },
    hra: { type: Number, default: 0 },
    medical: { type: Number, default: 0 },
    transport: { type: Number, default: 0 },
    food: { type: Number, default: 0 },
    mobile: { type: Number, default: 0 },
    travel: { type: Number, default: 0 },
    otherAllowances: { type: Number, default: 0 },
    overtimeHours: { type: Number, default: 0 },
    overtimeOverride: { type: Number, default: null },
    overtimeRate: { type: Number, default: 0 },
    overtime: { type: Number, default: 0 },
    bonus: { type: Number, default: 0 },
    arrears: { type: Number, default: 0 },
    grossEarnings: { type: Number, default: 0 },
    pfEmployee: { type: Number, default: 0 },
    pfEmployer: { type: Number, default: 0 },
    pfPercentage: { type: Number, default: 0 },
    pfEmployerMultiplier: { type: Number, default: 1 },
    incomeTax: { type: Number, default: 0 },
    insurance: { type: Number, default: 0 },
    loanDeduction: { type: Number, default: 0 },
    advance: { type: Number, default: 0 },
    attendanceDeduction: { type: Number, default: 0 },
    otherDeductions: { type: Number, default: 0 },
    totalDeductions: { type: Number, default: 0 },
    netPay: { type: Number, default: 0 },
    employerCost: { type: Number, default: 0 },
    paymentStatus: { type: String, enum: ["Pending", "Paid", "Reversed"], default: "Pending" },
    employedDays: { type: Number, default: null },
    daysInMonth: { type: Number, default: null },
    absentDays: { type: Number, default: 0 },
    unpaidLeaveDays: { type: Number, default: 0 },
    halfDays: { type: Number, default: 0 },
    lateMinutes: { type: Number, default: 0 },
    lateDeduction: { type: Number, default: 0 },
    uncollectedDeduction: { type: Number, default: 0 },
    advanceGiven: { type: Number, default: 0 },
    advanceRecovered: { type: Number, default: 0 },
    countedUntil: { type: Date, default: null },
    carriedDeduction: { type: Number, default: 0 },
    carriedDays: { type: Number, default: 0 },
    loanInstallments: {
      type: [new Schema({ loanId: { type: Schema.Types.ObjectId, ref: "Loan" }, installmentNo: Number, amount: Number }, { _id: false })],
      default: [],
    },
    paymentDate: { type: Date, default: null },
    paymentRef: { type: String, default: null },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department", default: null },
    bankName: { type: String, default: null },
    bankBranch: { type: String, default: null },
    bankAccountNo: { type: String, default: null },
  },
  { _id: false }
);

export interface IPayrollRunModel extends Document {
  runNumber?: string | null;
  month?: string | null;
  status?: PayrollRunStatus | null;
  /** "half" = salary advance for a month still running. */
  payType?: "full" | "half" | null;
  /** false = absences / late so far are forgiven. */
  deductPast?: boolean | null;
  employees?: IPayrollLine[];
  totalGross?: number | null;
  totalDeductions?: number | null;
  totalNet?: number | null;
  totalEmployerCost?: number | null;
  notes?: string | null;
  approvedBy?: mongoose.Types.ObjectId | null;
  approvedOn?: Date | null;
  processedOn?: Date | null;
  postedJournal?: IPostedJournalLine[];
  loanSettlements?: IPayrollLoanSettlement[];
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

const payrollRunSchema: Schema<IPayrollRunModel> = new Schema(
  {
    runNumber: { type: String, required: true },
    month: { type: String, required: true }, // "YYYY-MM"
    status: {
      type: String,
      enum: ["Draft", "Pending Approval", "Approved", "Processing", "Paid", "Cancelled", "Reversed"],
      default: "Draft",
    },
    payType: { type: String, enum: ["full", "half"], default: "full" },
    deductPast: { type: Boolean, default: true },
    employees: { type: [payrollLineSchema], default: [] },
    totalGross: { type: Number, default: 0 },
    totalDeductions: { type: Number, default: 0 },
    totalNet: { type: Number, default: 0 },
    totalEmployerCost: { type: Number, default: 0 },
    notes: { type: String, default: null },
    approvedBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    approvedOn: { type: Date, default: null },
    processedOn: { type: Date, default: null },
    postedJournal: {
      type: [new Schema({ code: String, debit: Number, credit: Number }, { _id: false })],
      default: [],
    },
    loanSettlements: {
      type: [new Schema({ loanId: String, installmentNo: Number, principal: Number, interest: Number }, { _id: false })],
      default: [],
    },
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
    collection: "payroll_run",
  }
);

payrollRunSchema.index({ adminId: 1, merchantId: 1, runNumber: 1 }, { unique: true });

// Serves payroll-run-service.ts's getAll list (tenant-scoped, sorted _id:-1)
// and its salary-history-style queries (tenant + status, sorted month:-1).
payrollRunSchema.index({ adminId: 1, merchantId: 1, status: 1, month: -1 });

payrollRunSchema.plugin(auditPlugin);

export const PayrollRunModel: Model<IPayrollRunModel> = model<IPayrollRunModel>("PayrollRun", payrollRunSchema);
