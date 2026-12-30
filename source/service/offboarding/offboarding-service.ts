import { inTransaction, transactional } from "../../utility/helper/transaction";
import mongoose from "mongoose";
import { ExitModel, IExitModel, ClearanceSection, ISettlement } from "../../model/offboarding/exit-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { AssetModel } from "../../model/asset/asset-model";
import { ExpenseModel } from "../../model/expense/expense-model";
import { userModel as UserModel } from "../../model/user/user-model";
import { LoanModel } from "../../model/loan/loan-model";
import { LeaveTypeModel } from "../../model/leave/leave-type-model";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { getPolicyForMonth, loadPolicyPicker, countAbsence } from "../payroll/payroll-run-service";
import { payInstallmentsOnExit, revertPayrollInstallments, splitInstallment, PaidInstallmentRef } from "../loan/loan-service";
import type { PfExitPreview } from "../provident-fund/pf-service";
import { postMultiLineJournal } from "../finance/journal-service";
import { outstandingAdvance } from "../payroll/payroll-run-shared";
import { toCalendarDate, todayCalendarDate } from "../../utility/helper/date-only";
import { lookupActorName } from "../../utility/helper/audit";
import { exitDto } from "../../utility/dtos/offboarding/exit-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/offboarding/exit-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import * as employeeService from "../employee/employee-service";
import * as leaveService from "../leave/leave-service";
import * as pfService from "../provident-fund/pf-service";
import * as salaryService from "../salary/salary-service";
import { buildPersonSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { invalid } from "../../utility/helper/input-guard";

export interface ExitListOptions {
  search?: string;
  status?: string;
  exitType?: string;
  employeeId?: string;
}

interface InitiateExitInput {
  employeeId: string;
  exitType: string;
  reason?: string;
  notes?: string;
  noticePeriodDays?: number;
  resignationDate?: string;
  lastWorkingDay: string;
}

type ExitErrorCode =
  | "success"
  | "invalid_employee"
  | "active_exit_exists"
  | "not_found"
  | "invalid_status"
  | "invalid_amount"
  | "pf_cut_required"
  | "pf_cut_exceeds"
  | "clearance_locked"
  | "assets_assigned"
  | "finance_pending"
  | "before_last_working_day";

interface ExitResult {
  errorCode: ExitErrorCode;
  result: exitDto | null;
}

const EXIT_TYPE_TO_STATUS: Record<string, string> = {
  Resignation: "resigned",
  Retirement: "retired",
  Termination: "terminated",
  Absconding: "absconding",
  "Contract End": "contract_ended",
};

const DAY_MS = 86400000;
const CLEARANCE_STATUSES = ["Pending", "Cleared"];

const checkText = (value: unknown, label: string, max: number): void => {
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string") invalid(`${label} must be text.`);
  if (String(value).length > max) invalid(`${label} can be at most ${max} characters.`);
};

const parseDay = (value: unknown, label: string): Date => {
  const d = toCalendarDate(value as string);
  if (Number.isNaN(d.getTime())) invalid(`${label} is not a valid date.`);
  return d;
};

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

// DTO plus display names for who cleared each clearance section (stored as
// account/user ids — the detail page would otherwise show raw ObjectIds).
const toDto = async (exit: IExitModel): Promise<exitDto> => {
  const dto = mapDbToDto(exit);
  const clearance = (dto.clearance || {}) as Record<string, Record<string, unknown> | undefined>;
  const sections: Record<string, unknown> = {};
  // Sequential: runs at the end of write paths, inside a transaction, which
  // cannot run operations in parallel.
  for (const [key, item] of Object.entries(clearance)) {
    await (async () => {
      if (!item) return;
      const plain = typeof (item as { toObject?: () => unknown }).toObject === "function"
        ? ((item as { toObject: () => Record<string, unknown> }).toObject())
        : { ...item };
      const by = plain.clearedBy ? String(plain.clearedBy) : null;
      sections[key] = { ...plain, clearedByName: by ? await lookupActorName(by) : null };
    })();
  }
  return { ...dto, clearance: dto.clearance ? (sections as exitDto["clearance"]) : dto.clearance };
};

const findExit = async (id: string, filter: Record<string, unknown>): Promise<IExitModel | null> =>
  ExitModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });

const getActiveForEmployee = async (employeeId: string, filter: Record<string, unknown>): Promise<exitDto | null> => {
  const data = await ExitModel.findOne({
    employeeId,
    ...filter,
    isDeleted: { $ne: true },
    status: { $nin: ["Cancelled", "Completed"] },
  }).lean();
  return data ? toDto(data) : null;
};

const initiateExit = async (
  data: InitiateExitInput,
  scope: TenantScope,
  createdBy: string
): Promise<ExitResult> => {
  const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
  if (!employee) return { errorCode: "invalid_employee", result: null };
  if (!["active", "probation"].includes(String(employee.status))) {
    invalid("This employee has already left — an exit can only be started for a current employee.");
  }

  const today = todayCalendarDate();
  const lwd = parseDay(data.lastWorkingDay, "Last working day");
  const joined = employee.joining_date ? toCalendarDate(employee.joining_date) : null;
  if (joined && lwd < joined) invalid("Last working day cannot be before the joining date.");
  if (lwd.getTime() < today.getTime() - 365 * DAY_MS) invalid("Last working day cannot be more than a year in the past.");
  if (lwd.getTime() > today.getTime() + 365 * DAY_MS) invalid("Last working day must be within a year from today.");
  if (data.resignationDate) {
    const rd = parseDay(data.resignationDate, "Resignation date");
    if (joined && rd < joined) invalid("Resignation date cannot be before the joining date.");
    if (rd > lwd) invalid("Resignation date cannot be after the last working day.");
  }
  if (data.noticePeriodDays !== undefined && data.noticePeriodDays !== null && String(data.noticePeriodDays) !== "") {
    const n = Number(data.noticePeriodDays);
    if (!Number.isInteger(n) || n < 0 || n > 365) invalid("Notice period must be a whole number of days between 0 and 365.");
  }
  checkText(data.reason, "Reason", 1000);
  checkText(data.notes, "Notes", 1000);

  const active = await getActiveForEmployee(data.employeeId, inTenant(scope));
  if (active) return { errorCode: "active_exit_exists", result: null };

  const exit = await ExitModel.create({
    employeeId: data.employeeId,
    exitType: data.exitType,
    reason: data.reason || null,
    notes: data.notes || null,
    noticePeriodDays: Number(data.noticePeriodDays) || 0,
    resignationDate: data.resignationDate ? new Date(data.resignationDate) : null,
    lastWorkingDay: new Date(data.lastWorkingDay),
    status: "Notice Period",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return { errorCode: "success", result: await toDto(exit) };
};

const CLEARANCE_SECTIONS: ClearanceSection[] = ["assets", "finance", "it", "manager"];

const updateClearanceItem = async (
  id: string,
  section: ClearanceSection,
  data: { status: string; notes?: string },
  filter: Record<string, unknown>,
  approverId: string
): Promise<ExitResult> => {
  if (!CLEARANCE_SECTIONS.includes(section)) invalid("Unknown clearance section.");
  if (!CLEARANCE_STATUSES.includes(String(data.status))) invalid('Clearance status must be "Pending" or "Cleared".');
  checkText(data.notes, "Notes", 1000);
  const exit = await findExit(id, filter);
  if (!exit) return { errorCode: "not_found", result: null };
  // Clearance is frozen once the exit reached Settlement (or finished):
  // un-clearing then would leave a settlement built on a clearance that no
  // longer holds (HR audit 11.1).
  if (!["Notice Period", "Clearance"].includes(String(exit.status))) {
    return { errorCode: "clearance_locked", result: null };
  }

  const cleared = data.status === "Cleared";
  if (cleared && section === "assets") {
    // Company assets still assigned to the employee must come back first.
    const assigned = await AssetModel.exists({
      assignedToId: exit.employeeId,
      adminId: exit.adminId,
      merchantId: exit.merchantId,
      status: { $nin: ["Disposed", "Voided"] },
      isDeleted: { $ne: true },
    });
    if (assigned) return { errorCode: "assets_assigned", result: null };
  }
  if (cleared && section === "finance") {
    // Loans still in the approval pipeline / not yet disbursed, or expense
    // claims awaiting a decision, must be closed out first. (Running loans
    // are recovered from the final settlement itself.)
    const tenant = { adminId: exit.adminId, merchantId: exit.merchantId };
    const pendingLoan = await LoanModel.exists({
      employeeId: exit.employeeId,
      ...tenant,
      status: { $in: ["Pending Manager", "Pending HR", "Pending", "Approved"] },
      isDeleted: { $ne: true },
    });
    const pendingExpense = await ExpenseModel.exists({
      employeeId: exit.employeeId,
      ...tenant,
      approvalStatus: { $in: ["Pending Manager", "Pending HR"] },
      isDeleted: { $ne: true },
    });
    if (pendingLoan || pendingExpense) return { errorCode: "finance_pending", result: null };
  }
  if (!exit.clearance) exit.clearance = {};
  exit.clearance[section] = {
    status: data.status as "Pending" | "Cleared",
    clearedBy: cleared ? new mongoose.Types.ObjectId(approverId) : null,
    clearedOn: cleared ? new Date() : null,
    notes: data.notes || null,
  };
  exit.markModified("clearance");

  const allCleared = CLEARANCE_SECTIONS.every((s) => exit.clearance?.[s]?.status === "Cleared");
  if (exit.status === "Notice Period" || exit.status === "Clearance") {
    exit.status = allCleared ? "Settlement" : "Clearance";
  }

  await exit.save();
  return { errorCode: "success", result: await toDto(exit) };
};

const saveExitInterview = async (
  id: string,
  data: { reasonCategory?: string; wouldRehire?: boolean; comments?: string },
  filter: Record<string, unknown>,
  submittedBy: string
): Promise<ExitResult> => {
  checkText(data.reasonCategory, "Reason category", 100);
  checkText(data.comments, "Comments", 2000);
  if (data.wouldRehire !== undefined && data.wouldRehire !== null && typeof data.wouldRehire !== "boolean") {
    invalid("Would rehire must be yes or no.");
  }
  const exit = await findExit(id, filter);
  if (!exit) return { errorCode: "not_found", result: null };
  if (exit.status === "Cancelled") return { errorCode: "invalid_status", result: null };

  exit.exitInterview = {
    reasonCategory: data.reasonCategory || null,
    wouldRehire: data.wouldRehire ?? null,
    comments: data.comments || null,
    submittedBy: new mongoose.Types.ObjectId(submittedBy),
    submittedOn: new Date(),
  };
  exit.markModified("exitInterview");
  await exit.save();
  return { errorCode: "success", result: await toDto(exit) };
};

/**
 * Live full & final settlement preview, sourced entirely from real data
 * already owned by other modules — Salary (basic pay), Leave (encashable
 * balance across all active leave types), Loan (outstanding EMI balance),
 * and Provident Fund (current balance). Not persisted until processed.
 */
const r2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

interface SettlementPlan {
  settlement: ISettlement;
  installments: PaidInstallmentRef[];
  pf: PfExitPreview & { vestingForfeited: number; noticeDeducted: number };
}

/**
 * Full & final settlement (HR audit A9). Previously: basic-only daily rate,
 * pending salary = day-of-month even when that month's payroll had already
 * paid it (double salary), every leave type encashed, the whole PF balance
 * paid regardless of vesting, and a loan deducted from the net but left
 * Ongoing with 1200 never cleared.
 *
 * Now:
 *  - daily rate = the month's GROSS / the attendance policy's salary days;
 *  - pending salary is 0 when a payroll run for the exit month already
 *    includes the employee;
 *  - only PAID leave types are encashed;
 *  - PF pays the vested amount, the unvested employer share is forfeited;
 *  - unpaid loan installments are recovered from the dues (oldest first,
 *    only as far as the dues cover them) and actually closed; anything the
 *    dues can't cover stays open on the loan as loanUnrecovered.
 */
const buildSettlement = async (exit: IExitModel, scope: TenantScope): Promise<SettlementPlan> => {
  const employeeId = String(exit.employeeId);
  const lastWorkingDay = toCalendarDate(exit.lastWorkingDay || new Date());
  const month = lastWorkingDay.toISOString().slice(0, 7);

  const salary = await salaryService.getSalaryForMonth(employeeId, month, { adminId: scope.adminId, merchantId: scope.merchantId });
  const member = await EmployeeModel.findOne({ _id: exit.employeeId, ...inTenant(scope) }).select("attendanceGroupId").lean();
  const policy = await getPolicyForMonth(month, scope, member?.attendanceGroupId);
  const salaryDays = policy?.salaryCalculationDays || 30;
  const dailyRate = salaryDays ? salary.gross / salaryDays : 0;

  const payrollAlreadyRun = Boolean(
    await PayrollRunModel.exists({
      month,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
      isDeleted: { $ne: true },
      status: { $nin: ["Cancelled", "Reversed"] },
      payType: { $ne: "half" },
      "employees.employeeId": exit.employeeId,
    })
  );
  // Pending salary counts from the joining date when the person joined in
  // the exit month (it used to always count from the 1st), and deducts that
  // window's absences / unpaid leave the same way payroll does.
  let pendingSalaryDays = 0;
  let pendingSalaryAmount = 0;
  if (!payrollAlreadyRun) {
    const employee = await EmployeeModel.findOne({ _id: exit.employeeId, ...inTenant(scope) }).lean();
    const monthStart = new Date(Date.UTC(lastWorkingDay.getUTCFullYear(), lastWorkingDay.getUTCMonth(), 1));
    const joined = employee?.joining_date ? toCalendarDate(employee.joining_date) : null;
    const from = joined && joined > monthStart ? joined : monthStart;
    if (from <= lastWorkingDay) {
      pendingSalaryDays = Math.round((lastWorkingDay.getTime() - from.getTime()) / 86400000) + 1;
      const policyOn = await loadPolicyPicker(lastWorkingDay, scope, employee);
      const absence = employee
        ? // Future days (a preview during notice) can't be absent yet.
          await countAbsence(employee, exit.employeeId, from, lastWorkingDay < todayCalendarDate() ? lastWorkingDay : todayCalendarDate(), scope, policyOn)
        : { deductionFactor: 0 };
      pendingSalaryAmount = r2(Math.max(0, dailyRate * pendingSalaryDays - absence.deductionFactor * salary.gross));
    }
  }

  const paidTypeIds = new Set(
    (await LeaveTypeModel.find({ ...inTenant(scope), paid: { $ne: false }, encashable: { $ne: false } }).select("_id").lean()).map((t) => String(t._id))
  );
  const balances = await leaveService.getBalancesForEmployee(employeeId, scope);
  const encashableDays = balances
    .filter((b) => paidTypeIds.has(String(b.leaveTypeId)))
    .reduce((sum, b) => sum + Math.max(0, b.remaining), 0);
  const leaveEncashmentAmount = r2(dailyRate * encashableDays);

  const pfBase = await pfService.previewExitPayout(employeeId, lastWorkingDay, scope);
  // Notice period not served (HR marked it): PF is forfeited — the whole
  // payable balance by default, or exactly what the admin decided (0 = pay
  // it anyway). Booked to 4300 PF Forfeiture Income; the vesting forfeit
  // stays a reversal of PF expense (5100).
  const payable = pfBase.vestedPayout;
  const pfNoticeDeducted =
    exit.noticeServed === false
      ? r2(Math.min(payable, Math.max(0, exit.pfNoticeDeduction ?? payable)))
      : 0;
  const pf = {
    ...pfBase,
    vestedPayout: r2(payable - pfNoticeDeducted),
    forfeited: r2(pfBase.forfeited + pfNoticeDeducted),
    vestingForfeited: pfBase.forfeited,
    noticeDeducted: pfNoticeDeducted,
  };

  const grossSettlement = r2(pendingSalaryAmount + leaveEncashmentAmount + pf.vestedPayout);

  // A half salary not yet taken back comes out of the settlement first.
  const advanceRecovered = Math.min(grossSettlement, await outstandingAdvance(exit.employeeId, scope));

  const loans = await LoanModel.find({ employeeId, ...inTenant(scope), status: "Ongoing" }).sort({ _id: 1 }).lean();
  const unpaid: PaidInstallmentRef[] = [];
  for (const loan of loans) {
    for (const row of (loan.emiSchedule || []).filter((i) => !i.paid).sort((a, b) => (a.installmentNo || 0) - (b.installmentNo || 0))) {
      unpaid.push({ loanId: String(loan._id), installmentNo: row.installmentNo as number, ...splitInstallment(row) });
    }
  }
  const loanOutstanding = r2(unpaid.reduce((s, i) => s + i.principal + i.interest, 0));
  const installments: PaidInstallmentRef[] = [];
  let loanRecovered = 0;
  for (const inst of unpaid) {
    const amount = r2(inst.principal + inst.interest);
    if (r2(loanRecovered + amount) > grossSettlement - advanceRecovered) break;
    loanRecovered = r2(loanRecovered + amount);
    installments.push(inst);
  }

  return {
    installments,
    pf,
    settlement: {
      basic: salary.basic,
      dailyRate: r2(dailyRate),
      pendingSalaryDays,
      pendingSalaryAmount,
      encashableDays,
      leaveEncashmentAmount,
      loanOutstanding,
      loanRecovered,
      loanUnrecovered: r2(loanOutstanding - loanRecovered),
      pfBalance: pf.balance,
      pfExitInterest: pf.exitInterest,
      pfVested: pf.vested,
      pfPayout: pf.vestedPayout,
      pfForfeited: pf.forfeited,
      pfNoticeDeducted,
      payrollAlreadyRun,
      grossSettlement,
      advanceRecovered,
      netSettlement: r2(grossSettlement - advanceRecovered - loanRecovered),
      status: "Preview",
      processedOn: null,
    },
  };
};

const computeSettlement = async (
  id: string,
  filter: Record<string, unknown>,
  scope: TenantScope
): Promise<{ errorCode: ExitErrorCode; result: ISettlement | null }> => {
  const exit = await findExit(id, filter);
  if (!exit) return { errorCode: "not_found", result: null };
  const { settlement } = await buildSettlement(exit, scope);
  return { errorCode: "success", result: settlement };
};

/**
 * Persists the settlement and settles everything in it as ONE journal:
 *   Dr 5000 Salaries       pending salary + leave encashment
 *   Dr 2100 PF Payable     the whole PF balance leaving the fund
 *   Dr 5100 PF Expense     pro-rata exit interest (PF policy "prorata")
 *     Cr 5100 PF Expense   unvested employer share forfeited back
 *     Cr 4300 PF Forfeit   PF cut because the notice period wasn't served
 *     Cr 1200 Loans Rec.   principal recovered
 *     Cr 4200 Interest     interest recovered
 *     Cr 1010 Bank         net paid to the employee
 * PF sub-ledger and loan installments are updated first and undone if the
 * journal fails. Then the Employee's status follows the exit type.
 */
const markSettlementProcessed = async (
  id: string,
  filter: Record<string, unknown>,
  scope: TenantScope,
  actorId: string
): Promise<ExitResult> => {
  const before = await findExit(id, filter);
  if (!before) return { errorCode: "not_found", result: null };
  if (before.status !== "Settlement") return { errorCode: "invalid_status", result: null };
  // The final settlement closes the employment — it can't run while the
  // employee is still serving notice (Last Working Day still in the future).
  if (before.lastWorkingDay && toCalendarDate(before.lastWorkingDay) > todayCalendarDate()) {
    return { errorCode: "before_last_working_day", result: null };
  }

  const plan = await buildSettlement(before, scope);
  const s = plan.settlement;

  // Atomic claim (Settlement -> Completed) BEFORE any money moves, so a
  // double click can't settle twice.
  const now = new Date();
  const claim = await claimTransition<IExitModel>(
    ExitModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Settlement"],
    { status: "Completed", settlement: { ...s, status: "Processed", processedOn: now } }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const exit = claim.doc;
  const employeeId = String(exit.employeeId);

  let pfRevert: () => Promise<void> = async () => undefined;
  let paidInstallments: PaidInstallmentRef[] = [];
  let posted = false;
  try {
    const pfApplied = await pfService.applyExitPayout(
      employeeId,
      plan.pf,
      `Full & final settlement — ${exit.exitType}`,
      scope,
      actorId
    );
    if (!pfApplied.ok) {
      // PF balance moved since the preview (a contribution/withdrawal landed
      // in between) — let the user re-run on fresh numbers.
      throw new Error("PF balance changed while processing the settlement — please try again.");
    }
    pfRevert = pfApplied.revert;

    paidInstallments = await payInstallmentsOnExit(plan.installments, now);
    if (paidInstallments.length !== plan.installments.length) {
      throw new Error("A loan installment was paid while processing the settlement — please try again.");
    }
    const principal = r2(paidInstallments.reduce((sum, i) => sum + i.principal, 0));
    const interest = r2(paidInstallments.reduce((sum, i) => sum + i.interest, 0));

    await postMultiLineJournal({
      tenant: scope,
      createdBy: actorId,
      date: now,
      memo: `Final Settlement — ${exit.exitType || "Exit"}`,
      lines: [
        { code: "5000", debit: (s.pendingSalaryAmount || 0) + (s.leaveEncashmentAmount || 0) },
        { code: "2100", debit: plan.pf.balance },
        // Pro-rata PF interest paid on exit (policy) — an employer cost.
        { code: "5100", debit: plan.pf.exitInterest || 0 },
        { code: "5100", credit: plan.pf.vestingForfeited },
        { code: "4300", credit: plan.pf.noticeDeducted },
        { code: "1200", credit: principal },
        { code: "4200", credit: interest },
        { code: "1210", credit: s.advanceRecovered || 0 },
        { code: "1010", credit: s.netSettlement || 0 },
      ],
    });
    posted = true;
  } finally {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!posted && !inTransaction()) {
      await revertPayrollInstallments(paidInstallments);
      await pfRevert();
      await releaseTransition(ExitModel, exit._id, { status: "Settlement", settlement: before.settlement || null });
    }
  }

  await employeeService.update(
    employeeId,
    { status: (EXIT_TYPE_TO_STATUS[exit.exitType || ""] || "resigned") as any },
    filter,
    scope,
    { fromOffboarding: true }
  );
  // The leaver's login stops working, their team moves up to their manager,
  // and they stop being any department's HOD (HR audit 11.3).
  await UserModel.updateMany(
    { employeeId: exit.employeeId, adminId: exit.adminId, merchantId: exit.merchantId },
    { $set: { status: "inactive" } }
  );
  const leaver = await EmployeeModel.findById(exit.employeeId).select("managerEmployeeId").lean();
  await employeeService.reassignReports(
    employeeId,
    leaver?.managerEmployeeId ? String(leaver.managerEmployeeId) : null,
    { adminId: exit.adminId, merchantId: exit.merchantId }
  );

  return { errorCode: "success", result: await toDto(exit) };
};

/**
 * HR marks whether the notice period was served, and — when it wasn't —
 * how much PF to cut (admin's call: the whole balance, part of it, or 0).
 * The amount is required when the notice wasn't served and can't exceed the
 * PF actually payable (balance after any vesting forfeit). Only until the
 * settlement is processed.
 */
const setNoticeDecision = async (
  id: string,
  filter: Record<string, unknown>,
  data: { noticeServed?: boolean; pfDeduction?: number | null; note?: string },
  actorId: string
): Promise<ExitResult> => {
  checkText(data.note, "Note", 1000);
  const exit = await findExit(id, filter);
  if (!exit) return { errorCode: "not_found", result: null };
  if (exit.status === "Completed" || exit.status === "Cancelled") return { errorCode: "invalid_status", result: null };
  const served = data.noticeServed !== false;
  let deduction: number | null = null;
  if (!served) {
    if (data.pfDeduction === undefined || data.pfDeduction === null || String(data.pfDeduction).trim() === "") {
      return { errorCode: "pf_cut_required", result: null };
    }
    deduction = Number(data.pfDeduction);
    if (!Number.isFinite(deduction) || deduction < 0) return { errorCode: "invalid_amount", result: null };
    const scope = {
      adminId: exit.adminId ? String(exit.adminId) : null,
      merchantId: exit.merchantId ? String(exit.merchantId) : null,
    };
    const pf = await pfService.previewExitPayout(
      String(exit.employeeId),
      toCalendarDate(exit.lastWorkingDay || new Date()),
      scope as TenantScope
    );
    if (deduction > pf.vestedPayout + 0.005) return { errorCode: "pf_cut_exceeds", result: null };
  }
  exit.noticeServed = served;
  exit.pfNoticeDeduction = served ? null : deduction;
  exit.noticeNote = data.note || null;
  exit.noticeMarkedBy = new mongoose.Types.ObjectId(actorId);
  exit.noticeMarkedOn = new Date();
  await exit.save();
  return { errorCode: "success", result: await toDto(exit) };
};

const cancelExit = async (id: string, filter: Record<string, unknown>): Promise<ExitResult> => {
  // Atomic so cancelling can't overwrite a settlement processed concurrently.
  const claim = await claimTransition<IExitModel>(
    ExitModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Notice Period", "Clearance", "Settlement"],
    { status: "Cancelled" }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  return { errorCode: "success", result: await toDto(claim.doc) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: ExitListOptions = {}
): Promise<{ totalCount: number; result: exitDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      exitType: "exitType",
      employeeId: "employeeId",
    }),
  };

  if (options.search) {
    const matches = await EmployeeModel.find(
      { ...filter, ...buildPersonSearchCondition(options.search, ["first_name", "last_name", "employeeCode"]) },
      "_id"
    ).lean();
    query.employeeId = { $in: matches.map((e) => e._id) };
  }

  const data = await ExitModel.find(query)
    .populate({
      path: "employeeId",
      select: "first_name last_name employeeCode departmentId designationId",
      populate: [
        { path: "departmentId", select: "name" },
        { path: "designationId", select: "title" },
      ],
    })
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await ExitModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

interface ExitSummary {
  total: number;
  noticePeriod: number;
  clearance: number;
  settlement: number;
  completed: number;
}

// Tenant-wide totals independent of pagination/search — used for the list
// page's stat tiles.
const getSummary = async (filter: Record<string, unknown>): Promise<ExitSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const [total, noticePeriod, clearance, settlement, completed] = await Promise.all([
    ExitModel.countDocuments(base),
    ExitModel.countDocuments({ ...base, status: "Notice Period" }),
    ExitModel.countDocuments({ ...base, status: "Clearance" }),
    ExitModel.countDocuments({ ...base, status: "Settlement" }),
    ExitModel.countDocuments({ ...base, status: "Completed" }),
  ]);
  return { total, noticePeriod, clearance, settlement, completed };
};

const EMPLOYEE_POPULATE = {
  path: "employeeId",
  select: "first_name last_name employeeCode departmentId designationId",
  populate: [
    { path: "departmentId", select: "name" },
    { path: "designationId", select: "title" },
  ],
};

const get = async (id: string, filter: Record<string, unknown>): Promise<exitDto | null> => {
  // The detail page shows the employee's name/code/department/designation —
  // the mapper only has them when the employee is populated.
  const data = await ExitModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } })
    .populate(EMPLOYEE_POPULATE)
    .lean();
  return data ? toDto(data as unknown as IExitModel) : null;
};

const getByEmployee = async (employeeId: string, filter: Record<string, unknown>): Promise<exitDto[]> => {
  const data = await ExitModel.find({ employeeId, ...filter, isDeleted: { $ne: true } }).sort({ _id: -1 }).lean();
  return mapDbListToDtoList(data);
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const initiateExitTx = transactional(initiateExit);
const updateClearanceItemTx = transactional(updateClearanceItem);
const saveExitInterviewTx = transactional(saveExitInterview);
const computeSettlementTx = transactional(computeSettlement);
const markSettlementProcessedTx = transactional(markSettlementProcessed);
const setNoticeDecisionTx = transactional(setNoticeDecision);
const cancelExitTx = transactional(cancelExit);

export {
  initiateExitTx as initiateExit,
  updateClearanceItemTx as updateClearanceItem,
  saveExitInterviewTx as saveExitInterview,
  computeSettlementTx as computeSettlement,
  markSettlementProcessedTx as markSettlementProcessed,
  setNoticeDecisionTx as setNoticeDecision,
  cancelExitTx as cancelExit,
  getActiveForEmployee,
  getAll,
  getSummary,
  get,
  getByEmployee,
};
