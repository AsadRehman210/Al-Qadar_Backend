import { MAX_AMOUNT, cleanText } from "../../utility/helper/input-guard";
import { inTransaction,transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import mongoose from "mongoose";
import { PayrollRunModel,IPayrollRunModel,IPayrollLine } from "../../model/payroll/payroll-run-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { LoanModel } from "../../model/loan/loan-model";
import {
postContributionFromPayroll,
creditInterestForPayroll,
revertPayrollInterest,
interestCreditsOfRun,
PayrollInterestCredit,
} from "../provident-fund/pf-service";
import { PFContributionModel } from "../../model/provident-fund/pf-contribution-model";
import {
markNextInstallmentsPaidFromPayroll,
revertPayrollInstallments,
payInstallmentsOnExit,
splitInstallment,
PaidInstallmentRef,
} from "../loan/loan-service";
import { payrollRunDto } from "../../utility/dtos/payroll/payroll-run-dto";
import { mapDbToDto } from "../../utility/mapper/payroll/payroll-run-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { postMultiLineJournal } from "../finance/journal-service";
import { claimTransition,releaseTransition } from "../../utility/helper/state-transition";
import { blockedByMakerChecker } from "../account/account-service";
import { ExitModel } from "../../model/offboarding/exit-model";
import { PFAccountModel } from "../../model/provident-fund/pf-account-model";
import { toCalendarDate,todayCalendarDate } from "../../utility/helper/date-only";
import { postMultiLineJournal as postReversal } from "../finance/journal-service";
import { get,getAll,getAllEmployeesHistory,getByEmployee,getPeriodReport,getSummary } from "./payroll-run-queries";
import { LineOverride,findRun,inTenant,numOrUndef,outstandingAdvance,r2 } from "./payroll-run-shared";
import { computeLine,countAbsence,getPolicyForMonth,loadPolicyPicker } from "./payroll-run-calculation";
export { type AbsenceCount, type FlattenedPayrollLine, type PayrollLineFilter, type PayrollRunListOptions } from "./payroll-run-shared";

interface CreateRunInput {
  month: string; // "YYYY-MM"
  employeeIds: string[];
  overrides?: Record<string, LineOverride>;
  notes?: string;
  payType?: "full" | "half";
  deductPast?: boolean;
}

type RunErrorCode =
  | "success"
  | "not_found"
  | "no_employees"
  | "invalid_status"
  | "duplicate_run"
  | "negative_net_pay"
  | "not_reversible"
  | "pf_already_withdrawn"
  | "maker_checker"
  | "invalid_month"
  | "invalid_override"
  | "settled_exit"
  | "half_month_over"
  | "advance_recovered";

interface RunResult {
  errorCode: RunErrorCode;
  result: payrollRunDto | null;
  /** Employees whose net pay came out negative (negative_net_pay). */
  negativeEmployees?: string[];
  /** Selected employees left out because they weren't employed in the month. */
  skippedEmployees?: string[];
}

// Tenant decision: a run where anyone's net pay is negative is blocked —
// someone must fix the deductions (loan, advance, etc.) first.
const negativeNetNames = async (lines: IPayrollLine[]): Promise<string[]> => {
  const bad = lines.filter((l) => (l.netPay || 0) < 0);
  if (!bad.length) return [];
  const emps = await EmployeeModel.find({ _id: { $in: bad.map((l) => l.employeeId) } } as any)
    .select("first_name last_name employeeCode")
    .lean();
  return emps.map((e) => `${e.first_name || ""} ${e.last_name || ""} (${e.employeeCode || ""})`.trim());
};

const generateRunNumber = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: PayrollRunModel, field: "runNumber", prefix: "PR-", pad: 4, scope });

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** "YYYY-MM", and not a month that hasn't started yet. */
const validMonth = (month: unknown): boolean =>
  typeof month === "string" && MONTH_RE.test(month) && month <= todayCalendarDate().toISOString().slice(0, 7);

/** Bonus / arrears / overtime hours typed by HR: absent, or a finite number >= 0. */
const validOverride = (o: unknown): boolean => {
  if (o === undefined || o === null) return true;
  if (typeof o !== "object") return false;
  const typed = o as Record<string, unknown>;
  if (Number(typed.bonus) > MAX_AMOUNT || Number(typed.arrears) > MAX_AMOUNT) return false;
  if (Number(typed.overtimeHours) > 744) return false; // every hour of a 31-day month
  return (["bonus", "arrears", "overtimeHours"] as const).every((k) => {
    const v = (o as Record<string, unknown>)[k];
    return v === undefined || v === null || (typeof v === "number" ? Number.isFinite(v) && v >= 0 : v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0);
  });
};

/**
 * Employees of this run whose completed settlement skipped this month's
 * salary because this run existed — cancelling / reversing the run would
 * leave them unpaid for the month.
 */
const employeesRelyingOnRun = async (run: IPayrollRunModel): Promise<boolean> => {
  const ids = (run.employees || []).map((l) => l.employeeId).filter(Boolean);
  if (!ids.length) return false;
  const exits = await ExitModel.find({
    employeeId: { $in: ids },
    adminId: run.adminId,
    merchantId: run.merchantId,
    isDeleted: { $ne: true },
    status: "Completed",
  } as any)
    .select("lastWorkingDay settlement.pendingSalaryDays")
    .lean();
  return exits.some(
    (e) =>
      e.lastWorkingDay &&
      toCalendarDate(e.lastWorkingDay).toISOString().slice(0, 7) === run.month &&
      Number(e.settlement?.pendingSalaryDays || 0) === 0
  );
};

const sumTotals = (lines: IPayrollLine[]) => ({
  totalGross: lines.reduce((s, l) => s + (l.grossEarnings || 0), 0),
  totalDeductions: lines.reduce((s, l) => s + (l.totalDeductions || 0), 0),
  totalNet: lines.reduce((s, l) => s + (l.netPay || 0), 0),
  totalEmployerCost: lines.reduce((s, l) => s + (l.employerCost || 0), 0),
});

// Any non-Cancelled run for the same month that already covers one of
// these employees blocks a new run — without this, two runs for the same
// employee/month could each independently reach markAsPaid and each post
// its own full-amount `Dr 5000 / Cr 1010` journal entry (and each mark the
// same loan installments/PF contribution paid a second time).
const hasOverlappingRun = async (
  month: string,
  employeeIds: string[],
  scope: TenantScope,
  payType: "full" | "half"
): Promise<boolean> => {
  const existing = await PayrollRunModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    month,
    status: { $nin: ["Cancelled", "Reversed"] },
    "employees.employeeId": { $in: employeeIds.map((id) => new mongoose.Types.ObjectId(id)) },
    // A PAID half run is what the month's full run settles against.
    ...(payType === "full" ? { $nor: [{ payType: "half", status: "Paid" }] } : {}),
  }).select("_id").lean();
  return Boolean(existing);
};

const create = async (data: CreateRunInput, scope: TenantScope, createdBy: string): Promise<RunResult> => {
  cleanText((data as { notes?: unknown }).notes, "Notes", { max: 1000 });
  if (!data.employeeIds?.length) return { errorCode: "no_employees", result: null };
  if (!validMonth(data.month)) return { errorCode: "invalid_month", result: null };
  if (data.overrides && (typeof data.overrides !== "object" || !Object.values(data.overrides).every(validOverride))) {
    return { errorCode: "invalid_override", result: null };
  }
  const payType = data.payType === "half" ? "half" : "full";
  const deductPast = data.deductPast !== false;
  if (payType === "half" && data.month !== todayCalendarDate().toISOString().slice(0, 7)) {
    return { errorCode: "half_month_over", result: null };
  }
  if (await hasOverlappingRun(data.month, data.employeeIds, scope, payType)) {
    return { errorCode: "duplicate_run", result: null };
  }

  const lines: IPayrollLine[] = [];
  const skippedIds: string[] = [];
  for (const id of data.employeeIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) continue;
    const line = await computeLine(new mongoose.Types.ObjectId(id), data.month, scope, data.overrides?.[id], { payType, deductPast });
    // Unknown ids and people not employed during the month get no line
    // (previously a zero line was written for them).
    if (line) lines.push(line);
    else skippedIds.push(id);
  }
  // Tell HR who was left out (e.g. joined after the month) instead of dropping them silently.
  const skippedEmployees = skippedIds.length
    ? (
        await EmployeeModel.find({ _id: { $in: skippedIds }, ...inTenant(scope) })
          .select("first_name last_name employeeCode")
          .lean()
      ).map((e) => `${`${e.first_name || ""} ${e.last_name || ""}`.trim()}${e.employeeCode ? ` (${e.employeeCode})` : ""}`)
    : [];
  if (!lines.length) return { errorCode: "no_employees", result: null };
  const negative = await negativeNetNames(lines);
  if (negative.length) return { errorCode: "negative_net_pay", result: null, negativeEmployees: negative };

  const runNumber = await generateRunNumber(scope);
  const run = await PayrollRunModel.create({
    runNumber,
    month: data.month,
    status: "Draft",
    payType,
    deductPast,
    employees: lines,
    ...sumTotals(lines),
    notes: data.notes || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(run), skippedEmployees };
};

const recomputeLine = async (
  id: string,
  employeeId: string,
  override: LineOverride,
  filter: Record<string, unknown>,
  scope: TenantScope
): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Draft") return { errorCode: "invalid_status", result: null };
  if (!mongoose.Types.ObjectId.isValid(employeeId)) return { errorCode: "not_found", result: null };
  if (!validOverride(override)) return { errorCode: "invalid_override", result: null };
  const current = (run.employees || []).find((l) => String(l.employeeId) === employeeId);
  if (!current) return { errorCode: "not_found", result: null };

  // Keep what HR already entered on this line — editing overtime used to
  // wipe the bonus (and vice versa) because only the field just sent was
  // passed to the recompute.
  const merged: LineOverride = {
    bonus: numOrUndef(override.bonus) ?? (current.bonus || 0),
    arrears: numOrUndef(override.arrears) ?? (current.arrears || 0),
    overtimeHours: numOrUndef(override.overtimeHours) ?? (current.overtimeOverride ?? undefined),
  };
  const newLine = await computeLine(new mongoose.Types.ObjectId(employeeId), run.month || "", scope, merged, { payType: run.payType, deductPast: run.deductPast });
  if (!newLine) return { errorCode: "no_employees", result: null };
  const negative = await negativeNetNames([newLine]);
  if (negative.length) return { errorCode: "negative_net_pay", result: null, negativeEmployees: negative };
  run.employees = (run.employees || []).map((l) => (String(l.employeeId) === employeeId ? newLine : l));
  Object.assign(run, sumTotals(run.employees));
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const submitForApproval = async (id: string, filter: Record<string, unknown>): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Draft") return { errorCode: "invalid_status", result: null };
  run.status = "Pending Approval";
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const approve = async (id: string, filter: Record<string, unknown>, approverId: string): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Pending Approval") return { errorCode: "invalid_status", result: null };
  if (await blockedByMakerChecker(run, run.createdBy, approverId)) return { errorCode: "maker_checker", result: null };
  run.status = "Approved";
  run.approvedBy = new mongoose.Types.ObjectId(approverId);
  run.approvedOn = new Date();
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const reject = async (id: string, filter: Record<string, unknown>, reason?: string): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Pending Approval") return { errorCode: "invalid_status", result: null };
  run.status = "Draft";
  run.notes = reason || run.notes || null;
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const process_ = async (id: string, filter: Record<string, unknown>): Promise<RunResult> => {
  const run = await findRun(id, filter);
  if (!run) return { errorCode: "not_found", result: null };
  if (run.status !== "Approved") return { errorCode: "invalid_status", result: null };
  run.status = "Processing";
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const sumBy = (lines: IPayrollLine[], pick: (l: IPayrollLine) => number): number =>
  Math.round(lines.reduce((s, l) => s + (Number(pick(l)) || 0), 0) * 100) / 100;

/**
 * The run's full accounting (HR audit A1/A2/A4) as ONE balanced entry —
 * previously only `Dr 5000 / Cr 1010 = net` was posted, so tax, PF and loan
 * recoveries never reached the GL:
 *
 *   Dr 5000 Salaries      gross earned (gross - attendance - late deductions)
 *   Dr 5100 PF Expense    employer PF share
 *     Cr 1010 Bank        net pay
 *     Cr 2150 Tax Payable income tax withheld
 *     Cr 2100 PF Payable  employee + employer PF
 *     Cr 1200 Loans Rec.  principal of installments recovered
 *     Cr 4200 Interest    interest of installments recovered
 *     Cr 2160 Deductions  insurance / advance / other withholdings, plus any
 *                         loan withholding no open installment absorbed
 *
 * Debits = gross - attendance + employer PF = credits, by construction of
 * netPay in computeLine.
 */
const buildPayrollJournalLines = (lines: IPayrollLine[], paidInstallments: PaidInstallmentRef[]) => {
  const earned = sumBy(lines, (l) => (l.grossEarnings || 0) - (l.attendanceDeduction || 0) - (l.lateDeduction || 0));
  const pfEmployer = sumBy(lines, (l) => l.pfEmployer || 0);
  const pfEmployee = sumBy(lines, (l) => l.pfEmployee || 0);
  const net = sumBy(lines, (l) => l.netPay || 0);
  const tax = sumBy(lines, (l) => l.incomeTax || 0);
  const otherWithheld = sumBy(lines, (l) => (l.insurance || 0) + (l.advance || 0) + (l.otherDeductions || 0));
  const loanWithheld = sumBy(lines, (l) => l.loanDeduction || 0);
  const principal = Math.round(paidInstallments.reduce((s, p) => s + p.principal, 0) * 100) / 100;
  const interest = Math.round(paidInstallments.reduce((s, p) => s + p.interest, 0) * 100) / 100;
  // Withheld for a loan but no unpaid installment was left to apply it to
  // (e.g. closed by hand after the run was computed) — owed back to the
  // employee, so it is held as a liability rather than dropped.
  const loanUnapplied = Math.max(0, Math.round((loanWithheld - principal - interest) * 100) / 100);
  // An installment bigger than what was withheld (last-installment rounding)
  // — the difference is recognised against salary expense so the entry
  // stays balanced; it is at most a few cents/units.
  const loanOverApplied = Math.max(0, Math.round((principal + interest - loanWithheld) * 100) / 100);

  return [
    { code: "5000", debit: earned + loanOverApplied },
    { code: "5100", debit: pfEmployer },
    { code: "1010", credit: net },
    { code: "2150", credit: tax },
    { code: "2100", credit: pfEmployee + pfEmployer },
    { code: "1200", credit: principal },
    { code: "4200", credit: interest },
    { code: "2160", credit: otherWithheld + loanUnapplied },
    // Half salary paid ahead sits in 1210 until the full run takes it back.
    { code: "1210", debit: sumBy(lines, (l) => l.advanceGiven || 0) },
    { code: "1210", credit: sumBy(lines, (l) => l.advanceRecovered || 0) },
  ];
};

// Principal / interest for the installments a line recorded, read from the
// loan schedule (the split isn't stored on the payroll line).
const refsForInstallments = async (
  items: { loanId?: unknown; installmentNo?: number | null }[]
): Promise<PaidInstallmentRef[]> => {
  const refs: PaidInstallmentRef[] = [];
  for (const item of items) {
    if (!item.loanId || !item.installmentNo) continue;
    const loan = await LoanModel.findById(item.loanId).select("emiSchedule").lean();
    const row = (loan?.emiSchedule || []).find((r) => r.installmentNo === item.installmentNo);
    if (!row) continue;
    refs.push({ loanId: String(item.loanId), installmentNo: item.installmentNo, ...splitInstallment(row) });
  }
  return refs;
};

const markAsPaid = async (id: string, filter: Record<string, unknown>, actorId: string, payEarly = false): Promise<RunResult> => {
  const before = await findRun(id, filter);
  if (!before) return { errorCode: "not_found", result: null };
  if (await blockedByMakerChecker(before, before.createdBy, actorId)) return { errorCode: "maker_checker", result: null };
  // Absences are counted only up to the day the lines were calculated, so a
  // run needs an explicit "pay early" confirmation before the last day of its
  // month (e.g. salary disbursed ahead of a holiday).
  if (!payEarly && before.month && MONTH_RE.test(String(before.month))) {
    const [y, m] = String(before.month).split("-").map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    if (new Date().toISOString().slice(0, 10) < lastDay) {
      throw new Error(`VALIDATION:This month isn't over yet. Payroll for ${before.month} can be paid from ${lastDay} — or confirm "pay early" to disburse before the month ends.`);
    }
  }
  // Another run paid since this one was calculated may have taken the same
  // advance back, or paid a new one.
  if (before.payType !== "half") {
    const scope = { adminId: before.adminId ? String(before.adminId) : null, merchantId: before.merchantId ? String(before.merchantId) : null };
    for (const line of before.employees || []) {
      if (Math.abs((await outstandingAdvance(line.employeeId, scope)) - (line.advanceRecovered || 0)) > 0.005) {
        throw new Error("VALIDATION:Salary advances changed since this run was calculated. Cancel it and create it again.");
      }
    }
  }
  const priorStatus = before.status;
  const now = new Date();
  // Atomic claim — only one concurrent request can move the run to Paid,
  // so the journal/PF/loan side effects below can never run twice.
  const claim = await claimTransition<IPayrollRunModel>(
    PayrollRunModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Processing", "Approved"],
    { status: "Paid", processedOn: now }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const run = claim.doc;

  const tenant = { adminId: run.adminId ? String(run.adminId) : null, merchantId: run.merchantId ? String(run.merchantId) : null };

  // Loan installments are marked paid FIRST so the journal can credit 1200
  // (principal) and 4200 (interest) with what was really settled — the
  // atomic per-installment update means a concurrent manual repayment of
  // the same installment can't also succeed. Reverted if the journal fails.
  const paidInstallments: PaidInstallmentRef[] = [];
  let postedLines: { code: string; debit?: number; credit?: number }[] = [];
  let interestCredits: PayrollInterestCredit[] = [];
  let journalPosted = false;
  try {
    for (const line of run.employees || []) {
      if (!line.employeeId || !line.loanDeduction) continue;
      if (line.loanInstallments?.length) {
        // Exactly the installments this line withheld. One already paid by
        // hand since the run was computed is skipped here — its withholding
        // then lands in 2160 (owed back to the employee), never paid twice.
        const refs = await refsForInstallments(line.loanInstallments);
        paidInstallments.push(...(await payInstallmentsOnExit(refs, now)));
      } else {
        // Lines computed before installments were tracked per line.
        paidInstallments.push(...(await markNextInstallmentsPaidFromPayroll(String(line.employeeId), now, tenant)));
      }
    }
    postedLines = buildPayrollJournalLines(run.employees || [], paidInstallments);
    // PF interest for the employees paid in THIS run (policy frequency:
    // monthly = every run, yearly = December run), in the same journal so a
    // reversal mirrors it.
    const interest = await creditInterestForPayroll(
      (run.payType === "half" ? [] : run.employees || []).filter((l) => l.employeeId).map((l) => String(l.employeeId)),
      run.month || "",
      tenant,
      actorId,
      String(run._id)
    );
    interestCredits = interest.credits;
    if (interest.total > 0) {
      postedLines.push({ code: "5100", debit: interest.total }, { code: "2100", credit: interest.total });
    }
    await postMultiLineJournal({
      tenant,
      createdBy: actorId,
      date: now,
      memo: `Payroll Run ${run.runNumber || ""} (${run.month || ""})`,
      lines: postedLines,
    });
    journalPosted = true;
  } finally {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!journalPosted && !inTransaction()) {
      await revertPayrollInterest(interestCredits);
      await revertPayrollInstallments(paidInstallments);
      await releaseTransition(PayrollRunModel, run._id, { status: priorStatus, processedOn: null });
    }
  }

  run.employees = (run.employees || []).map((l) => ({
    ...l,
    paymentStatus: "Paid" as const,
    paymentDate: now,
    paymentRef: `${run.runNumber || "PAY"}-${String(l.employeeId).slice(-6).toUpperCase()}`,
  }));
  // Kept so the run can later be reversed exactly.
  run.postedJournal = postedLines.map((l) => ({ code: l.code, debit: r2(l.debit || 0), credit: r2(l.credit || 0) }));
  run.loanSettlements = paidInstallments.map((p) => ({ ...p }));
  await run.save();

  // Getting paid IS the PF contribution event — post one per employee so
  // the Employee Detail page's Provident Fund tab actually reflects this
  // run, using the amounts already computed on the line (never a fresh
  // policy-rate calculation).
  for (const line of run.payType === "half" ? [] : run.employees || []) {
    if (!line.employeeId) continue;
    await postContributionFromPayroll(
      String(line.employeeId),
      run.month || "",
      line.basic || 0,
      line.pfEmployee || 0,
      line.pfEmployer || 0,
      line.pfPercentage || 0,
      line.pfEmployerMultiplier ?? 1,
      tenant,
      actorId
    );
  }

  return { errorCode: "success", result: mapDbToDto(run) };
};

/**
 * Undo a Paid run (HR audit Phase 3) — previously the only way out of a
 * mistake was a hand-written journal. Posts the exact mirror of the journal
 * the run posted, takes back the PF contributions it credited and re-opens
 * the loan installments it settled. The month can then be run again.
 * Only runs paid with the stored split journal qualify (older net-only runs
 * have nothing exact to mirror). Refused when an employee has already
 * withdrawn the PF this run credited.
 */
const reverse = async (
  id: string,
  filter: Record<string, unknown>,
  actorId: string,
  reason?: string
): Promise<RunResult> => {
  const before = await findRun(id, filter);
  if (!before) return { errorCode: "not_found", result: null };
  if (before.status !== "Paid") return { errorCode: "invalid_status", result: null };
  if (!before.postedJournal?.length) return { errorCode: "not_reversible", result: null };
  if (await employeesRelyingOnRun(before)) return { errorCode: "settled_exit", result: null };

  const tenant = { adminId: before.adminId ? String(before.adminId) : null, merchantId: before.merchantId ? String(before.merchantId) : null };
  const month = before.month || "";

  // An advance already taken back can't be un-paid underneath that run.
  if (before.payType === "half") {
    for (const line of before.employees || []) {
      if ((await outstandingAdvance(line.employeeId, tenant)) < (line.advanceGiven || 0) - 0.005) {
        return { errorCode: "advance_recovered", result: null };
      }
    }
  }

  // PF this run credited must still be in the accounts.
  const pfRows = await PFContributionModel.find({
    month,
    status: "Payroll",
    adminId: before.adminId,
    merchantId: before.merchantId,
    employeeId: { $in: (before.employees || []).map((l) => l.employeeId) },
  } as any).lean();
  const runInterest = await interestCreditsOfRun(String(before._id));
  const takeBack = new Map<string, number>();
  for (const row of pfRows) takeBack.set(String(row.employeeId), (row.totalContribution || 0));
  for (const c of runInterest) takeBack.set(c.employeeId, (takeBack.get(c.employeeId) || 0) + c.amount);
  for (const [employeeId, amount] of takeBack) {
    const account = await PFAccountModel.findOne({ employeeId, adminId: before.adminId, merchantId: before.merchantId })
      .select("currentBalance")
      .lean();
    if ((account?.currentBalance || 0) < amount - 0.005) return { errorCode: "pf_already_withdrawn", result: null };
  }

  const now = new Date();
  const claim = await claimTransition<IPayrollRunModel>(
    PayrollRunModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Paid"],
    { status: "Reversed", reversedOn: now, reversedBy: new mongoose.Types.ObjectId(actorId), reversalReason: reason || null }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const run = claim.doc;

  try {
    await postReversal({
      tenant,
      createdBy: actorId,
      date: now,
      memo: `Reversal of Payroll Run ${run.runNumber || ""} (${month})${reason ? ` — Reason: ${reason}` : ""}`,
      reversalReason: reason || null,
      lines: (run.postedJournal || []).map((l) => ({ code: l.code || "", debit: l.credit || 0, credit: l.debit || 0 })),
    });
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) await releaseTransition(PayrollRunModel, run._id, { status: "Paid", reversedOn: null, reversedBy: null, reversalReason: null });
    throw err;
  }

  for (const row of pfRows) {
    await PFAccountModel.updateOne(
      { employeeId: row.employeeId, adminId: run.adminId, merchantId: run.merchantId },
      {
        $inc: {
          currentBalance: -(row.totalContribution || 0),
          totalEmployeeContrib: -(row.employeeContribution || 0),
          totalEmployerContrib: -(row.employerContribution || 0),
        },
      }
    );
    await PFContributionModel.deleteOne({ _id: row._id });
  }
  await revertPayrollInterest(runInterest);
  await revertPayrollInstallments(
    (run.loanSettlements || []).map((s) => ({
      loanId: String(s.loanId),
      installmentNo: s.installmentNo || 0,
      principal: s.principal || 0,
      interest: s.interest || 0,
    }))
  );

  run.employees = (run.employees || []).map((l) => ({ ...l, paymentStatus: "Reversed" as const }));
  await run.save();
  return { errorCode: "success", result: mapDbToDto(run) };
};

const cancel = async (id: string, filter: Record<string, unknown>): Promise<RunResult> => {
  const existing = await findRun(id, filter);
  if (!existing) return { errorCode: "not_found", result: null };
  if (await employeesRelyingOnRun(existing)) return { errorCode: "settled_exit", result: null };
  // Atomic so a cancel racing a markAsPaid can never overwrite "Paid" after
  // its journal has already posted.
  const claim = await claimTransition<IPayrollRunModel>(
    PayrollRunModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Draft", "Pending Approval", "Approved", "Processing"],
    { status: "Cancelled" }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  return { errorCode: "success", result: mapDbToDto(claim.doc) };
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const recomputeLineTx = transactional(recomputeLine);
const submitForApprovalTx = transactional(submitForApproval);
const approveTx = transactional(approve);
const rejectTx = transactional(reject);
const processTx = transactional(process_);
const markAsPaidTx = transactional(markAsPaid);
const reverseTx = transactional(reverse);
const cancelTx = transactional(cancel);

export {
  createTx as create,
  recomputeLineTx as recomputeLine,
  submitForApprovalTx as submitForApproval,
  approveTx as approve,
  rejectTx as reject,
  processTx as process,
  markAsPaidTx as markAsPaid,
  reverseTx as reverse,
  cancelTx as cancel,
  getAll,
  getSummary,
  get,
  getByEmployee,
  getAllEmployeesHistory,
  getPeriodReport,
  getPolicyForMonth,
  loadPolicyPicker,
  countAbsence,
  buildPayrollJournalLines,
};
