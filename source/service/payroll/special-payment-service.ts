import { cleanText } from "../../utility/helper/input-guard";
import { inTransaction, transactional } from "../../utility/helper/transaction";
import mongoose from "mongoose";
import { SpecialPaymentModel, ISpecialPaymentModel } from "../../model/payroll/special-payment-model";
import { SpecialPaymentTypeModel } from "../../model/payroll/special-payment-type-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { SalaryModel } from "../../model/salary/salary-model";
import { grossOf, getSalaryForMonth } from "../salary/salary-service";
import { specialPaymentDto } from "../../utility/dtos/payroll/special-payment-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/payroll/special-payment-mapper";
import { TenantScope, toAggregateFilter } from "../../utility/helper/tenant-scope";
import { postMultiLineJournal } from "../finance/journal-service";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { blockedByMakerChecker } from "../account/account-service";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";

export interface SpecialPaymentListOptions {
  search?: string;
  status?: string;
  typeId?: string;
  target?: string;
}

interface CreateSpecialPaymentInput {
  title: string;
  typeId: string;
  target: "all" | "department" | "individual" | "custom";
  departmentId?: string;
  employeeId?: string;
  customEmployeeIds?: string[];
  notes?: string;
  /** Optional salary month (YYYY-MM) the payment is for. */
  period?: string;
}

type SpErrorCode = "success" | "not_found" | "invalid_type" | "no_employees" | "invalid_status" | "maker_checker" | "invalid_period";

interface SpResult {
  errorCode: SpErrorCode;
  result: specialPaymentDto | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const findPayment = async (id: string, filter: Record<string, unknown>): Promise<ISpecialPaymentModel | null> =>
  SpecialPaymentModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });

// basic + the same allowance set Salary tracks, matching how gross pay is
// computed everywhere else this session (Payroll Run does the same sum).
const resolveGross = async (
  employeeId: mongoose.Types.ObjectId,
  scope: TenantScope
): Promise<{ basic: number; gross: number; taxPercent: number }> => {
  // The record in effect TODAY (latest effective_from on/before now; ties
  // broken by newest _id) — sorting on effective_from alone picked an
  // arbitrary record on ties and could pick a not-yet-effective raise.
  const salary = await SalaryModel.findOne({
    employeeId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    effective_from: { $lte: new Date() },
  })
    .sort({ effective_from: -1, _id: -1 })
    .lean();
  return { basic: Number(salary?.basic_salary) || 0, gross: grossOf(salary), taxPercent: Number(salary?.tax_percentage) || 0 };
};

const resolveAmount = (amountMode: string, amountValue: number, basic: number, gross: number): number => {
  if (amountMode === "pct_basic") return r2((basic * amountValue) / 100);
  if (amountMode === "pct_gross") return r2((gross * amountValue) / 100);
  return amountValue;
};

const r2 = (n: number): number => Math.round(n * 100) / 100;
const currentMonth = (): string => new Date().toISOString().slice(0, 7);

/** "" / undefined -> null (no period); a valid, not-future YYYY-MM -> itself; anything else -> "invalid". */
const parsePeriod = (period: unknown): string | null | "invalid" => {
  if (period === undefined || period === null || period === "") return null;
  if (typeof period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return "invalid";
  return period > currentMonth() ? "invalid" : period;
};

/**
 * Salary used for one employee's amount and tax: the given period's salary
 * (days-weighted, as payroll uses it) when a period is set and a salary
 * existed then, else today's salary.
 */
const salaryBasis = async (
  employeeId: mongoose.Types.ObjectId,
  scope: TenantScope,
  period: string | null
): Promise<{ basic: number; gross: number; taxPercent: number }> => {
  if (period) {
    const s = await getSalaryForMonth(employeeId, period, scope);
    if (s.found) return { basic: s.basic, gross: s.gross, taxPercent: s.tax_percentage };
  }
  return resolveGross(employeeId, scope);
};

const create = async (
  data: CreateSpecialPaymentInput,
  scope: TenantScope,
  createdBy: string
): Promise<SpResult> => {
  data.title = cleanText(data.title, "Title", { max: 150, required: true });
  const type = await SpecialPaymentTypeModel.findOne({ _id: data.typeId, ...inTenant(scope) }).lean();
  if (!type) return { errorCode: "invalid_type", result: null };
  const period = parsePeriod(data.period);
  if (period === "invalid") return { errorCode: "invalid_period", result: null };
  const taxMode = type.taxMode === "fixed_pct" || type.taxMode === "salary_pct" ? type.taxMode : "none";

  // Probation employees are already drawing salary and are eligible for
  // special payments too — only genuinely inactive statuses are excluded.
  const eligibleStatus = { $in: ["active", "probation"] };
  let employeeIds: mongoose.Types.ObjectId[] = [];
  if (data.target === "all") {
    const emps = await EmployeeModel.find({ ...inTenant(scope), status: eligibleStatus } as any, { _id: 1 }).lean();
    employeeIds = emps.map((e) => e._id as mongoose.Types.ObjectId);
  } else if (data.target === "department" && data.departmentId) {
    const emps = await EmployeeModel.find(
      { ...inTenant(scope), status: eligibleStatus, departmentId: data.departmentId } as any,
      { _id: 1 }
    ).lean();
    employeeIds = emps.map((e) => e._id as mongoose.Types.ObjectId);
  } else if (data.target === "individual" && data.employeeId) {
    const emps = await EmployeeModel.find({ ...inTenant(scope), status: eligibleStatus, _id: data.employeeId } as any, { _id: 1 }).lean();
    employeeIds = emps.map((e) => e._id as mongoose.Types.ObjectId);
  } else if (data.target === "custom" && data.customEmployeeIds?.length) {
    // Re-queried against the tenant (not trusted verbatim from the request
    // body) — matches the "all"/"department" branches above, which already
    // derive employeeIds from a tenant-scoped query rather than embedding
    // whatever IDs the client sent. Without this, a foreign or nonexistent
    // employeeId got persisted into payment.employees[] as if it were real,
    // silently inflating totalAmount with a phantom line.
    const emps = await EmployeeModel.find(
      { ...inTenant(scope), status: eligibleStatus, _id: { $in: data.customEmployeeIds } } as any,
      { _id: 1 }
    ).lean();
    employeeIds = emps.map((e) => e._id as mongoose.Types.ObjectId);
  }

  if (!employeeIds.length) return { errorCode: "no_employees", result: null };

  const lines = [];
  let totalAmount = 0;
  let totalTax = 0;
  for (const employeeId of employeeIds) {
    const { basic, gross, taxPercent } = await salaryBasis(employeeId, scope, period);
    const amount = resolveAmount(type.amountMode || "fixed", type.amountValue || 0, basic, gross);
    // Tax withheld per the type's rule: a fixed %, or the employee's own
    // Salary tax % (the same % payroll withholds on salary).
    const rate = taxMode === "fixed_pct" ? Number(type.taxPercent) || 0 : taxMode === "salary_pct" ? taxPercent : 0;
    const taxAmount = r2((amount * rate) / 100);
    totalAmount = r2(totalAmount + amount);
    totalTax = r2(totalTax + taxAmount);
    lines.push({ employeeId, amount, taxAmount, netAmount: r2(amount - taxAmount), paymentStatus: "Pending" as const });
  }

  const payment = await SpecialPaymentModel.create({
    title: data.title,
    typeId: data.typeId,
    target: data.target,
    departmentId: data.departmentId || null,
    employeeId: data.employeeId || null,
    customEmployeeIds: data.target === "custom" ? employeeIds : [],
    employees: lines,
    totalAmount,
    totalTax,
    totalNet: r2(totalAmount - totalTax),
    period,
    taxMode,
    taxPercent: taxMode === "fixed_pct" ? Number(type.taxPercent) || 0 : 0,
    status: "Draft",
    notes: data.notes || null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(payment) };
};

const submitForApproval = async (id: string, filter: Record<string, unknown>): Promise<SpResult> => {
  const payment = await findPayment(id, filter);
  if (!payment) return { errorCode: "not_found", result: null };
  if (payment.status !== "Draft") return { errorCode: "invalid_status", result: null };
  payment.status = "Pending Approval";
  await payment.save();
  return { errorCode: "success", result: mapDbToDto(payment) };
};

const approve = async (id: string, filter: Record<string, unknown>, approverId: string): Promise<SpResult> => {
  const payment = await findPayment(id, filter);
  if (!payment) return { errorCode: "not_found", result: null };
  if (payment.status !== "Pending Approval") return { errorCode: "invalid_status", result: null };
  if (await blockedByMakerChecker(payment, payment.createdBy, approverId)) return { errorCode: "maker_checker", result: null };
  payment.status = "Approved";
  payment.approvedBy = new mongoose.Types.ObjectId(approverId);
  payment.approvedOn = new Date();
  await payment.save();
  return { errorCode: "success", result: mapDbToDto(payment) };
};

const reject = async (id: string, filter: Record<string, unknown>, reason?: string): Promise<SpResult> => {
  const payment = await findPayment(id, filter);
  if (!payment) return { errorCode: "not_found", result: null };
  if (payment.status !== "Pending Approval") return { errorCode: "invalid_status", result: null };
  payment.status = "Draft";
  payment.notes = reason || payment.notes || null;
  await payment.save();
  return { errorCode: "success", result: mapDbToDto(payment) };
};

/** Gross / tax / net of a payment (older payments have no tax: net = gross). */
const journalLines = (payment: ISpecialPaymentModel): { code: string; debit?: number; credit?: number }[] => {
  const gross = r2(payment.totalAmount || 0);
  const tax = r2(payment.totalTax || 0);
  return [
    { code: "5000", debit: gross },
    { code: "2150", credit: tax },
    { code: "1010", credit: r2(gross - tax) },
  ];
};

const markPaid = async (id: string, filter: Record<string, unknown>, actorId: string): Promise<SpResult> => {
  const before = await findPayment(id, filter);
  if (!before) return { errorCode: "not_found", result: null };
  if (await blockedByMakerChecker(before, before.createdBy, actorId)) return { errorCode: "maker_checker", result: null };
  // Atomic claim — a double click can no longer post the journal twice.
  const claim = await claimTransition<ISpecialPaymentModel>(
    SpecialPaymentModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Approved"],
    { status: "Paid", paidOn: new Date() }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const payment = claim.doc;

  // Same zero-guard Payroll Run's own markAsPaid already applies (`if
  // (run.totalNet)`) — without it, a zero-amount payment type still posted
  // a degenerate Dr 0 / Cr 0 journal entry.
  if (payment.totalAmount && payment.totalAmount > 0) {
    try {
      // Dr 5000 gross / Cr 2150 tax withheld / Cr 1010 net paid.
      await postMultiLineJournal({
        tenant: { adminId: payment.adminId ? String(payment.adminId) : null, merchantId: payment.merchantId ? String(payment.merchantId) : null },
        createdBy: actorId,
        date: new Date(),
        memo: `Special Payment — ${payment.title || ""}${payment.period ? ` (${payment.period})` : ""}`,
        lines: journalLines(payment),
      });
    } catch (err) {
      // Manual undo only without a transaction (inside one, the rollback undoes it).
      if (!inTransaction()) await releaseTransition(SpecialPaymentModel, payment._id, { status: "Approved", paidOn: null });
      throw err;
    }
  }

  payment.employees = (payment.employees || []).map((e) => ({ ...e, paymentStatus: "Paid" as const }));
  await payment.save();
  return { errorCode: "success", result: mapDbToDto(payment) };
};

/**
 * Undo a Paid special payment: posts the mirror of its journal
 * (Dr 1010 Bank, Dr 2150 Tax / Cr 5000 Salaries) — previously a mistake could only be
 * fixed with a hand-written journal.
 */
const reverse = async (id: string, filter: Record<string, unknown>, actorId: string, reason: string): Promise<SpResult> => {
  const now = new Date();
  const claim = await claimTransition<ISpecialPaymentModel>(
    SpecialPaymentModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Paid"],
    { status: "Reversed", reversedOn: now, reversedBy: new mongoose.Types.ObjectId(actorId), reversalReason: reason }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const payment = claim.doc;
  if (payment.totalAmount && payment.totalAmount > 0) {
    try {
      // Mirror of the payment entry, with the reason on it.
      await postMultiLineJournal({
        tenant: { adminId: payment.adminId ? String(payment.adminId) : null, merchantId: payment.merchantId ? String(payment.merchantId) : null },
        createdBy: actorId,
        date: now,
        memo: `Reversal of Special Payment — ${payment.title || ""} — Reason: ${reason}`,
        lines: journalLines(payment).map((l) => ({ code: l.code, debit: l.credit || 0, credit: l.debit || 0 })),
        reversalReason: reason,
      });
    } catch (err) {
      if (!inTransaction()) {
        await releaseTransition(SpecialPaymentModel, payment._id, { status: "Paid", reversedOn: null, reversedBy: null, reversalReason: null });
      }
      throw err;
    }
  }
  payment.employees = (payment.employees || []).map((e) => ({ ...e, paymentStatus: "Reversed" as const }));
  await payment.save();
  return { errorCode: "success", result: mapDbToDto(payment) };
};

const cancel = async (id: string, filter: Record<string, unknown>): Promise<SpResult> => {
  const claim = await claimTransition<ISpecialPaymentModel>(
    SpecialPaymentModel,
    { _id: id, ...filter, isDeleted: { $ne: true } },
    ["Draft", "Pending Approval", "Approved"],
    { status: "Cancelled" }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  return { errorCode: "success", result: mapDbToDto(claim.doc) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: SpecialPaymentListOptions = {}
): Promise<{ totalCount: number; result: specialPaymentDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...buildSearchCondition(options.search, ["title"]),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status", typeId: "typeId", target: "target" }),
  };
  const data = await SpecialPaymentModel.find(query)
    .populate("typeId", "name icon")
    .populate("departmentId", "name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await SpecialPaymentModel.countDocuments(query);
  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<specialPaymentDto | null> => {
  const data = await findPayment(id, filter);
  return data ? mapDbToDto(data) : null;
};

interface SpecialPaymentSummary {
  totalPaid: number;
  paidCount: number;
  totalPending: number;
  pendingCount: number;
  draftCount: number;
  totalCount: number;
}

// Tenant-wide totals independent of pagination/search — used for the list
// page's stat cards.
const getSummary = async (filter: Record<string, unknown>): Promise<SpecialPaymentSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const aggBase = toAggregateFilter(base);
  const [totalCount, draftCount, paidAgg, pendingAgg] = await Promise.all([
    SpecialPaymentModel.countDocuments(base),
    SpecialPaymentModel.countDocuments({ ...base, status: "Draft" }),
    SpecialPaymentModel.aggregate([
      { $match: { ...aggBase, status: "Paid" } },
      { $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$totalAmount" } } },
    ]),
    SpecialPaymentModel.aggregate([
      { $match: { ...aggBase, status: { $in: ["Approved", "Pending Approval"] } } },
      { $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$totalAmount" } } },
    ]),
  ]);
  const paid = paidAgg[0] || { count: 0, total: 0 };
  const pending = pendingAgg[0] || { count: 0, total: 0 };
  return {
    totalPaid: paid.total || 0,
    paidCount: paid.count || 0,
    totalPending: pending.total || 0,
    pendingCount: pending.count || 0,
    draftCount,
    totalCount,
  };
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const submitForApprovalTx = transactional(submitForApproval);
const approveTx = transactional(approve);
const rejectTx = transactional(reject);
const markPaidTx = transactional(markPaid);
const cancelTx = transactional(cancel);
const reverseTx = transactional(reverse);

export {
  createTx as create,
  submitForApprovalTx as submitForApproval,
  approveTx as approve,
  rejectTx as reject,
  markPaidTx as markPaid,
  cancelTx as cancel,
  reverseTx as reverse,
  getAll,
  getSummary,
  get,
};
