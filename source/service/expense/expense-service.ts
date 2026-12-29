import { notBeforeYear2000, cleanText, positiveMoney, invalid } from "../../utility/helper/input-guard";
import { inTransaction, transactional } from "../../utility/helper/transaction";
import { toCalendarDate, todayCalendarDate } from "../../utility/helper/date-only";
import { nextCode } from "../../utility/helper/sequence";
import mongoose from "mongoose";
import { ExpenseModel, IExpenseModel } from "../../model/expense/expense-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { expenseDto } from "../../utility/dtos/expense/expense-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/expense/expense-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { postAutoJournal } from "../finance/journal-service";
import { EXPENSE_TYPE_ACCOUNT_CODE, DEFAULT_EXPENSE_ACCOUNT_CODE } from "../../utility/helper/default-chart-of-accounts";
import { buildExactFilters, buildEmployeeOwnedSearch } from "../../utility/helper/list-query";
import { getTenantCurrency } from "../account/account-service";
import { lookupActorName } from "../../utility/helper/audit";

export interface ExpenseListOptions {
  search?: string;
  approvalStatus?: string;
  expenseType?: string;
  employeeId?: string;
  paymentStatus?: string;
}

interface CreateExpenseInput {
  employeeId: string;
  expenseType: string;
  expenseDate: string | Date;
  amount: number;
  paymentMethod?: string;
  description?: string;
  receiptUrl?: string;
  notes?: string;
  appliedVia: "employee" | "hr";
}

type ExpenseErrorCode =
  | "success"
  | "not_found"
  | "invalid_employee"
  | "invalid_status"
  | "invalid_amount"
  | "invalid_type"
  | "future_date"
  | "already_reimbursed";

// Must match the frontend's EXPENSE_TYPE_IDS (global/constant.js) — the list
// filters and labels only know these keys, so anything else is unfindable.
export const EXPENSE_TYPE_IDS = [
  "travel_transportation", "office_supplies", "meals_refreshments", "equipment_machinery",
  "miscellaneous_operational", "client_entertainment", "travel_lodging", "mobile_internet_allowance",
  "marketing_promotion", "gifts_incentives", "training_certification", "hardware_purchase",
  "software_licenses", "cloud_hosting", "bank_charges", "accounting_software", "travel_audit_finance",
  "communication_costs", "travel_client_visits", "training_workshops",
];

interface ExpenseResult {
  errorCode: ExpenseErrorCode;
  result: expenseDto | null;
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

const generateExpenseNumber = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: ExpenseModel, field: "expenseNumber", prefix: "EXP-", pad: 4, scope });

const findExpense = async (id: string, filter: Record<string, unknown>): Promise<IExpenseModel | null> => {
  return ExpenseModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });
};

const tenantOfExpense = (expense: IExpenseModel): TenantScope => ({
  adminId: expense.adminId ? String(expense.adminId) : null,
  merchantId: expense.merchantId ? String(expense.merchantId) : null,
});

const apply = async (data: CreateExpenseInput, scope: TenantScope, createdBy: string): Promise<ExpenseResult> => {
  if (!(await employeeExists(data.employeeId, scope))) {
    return { errorCode: "invalid_employee", result: null };
  }
  if (!(data.amount > 0)) {
    return { errorCode: "invalid_amount", result: null };
  }
  positiveMoney(data.amount, "Amount"); // also caps at 999,999,999
  if (data.paymentMethod && !["Cash", "Bank", "Card", "Online"].includes(data.paymentMethod)) invalid("Payment method must be Cash, Bank, Card or Online.");
  if (!EXPENSE_TYPE_IDS.includes(String(data.expenseType))) {
    return { errorCode: "invalid_type", result: null };
  }
  if (data.expenseDate) notBeforeYear2000(data.expenseDate instanceof Date ? data.expenseDate.toISOString() : data.expenseDate, "Expense date");
  data.description = cleanText(data.description, "Description", { max: 500 });
  data.notes = cleanText(data.notes, "Notes", { max: 1000 });
  if (data.expenseDate && toCalendarDate(data.expenseDate) > todayCalendarDate()) {
    return { errorCode: "future_date", result: null };
  }

  const expenseNumber = await generateExpenseNumber(scope);
  // No manager on file -> the manager step can never be taken by anyone
  // legitimate, so a self-service request goes straight to HR instead of
  // sitting in "Pending Manager" forever.
  const applicant = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).select("managerEmployeeId").lean();
  const hasManager = Boolean(applicant?.managerEmployeeId);
  const isSelfService = data.appliedVia === "employee";
  const approvalStatus = isSelfService ? (hasManager ? "Pending Manager" : "Pending HR") : "Approved";
  const managerApproval = isSelfService && hasManager ? { status: "Pending" as const } : { status: "Skipped" as const };

  const currency = await getTenantCurrency(scope);
  const expense = await ExpenseModel.create({
    expenseNumber,
    employeeId: data.employeeId,
    expenseType: data.expenseType,
    expenseDate: data.expenseDate,
    amount: data.amount,
    currency,
    paymentMethod: data.paymentMethod || "Bank",
    description: data.description || null,
    receiptUrl: data.receiptUrl || null,
    notes: data.notes || null,
    appliedVia: data.appliedVia,
    managerApproval,
    approvalStatus,
    paymentStatus: "Pending",
    approvalHistory: [
      {
        status: approvalStatus,
        date: new Date(),
        by: new mongoose.Types.ObjectId(createdBy),
        comments: isSelfService
          ? hasManager
            ? "Submitted, awaiting manager approval."
            : "Submitted — employee has no manager, awaiting HR approval."
          : "Created by HR — auto-approved.",
      },
    ],
    paymentHistory: [],
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return { errorCode: "success", result: mapDbToDto(expense) };
};

const managerApprove = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<ExpenseResult> => {
  const expense = await findExpense(id, filter);
  if (!expense) return { errorCode: "not_found", result: null };
  if (expense.approvalStatus !== "Pending Manager") return { errorCode: "invalid_status", result: null };

  expense.managerApproval = {
    status: "Approved",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  expense.approvalStatus = "Pending HR";
  expense.approvalHistory = [
    ...(expense.approvalHistory || []),
    { status: "Pending HR", date: new Date(), by: new mongoose.Types.ObjectId(approverId), comments: comments || null },
  ];
  await expense.save();
  return { errorCode: "success", result: mapDbToDto(expense) };
};

const managerReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<ExpenseResult> => {
  const expense = await findExpense(id, filter);
  if (!expense) return { errorCode: "not_found", result: null };
  if (expense.approvalStatus !== "Pending Manager") return { errorCode: "invalid_status", result: null };

  expense.managerApproval = {
    status: "Rejected",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  expense.approvalStatus = "Rejected";
  expense.approvalHistory = [
    ...(expense.approvalHistory || []),
    { status: "Rejected", date: new Date(), by: new mongoose.Types.ObjectId(approverId), comments: comments || null },
  ];
  await expense.save();
  return { errorCode: "success", result: mapDbToDto(expense) };
};

const hrApprove = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<ExpenseResult> => {
  const expense = await findExpense(id, filter);
  if (!expense) return { errorCode: "not_found", result: null };
  if (expense.approvalStatus !== "Pending HR") return { errorCode: "invalid_status", result: null };

  expense.approvalStatus = "Approved";
  expense.approvalHistory = [
    ...(expense.approvalHistory || []),
    { status: "Approved", date: new Date(), by: new mongoose.Types.ObjectId(approverId), comments: comments || null },
  ];
  await expense.save();
  return { errorCode: "success", result: mapDbToDto(expense) };
};

const hrReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<ExpenseResult> => {
  const expense = await findExpense(id, filter);
  if (!expense) return { errorCode: "not_found", result: null };
  if (expense.approvalStatus !== "Pending HR") return { errorCode: "invalid_status", result: null };

  expense.approvalStatus = "Rejected";
  expense.approvalHistory = [
    ...(expense.approvalHistory || []),
    { status: "Rejected", date: new Date(), by: new mongoose.Types.ObjectId(approverId), comments: comments || null },
  ];
  await expense.save();
  return { errorCode: "success", result: mapDbToDto(expense) };
};

const markReimbursed = async (
  id: string,
  filter: Record<string, unknown>,
  actorId: string
): Promise<ExpenseResult> => {
  const expense = await findExpense(id, filter);
  if (!expense) return { errorCode: "not_found", result: null };
  if (expense.approvalStatus !== "Approved") return { errorCode: "invalid_status", result: null };
  if (expense.paymentStatus === "Reimbursed") return { errorCode: "already_reimbursed", result: null };

  const amount = expense.amount || 0;
  const historyEntry = { date: new Date(), amount, method: expense.paymentMethod || "Bank", status: "Reimbursed" };

  // Atomic claim: only the request that still sees a non-reimbursed,
  // approved expense gets to flip it — a double click can't reimburse twice.
  const claimed = await ExpenseModel.findOneAndUpdate(
    {
      _id: expense._id,
      isDeleted: { $ne: true },
      approvalStatus: "Approved",
      paymentStatus: { $ne: "Reimbursed" },
    },
    { $set: { paymentStatus: "Reimbursed" }, $push: { paymentHistory: historyEntry } },
    { returnDocument: "after" }
  );
  if (!claimed) return { errorCode: "already_reimbursed", result: null };

  const debitAccountCode = EXPENSE_TYPE_ACCOUNT_CODE[claimed.expenseType || ""] || DEFAULT_EXPENSE_ACCOUNT_CODE;
  // Paid in cash comes out of Cash on Hand (1000); Bank / Card / Online are
  // bank-settled (1010). Previously everything credited 1010, so cash in
  // hand never went down and the bank balance was understated.
  const creditAccountCode = claimed.paymentMethod === "Cash" ? "1000" : "1010";

  try {
    await postAutoJournal({
      tenant: tenantOfExpense(claimed),
      createdBy: actorId,
      date: new Date(),
      debitAccountCode,
      creditAccountCode,
      amount,
      ref: claimed.expenseNumber || "",
      source: "Expense Reimbursement",
      memo: `Expense Reimbursement ${claimed.expenseNumber || ""}`.trim(),
    });
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) {
      await ExpenseModel.updateOne(
        { _id: claimed._id },
        { $set: { paymentStatus: expense.paymentStatus || "Pending" }, $pop: { paymentHistory: 1 } }
      );
    }
    throw err;
  }

  return { errorCode: "success", result: mapDbToDto(claimed) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: ExpenseListOptions = {}
): Promise<{ totalCount: number; result: expenseDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...(await buildEmployeeOwnedSearch(options.search, ["expenseNumber"], filter)),
    ...buildExactFilters(options as Record<string, unknown>, {
      approvalStatus: "approvalStatus",
      expenseType: "expenseType",
      employeeId: "employeeId",
      paymentStatus: "paymentStatus",
    }),
  };

  const data = await ExpenseModel.find(query)
    .populate({
      path: "employeeId",
      select: "first_name last_name employeeCode departmentId",
      populate: { path: "departmentId", select: "name" },
    })
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await ExpenseModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

// History rows store the actor's id — show who it was, and surface the final approver.
const withApprover = async (data: any): Promise<expenseDto> => {
  const dto = mapDbToDto(data) as expenseDto & { approvedBy?: string | null; approvalDate?: Date | null };
  const history = await Promise.all(
    (dto.approvalHistory || []).map(async (h: any) => ({
      ...(h.toObject ? h.toObject() : h),
      by: h.by ? (await lookupActorName(String(h.by))) || String(h.by) : null,
    }))
  );
  dto.approvalHistory = history;
  const finalApproval = [...history].reverse().find((h) => h.status === "Approved");
  dto.approvedBy = finalApproval?.by || null;
  dto.approvalDate = finalApproval?.date || null;
  return dto;
};

const get = async (id: string, filter: Record<string, unknown>): Promise<expenseDto | null> => {
  const data = await findExpense(id, filter);
  if (!data) return null;
  return withApprover(data);
};

const getByEmployee = async (employeeId: string, filter: Record<string, unknown>): Promise<expenseDto[]> => {
  const data = await ExpenseModel.find({ employeeId, ...filter, isDeleted: { $ne: true } }).sort({ _id: -1 }).lean();
  return Promise.all(data.map(withApprover));
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const applyTx = transactional(apply);
const managerApproveTx = transactional(managerApprove);
const managerRejectTx = transactional(managerReject);
const hrApproveTx = transactional(hrApprove);
const hrRejectTx = transactional(hrReject);
const markReimbursedTx = transactional(markReimbursed);

export {
  applyTx as apply,
  managerApproveTx as managerApprove,
  managerRejectTx as managerReject,
  hrApproveTx as hrApprove,
  hrRejectTx as hrReject,
  markReimbursedTx as markReimbursed,
  getAll,
  get,
  getByEmployee,
};
