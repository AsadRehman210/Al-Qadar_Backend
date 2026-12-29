import { attachApproverNames } from "../../utility/helper/approver-names";
import { inTransaction, transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import mongoose from "mongoose";
import moment from "moment";
import { LoanModel, ILoanModel, IEmiInstallment } from "../../model/loan/loan-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { SalaryModel } from "../../model/salary/salary-model";
import { loanDto } from "../../utility/dtos/loan/loan-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/loan/loan-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { invalid, positiveMoney, cleanText } from "../../utility/helper/input-guard";
import { postAutoJournal, postMultiLineJournal } from "../finance/journal-service";
import { getHrSettings, LoanInterestMethod } from "../account/account-service";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { buildExactFilters, buildEmployeeOwnedSearch } from "../../utility/helper/list-query";

export interface LoanListOptions {
  search?: string;
  status?: string;
  loanType?: string;
  employeeId?: string;
}

interface CreateLoanInput {
  employeeId: string;
  loanType: string;
  loanPurpose?: string;
  loanAmount: number;
  interestPercent?: number;
  numberOfInstallments: number;
  appliedVia: "employee" | "hr";
  guarantor?: { name?: string; contact?: string; address?: string };
  notes?: string;
  documents?: Array<{ name?: string; url?: string; type?: string; uploadedAt?: string; uploadedBy?: string; size?: number }>;
}

type LoanErrorCode =
  | "success"
  | "not_found"
  | "invalid_employee"
  | "invalid_status"
  | "invalid_amount"
  | "invalid_interest"
  | "no_salary"
  | "inactive_employee"
  | "installment_not_found"
  | "installment_already_paid";

interface LoanResult {
  errorCode: LoanErrorCode;
  result: loanDto | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const employeeExists = async (employeeId: string, scope: TenantScope): Promise<boolean> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope) }).select("_id").lean();
  return Boolean(employee);
};

const generateLoanNumber = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: LoanModel, field: "loanNumber", prefix: "LOAN-", pad: 4, scope });

const findLoan = async (id: string, filter: Record<string, unknown>): Promise<ILoanModel | null> => {
  return LoanModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });
};

const tenantOfLoan = (loan: ILoanModel): TenantScope => ({
  adminId: loan.adminId ? String(loan.adminId) : null,
  merchantId: loan.merchantId ? String(loan.merchantId) : null,
});

// A pre-closure settled below the remaining principal (a waiver) is an
// expense, not something left sitting in Loan Receivable.
const LOAN_WRITE_OFF_CODE = "5290";

const r2 = (value: number): number => Math.round((Number(value) || 0) * 100) / 100;

// Principal / interest of one installment. The two always add up to the
// EMI; rows that pre-date the split (no principal stored) are treated as
// all principal, which is what their disbursement debited to 1200.
const splitInstallment = (row: { emiAmount?: number | null; principal?: number | null; interest?: number | null }) => {
  const emi = r2(row.emiAmount || 0);
  if (!row.principal && !row.interest) return { principal: emi, interest: 0 };
  const principal = r2(Math.min(emi, row.principal || 0));
  return { principal, interest: r2(emi - principal) };
};

const apply = async (data: CreateLoanInput, scope: TenantScope, createdBy: string): Promise<LoanResult> => {
  if (!(await employeeExists(data.employeeId, scope))) {
    return { errorCode: "invalid_employee", result: null };
  }
  // numberOfInstallments feeds a straight division in disburse() below
  // (totalPayable / installments) — zero/negative here previously produced
  // Infinity/NaN that got saved as monthlyDeduction and then silently
  // corrupted every future Payroll Run's deduction sum for this employee.
  if (!(data.loanAmount > 0) || !Number.isInteger(data.numberOfInstallments) || data.numberOfInstallments <= 0) {
    return { errorCode: "invalid_amount", result: null }
  }
  positiveMoney(data.loanAmount, "Loan amount"); // also caps at 999,999,999
  if (!["Advance Salary", "EMI Loan"].includes(data.loanType)) invalid("Loan type must be Advance Salary or EMI Loan.");
  cleanText((data as { reason?: unknown }).reason, "Reason", { max: 1000 });
  if (data.numberOfInstallments > 600) invalid("Number of installments cannot exceed 600.");
  if (
    data.interestPercent !== undefined &&
    data.interestPercent !== null &&
    (isNaN(Number(data.interestPercent)) || Number(data.interestPercent) < 0 || Number(data.interestPercent) > 100)
  ) {
    return { errorCode: "invalid_interest", result: null };
  }
  // Repayment is recovered through payroll, so the borrower must be a current
  // employee with a salary on file — otherwise nothing can ever be deducted.
  const borrower = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).select("status").lean();
  if (borrower && !["active", "probation"].includes(String(borrower.status || ""))) {
    return { errorCode: "inactive_employee", result: null };
  }
  const hasSalary = await SalaryModel.exists({ employeeId: data.employeeId, ...inTenant(scope), effective_to: null });
  if (!hasSalary) return { errorCode: "no_salary", result: null };

  const loanNumber = await generateLoanNumber(scope);
  // No manager on file -> the manager step can never be taken by anyone
  // legitimate, so a self-service request goes straight to HR instead of
  // sitting in "Pending Manager" forever.
  const applicant = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).select("managerEmployeeId").lean();
  const hasManager = Boolean(applicant?.managerEmployeeId);
  const isSelfService = data.appliedVia === "employee";
  const initialStatus = isSelfService ? (hasManager ? "Pending Manager" : "Pending HR") : "Pending";
  const managerApproval = isSelfService && hasManager ? { status: "Pending" as const } : { status: "Skipped" as const };

  // Snapshot the tenant's interest policy so a later policy change does not
  // alter the terms of a loan that was already applied for.
  const { loanInterestMethod } = await getHrSettings(scope);

  const loan = await LoanModel.create({
    loanNumber,
    employeeId: data.employeeId,
    loanType: data.loanType,
    loanPurpose: data.loanPurpose || null,
    loanAmount: data.loanAmount,
    interestPercent: data.interestPercent || 0,
    interestMethod: loanInterestMethod,
    numberOfInstallments: data.numberOfInstallments,
    monthlyDeduction: 0,
    appliedVia: data.appliedVia,
    managerApproval,
    status: initialStatus,
    guarantor: data.guarantor || null,
    documents: data.documents || [],
    notes: data.notes || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return { errorCode: "success", result: mapDbToDto(loan) };
};

const managerApprove = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<LoanResult> => {
  const loan = await findLoan(id, filter);
  if (!loan) return { errorCode: "not_found", result: null };
  if (loan.status !== "Pending Manager") return { errorCode: "invalid_status", result: null };

  loan.managerApproval = {
    status: "Approved",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  loan.status = "Pending HR";
  await loan.save();
  return { errorCode: "success", result: mapDbToDto(loan) };
};

const managerReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<LoanResult> => {
  const loan = await findLoan(id, filter);
  if (!loan) return { errorCode: "not_found", result: null };
  if (loan.status !== "Pending Manager") return { errorCode: "invalid_status", result: null };

  loan.managerApproval = {
    status: "Rejected",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  loan.status = "Rejected";
  loan.rejectedBy = new mongoose.Types.ObjectId(approverId);
  loan.rejectionReason = comments || null;
  loan.rejectedAt = new Date();
  await loan.save();
  return { errorCode: "success", result: mapDbToDto(loan) };
};

const hrApprove = async (id: string, filter: Record<string, unknown>, approverId: string): Promise<LoanResult> => {
  const loan = await findLoan(id, filter);
  if (!loan) return { errorCode: "not_found", result: null };
  if (loan.status !== "Pending HR" && loan.status !== "Pending") return { errorCode: "invalid_status", result: null };

  loan.status = "Approved";
  loan.approvedBy = new mongoose.Types.ObjectId(approverId);
  loan.approvalDate = new Date();
  await loan.save();
  return { errorCode: "success", result: mapDbToDto(loan) };
};

const hrReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  reason?: string
): Promise<LoanResult> => {
  const loan = await findLoan(id, filter);
  if (!loan) return { errorCode: "not_found", result: null };
  if (loan.status !== "Pending HR" && loan.status !== "Pending") return { errorCode: "invalid_status", result: null };

  loan.status = "Rejected";
  loan.rejectedBy = new mongoose.Types.ObjectId(approverId);
  loan.rejectionReason = reason || null;
  loan.rejectedAt = new Date();
  await loan.save();
  return { errorCode: "success", result: mapDbToDto(loan) };
};


/**
 * EMI schedule for a loan, following the tenant's interest policy:
 *  - flat_total:       interest = amount × rate%            (once, whatever the tenure)
 *  - flat_annual:      interest = amount × rate% × months/12 (flat, per year of tenure)
 *  - reducing_balance: rate% per year on the outstanding principal, equal EMIs
 * Rounding leftovers go into the last installment so the schedule sums back
 * to the exact principal / interest. `balance` is the payable still owed after
 * the installment.
 */
const buildEmiSchedule = (
  method: LoanInterestMethod,
  loanAmount: number,
  interestPercent: number,
  installments: number,
  start: moment.Moment
): IEmiInstallment[] => {
  const n = Math.max(1, installments);
  const rows: { emi: number; principal: number; interest: number }[] = [];
  const monthlyRate = interestPercent / 100 / 12;

  if (method === "reducing_balance" && monthlyRate > 0) {
    const emi = r2((loanAmount * monthlyRate) / (1 - Math.pow(1 + monthlyRate, -n)));
    let outstanding = loanAmount;
    for (let i = 1; i <= n; i++) {
      const interest = r2(outstanding * monthlyRate);
      const principal = i === n ? r2(outstanding) : r2(Math.min(emi - interest, outstanding));
      outstanding = r2(outstanding - principal);
      rows.push({ emi: r2(principal + interest), principal, interest });
    }
  } else {
    const totalInterest =
      method === "flat_annual" ? r2(loanAmount * (interestPercent / 100) * (n / 12)) : method === "reducing_balance" ? 0 : r2(loanAmount * (interestPercent / 100));
    const principalEach = r2(loanAmount / n);
    const interestEach = r2(totalInterest / n);
    for (let i = 1; i <= n; i++) {
      const isLast = i === n;
      const principal = isLast ? r2(loanAmount - principalEach * (n - 1)) : principalEach;
      const interest = isLast ? r2(totalInterest - interestEach * (n - 1)) : interestEach;
      rows.push({ emi: r2(principal + interest), principal, interest });
    }
  }

  let remaining = r2(rows.reduce((sum, row) => sum + row.emi, 0));
  return rows.map((row, idx) => {
    remaining = r2(remaining - row.emi);
    return {
      installmentNo: idx + 1,
      dueDate: start.clone().add(idx + 1, "months").toDate(),
      emiAmount: row.emi,
      principal: row.principal,
      interest: row.interest,
      paid: false,
      paidDate: null,
      balance: Math.max(remaining, 0),
    };
  });
};

const disburse = async (id: string, filter: Record<string, unknown>, actorId: string): Promise<LoanResult> => {
  const loan = await findLoan(id, filter);
  if (!loan) return { errorCode: "not_found", result: null };
  if (loan.status !== "Approved") return { errorCode: "invalid_status", result: null };

  const loanAmount = loan.loanAmount || 0;
  const schedule = buildEmiSchedule(
    (loan.interestMethod as LoanInterestMethod) || "flat_total",
    loanAmount,
    loan.interestPercent || 0,
    loan.numberOfInstallments || 1,
    moment()
  );
  const emiAmount = schedule[0]?.emiAmount || 0;

  // Atomic claim: only one request can move Approved -> Ongoing, so the
  // disbursement journal can never be posted twice.
  const claim = await claimTransition<ILoanModel>(
    LoanModel,
    { _id: loan._id, isDeleted: { $ne: true } },
    ["Approved"],
    { status: "Ongoing", emiSchedule: schedule, monthlyDeduction: emiAmount }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const disbursed = claim.doc;

  try {
    await postAutoJournal({
      tenant: tenantOfLoan(disbursed),
      createdBy: actorId,
      date: new Date(),
      debitAccountCode: "1200",
      creditAccountCode: "1010",
      amount: loanAmount,
      ref: disbursed.loanNumber || "",
      source: "Loan Disbursement",
    });
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) await releaseTransition(LoanModel, disbursed._id, { status: "Approved", emiSchedule: [], monthlyDeduction: 0 });
    throw err;
  }

  return { errorCode: "success", result: mapDbToDto(disbursed) };
};

// Marks ONE installment paid with a single positional update that only
// matches while that installment is still unpaid — two concurrent payers
// (HR's manual repayment and a payroll run, or a double click) can never
// both succeed for the same installment, and neither overwrites the
// other's changes to the rest of the schedule (no whole-array save()).
const payInstallment = async (
  loanId: unknown,
  installmentNo: number,
  paidDate: Date
): Promise<ILoanModel | null> =>
  LoanModel.findOneAndUpdate(
    { _id: loanId, status: "Ongoing", emiSchedule: { $elemMatch: { installmentNo, paid: false } } } as any,
    { $set: { "emiSchedule.$.paid": true, "emiSchedule.$.paidDate": paidDate } },
    { returnDocument: "after" }
  );

const unpayInstallment = async (loanId: unknown, installmentNo: number): Promise<void> => {
  await LoanModel.updateOne(
    { _id: loanId, "emiSchedule.installmentNo": installmentNo } as any,
    { $set: { "emiSchedule.$.paid": false, "emiSchedule.$.paidDate": null, status: "Ongoing" } }
  );
};

// Flips Ongoing -> Completed only once no installment is left unpaid.
const completeIfAllPaid = async (loanId: unknown): Promise<ILoanModel | null> => {
  const done = await LoanModel.findOneAndUpdate(
    { _id: loanId, status: "Ongoing", "emiSchedule.paid": { $ne: false } } as any,
    { $set: { status: "Completed" } },
    { returnDocument: "after" }
  );
  return done || LoanModel.findById(loanId);
};

const OPEN_PAYROLL_STATUSES = ["Draft", "Pending Approval", "Approved", "Processing"];

/**
 * An unpaid payroll run that will withhold this loan's installment from
 * salary. Collecting the same installment by hand (or pre-closing the loan)
 * meanwhile charged the employee twice — once in cash, once from salary —
 * with the extra parked in 2160 and no way to give it back. Returns the
 * run's number, or null when no open run holds it.
 */
const openPayrollHolding = async (loan: ILoanModel, installmentNo?: number): Promise<string | null> => {
  const run = await PayrollRunModel.findOne({
    adminId: loan.adminId,
    merchantId: loan.merchantId,
    isDeleted: { $ne: true },
    status: { $in: OPEN_PAYROLL_STATUSES },
    $or: [
      {
        "employees.loanInstallments": {
          $elemMatch: { loanId: loan._id, ...(installmentNo ? { installmentNo } : {}) },
        },
      },
      // Lines computed before installments were tracked per line.
      { employees: { $elemMatch: { employeeId: loan.employeeId, loanDeduction: { $gt: 0 }, "loanInstallments.0": { $exists: false } } } },
    ],
  } as any)
    .select("runNumber month")
    .lean();
  return run ? `${run.runNumber || ""} (${run.month || ""})` : null;
};

const recordRepayment = async (
  id: string,
  installmentNo: number,
  filter: Record<string, unknown>,
  actorId: string
): Promise<LoanResult> => {
  const loan = await findLoan(id, filter);
  if (!loan) return { errorCode: "not_found", result: null };
  if (loan.status !== "Ongoing") return { errorCode: "invalid_status", result: null };

  const installment = (loan.emiSchedule || []).find((row) => row.installmentNo === installmentNo);
  if (!installment) return { errorCode: "installment_not_found", result: null };
  if (installment.paid) return { errorCode: "installment_already_paid", result: null };
  const heldBy = await openPayrollHolding(loan, installmentNo);
  if (heldBy) {
    invalid(`Installment ${installmentNo} will be deducted from salary in payroll run ${heldBy}. Recompute that employee's line (or cancel the run) before collecting it by hand.`);
  }

  const paid = await payInstallment(loan._id, installmentNo, new Date());
  if (!paid) {
    // Lost the race — someone (payroll, another click) paid it first.
    return { errorCode: "installment_already_paid", result: null };
  }

  // Disbursement debited 1200 with the PRINCIPAL only, so only the principal
  // part of an installment reduces 1200; the interest part is income.
  // (Crediting the whole EMI to 1200 drove it negative on interest loans.)
  const split = splitInstallment(installment);
  try {
    await postMultiLineJournal({
      tenant: tenantOfLoan(loan),
      createdBy: actorId,
      date: new Date(),
      memo: `Loan Repayment ${loan.loanNumber}-INST-${installmentNo}`,
      lines: [
        { code: "1010", debit: split.principal + split.interest },
        { code: "1200", credit: split.principal },
        { code: "4200", credit: split.interest },
      ],
    });
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) await unpayInstallment(loan._id, installmentNo);
    throw err;
  }

  const updated = await completeIfAllPaid(loan._id);
  return { errorCode: "success", result: mapDbToDto(updated || paid) };
};

const preClose = async (
  id: string,
  filter: Record<string, unknown>,
  actorId: string,
  requestedAmount?: number,
  canWaive = true
): Promise<LoanResult> => {
  const loan = await findLoan(id, filter);
  if (!loan) return { errorCode: "not_found", result: null };
  if (loan.status !== "Ongoing") return { errorCode: "invalid_status", result: null };
  const heldBy = await openPayrollHolding(loan);
  if (heldBy) {
    invalid(`An installment of this loan is in payroll run ${heldBy}. Recompute that employee's line (or cancel the run) before pre-closing the loan.`);
  }

  const schedule = loan.emiSchedule || [];
  const unpaid = schedule.filter((row) => !row.paid);
  const remainingBalance = Math.round(unpaid.reduce((sum, row) => sum + (row.emiAmount || 0), 0) * 100) / 100;
  const remainingPrincipal = Math.round(unpaid.reduce((sum, row) => sum + splitInstallment(row).principal, 0) * 100) / 100;
  // A bad amount is refused, not silently swapped for the full balance; a
  // settlement below the balance waives money and needs approval rights.
  if (requestedAmount !== undefined) {
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) invalid("Pre-closure amount must be greater than 0.");
    if (requestedAmount > remainingBalance + 0.005) invalid(`Pre-closure amount can't be more than the remaining balance (${remainingBalance}).`);
    if (requestedAmount < remainingBalance - 0.005 && !canWaive) {
      invalid("Settling for less than the remaining balance writes off part of the loan — your role needs the \"loan.approve\" permission.");
    }
  }
  const settleAmount = requestedAmount !== undefined ? r2(Math.min(requestedAmount, remainingBalance)) : remainingBalance;

  const today = new Date();
  const closedSchedule = schedule.map((row) => {
    const plain = typeof (row as any).toObject === "function" ? (row as any).toObject() : { ...row };
    return row.paid ? plain : { ...plain, paid: true, paidDate: today };
  });

  // Optimistic lock on updatedAt: if any installment was paid (manual or
  // payroll) between the read above and this write, the remaining balance
  // computed above is stale — reject instead of collecting it twice.
  const claim = await claimTransition<ILoanModel>(
    LoanModel,
    { _id: loan._id, isDeleted: { $ne: true }, updatedAt: loan.updatedAt },
    ["Ongoing"],
    { status: "Completed", emiSchedule: closedSchedule, preClosureAmount: settleAmount, preClosureDate: today }
  );
  if (!claim.ok) return { errorCode: "invalid_status", result: null };
  const closed = claim.doc;

  // The whole remaining PRINCIPAL leaves 1200 (the loan is closed). Whatever
  // was collected above the principal is interest income; a settlement
  // below the principal (a waiver) is a write-off expense.
  const interestCollected = Math.max(0, Math.round((settleAmount - remainingPrincipal) * 100) / 100);
  const principalWrittenOff = Math.max(0, Math.round((remainingPrincipal - settleAmount) * 100) / 100);
  try {
    await postMultiLineJournal({
      tenant: tenantOfLoan(closed),
      createdBy: actorId,
      date: today,
      memo: `Loan Pre-Closure ${closed.loanNumber}`,
      lines: [
        { code: "1010", debit: settleAmount },
        { code: LOAN_WRITE_OFF_CODE, debit: principalWrittenOff },
        { code: "1200", credit: remainingPrincipal },
        { code: "4200", credit: interestCollected },
      ],
    });
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) await releaseTransition(LoanModel, closed._id, {
      status: "Ongoing",
      emiSchedule: schedule.map((row) => (typeof (row as any).toObject === "function" ? (row as any).toObject() : row)),
      preClosureAmount: null,
      preClosureDate: null,
    });
    throw err;
  }

  return { errorCode: "success", result: mapDbToDto(closed) };
};

export interface PaidInstallmentRef {
  loanId: string;
  installmentNo: number;
  principal: number;
  interest: number;
}

// Called once per employee, for every real Payroll Run that actually
// deducted a loan installment for them (see payroll-run-service.computeLine's
// loanDeduction sum) — marks the NEXT unpaid installment on each of their
// Ongoing loans as paid, dated to when payroll actually paid out. Returns
// what was actually paid (principal/interest per installment) so payroll's
// own journal can credit 1200 / 4200 with exactly those amounts — no
// separate journal here.
const markNextInstallmentsPaidFromPayroll = async (
  employeeId: string,
  paidDate: Date,
  scope: TenantScope
): Promise<PaidInstallmentRef[]> => {
  const loans = await LoanModel.find({ employeeId, ...inTenant(scope), status: "Ongoing" }).lean();
  const paidRefs: PaidInstallmentRef[] = [];
  for (const loan of loans) {
    const next = (loan.emiSchedule || []).find((row) => !row.paid);
    if (!next) continue;
    const paid = await payInstallment(loan._id, next.installmentNo as number, paidDate);
    if (!paid) continue;
    await completeIfAllPaid(loan._id);
    paidRefs.push({ loanId: String(loan._id), installmentNo: next.installmentNo as number, ...splitInstallment(next) });
  }
  return paidRefs;
};

// Marks specific installments paid (final settlement recovering a loan from
// the employee's dues). Returns only the ones this call actually flipped.
const payInstallmentsOnExit = async (refs: PaidInstallmentRef[], paidDate: Date): Promise<PaidInstallmentRef[]> => {
  const done: PaidInstallmentRef[] = [];
  for (const ref of refs) {
    const paid = await payInstallment(ref.loanId, ref.installmentNo, paidDate);
    if (!paid) continue;
    done.push(ref);
    await completeIfAllPaid(ref.loanId);
  }
  return done;
};

// Undo for a payroll run whose journal failed after its installments were
// already marked paid.
const revertPayrollInstallments = async (refs: PaidInstallmentRef[]): Promise<void> => {
  for (const ref of refs) await unpayInstallment(ref.loanId, ref.installmentNo);
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: LoanListOptions = {}
): Promise<{ totalCount: number; result: loanDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...(await buildEmployeeOwnedSearch(options.search, ["loanNumber"], filter)),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      loanType: "loanType",
      employeeId: "employeeId",
    }),
  };

  const data = await LoanModel.find(query)
    .populate("employeeId", "first_name last_name employeeCode")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await LoanModel.countDocuments(query);

  return { totalCount: count, result: await attachApproverNames(mapDbListToDtoList(data)) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<loanDto | null> => {
  const data = await findLoan(id, filter);
  return data ? attachApproverNames(mapDbToDto(data)) : null;
};

const getByEmployee = async (employeeId: string, filter: Record<string, unknown>): Promise<loanDto[]> => {
  const data = await LoanModel.find({ employeeId, ...filter, isDeleted: { $ne: true } }).sort({ _id: -1 }).lean();
  return attachApproverNames(mapDbListToDtoList(data));
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const applyTx = transactional(apply);
const managerApproveTx = transactional(managerApprove);
const managerRejectTx = transactional(managerReject);
const hrApproveTx = transactional(hrApprove);
const hrRejectTx = transactional(hrReject);
const disburseTx = transactional(disburse);
const recordRepaymentTx = transactional(recordRepayment);
const preCloseTx = transactional(preClose);

export {
  applyTx as apply,
  managerApproveTx as managerApprove,
  managerRejectTx as managerReject,
  hrApproveTx as hrApprove,
  hrRejectTx as hrReject,
  disburseTx as disburse,
  recordRepaymentTx as recordRepayment,
  preCloseTx as preClose,
  markNextInstallmentsPaidFromPayroll,
  revertPayrollInstallments,
  payInstallmentsOnExit,
  splitInstallment,
  getAll,
  get,
  getByEmployee,
};
