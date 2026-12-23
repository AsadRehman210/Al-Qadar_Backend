import { LeaveModel } from "../../model/leave/leave-model";
import { LeaveTypeModel } from "../../model/leave/leave-type-model";
import { LoanModel } from "../../model/loan/loan-model";
import { ExpenseModel } from "../../model/expense/expense-model";
import { EmployeeRequestModel } from "../../model/employee-request/employee-request-model";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { SpecialPaymentModel } from "../../model/payroll/special-payment-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { PERMISSIONS } from "../../utility/helper/constants/permissions";

export type ApprovalBucket = "manager" | "hr";

export interface ApprovalItem {
  module: "leave" | "loan" | "expense" | "request" | "payroll" | "specialPayment";
  id: string;
  employeeId: string | null;
  employeeName: string;
  title: string;
  sub: string;
  status: string;
  amount: number | null;
  requestType?: string | null;
  createdAt: Date | null;
}

const PENDING_MANAGER = "Pending Manager";
const PENDING_HR = "Pending HR";
const day = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : "");

/**
 * Everything waiting for a decision, in one query per module (HR audit
 * 14.1) — the My Approvals page used to download every loan, expense,
 * leave, run, payment, request and employee in the tenant and filter in the
 * browser.
 *
 * Manager bucket: items at the "Pending Manager" stage. HR bucket: items at
 * "Pending HR" plus payroll runs / special payments awaiting approval.
 * A sub-user linked to an employee (`selfEmployeeId`) sees only their direct
 * reports on the manager bucket and never their own items on either.
 */
const getPending = async (
  filter: Record<string, unknown>,
  bucket: ApprovalBucket,
  page: number,
  limit: number,
  selfEmployeeId: string | null,
  // A sub-user's role keys; null = account owner (sees every module).
  permissions: string[] | null = null
): Promise<{ result: ApprovalItem[]; totalCount: number; counts: Record<ApprovalBucket, number> }> => {
  const base = { ...filter, isDeleted: { $ne: true } };

  // A module's items are only listed for someone who may view or approve it.
  const held = permissions && new Set(permissions);
  const may = (group: { view: string; approve: string }) => !held || held.has(group.view) || held.has(group.approve);
  const none = Promise.resolve([] as any[]);

  const [leaves, loans, expenses, requests, runs, payments] = await Promise.all([
    may(PERMISSIONS.leave) ? LeaveModel.find({ ...base, status: { $in: [PENDING_MANAGER, PENDING_HR] } }).lean() : none,
    may(PERMISSIONS.loan) ? LoanModel.find({ ...base, status: { $in: [PENDING_MANAGER, PENDING_HR, "Pending"] } }).lean() : none,
    may(PERMISSIONS.expense) ? ExpenseModel.find({ ...base, approvalStatus: { $in: [PENDING_MANAGER, PENDING_HR] } }).lean() : none,
    may(PERMISSIONS.employeeRequest) ? EmployeeRequestModel.find({ ...base, status: { $in: [PENDING_MANAGER, PENDING_HR] } }).lean() : none,
    may(PERMISSIONS.payrollRun) ? PayrollRunModel.find({ ...base, status: "Pending Approval" }).select("runNumber totalNet month employees.employeeId createdAt status").lean() : none,
    may(PERMISSIONS.specialPayment) ? SpecialPaymentModel.find({ ...base, status: "Pending Approval" }).select("title totalAmount employees.employeeId createdAt status").lean() : none,
  ]);

  const employeeIds = new Set<string>();
  [...leaves, ...loans, ...expenses, ...requests].forEach((x: any) => x.employeeId && employeeIds.add(String(x.employeeId)));
  const employees = await EmployeeModel.find({ _id: { $in: [...employeeIds] } })
    .select("first_name last_name managerEmployeeId")
    .lean();
  const empById = new Map(employees.map((e) => [String(e._id), e]));
  const nameOf = (id: unknown) => {
    const e = id ? empById.get(String(id)) : null;
    return e ? `${e.first_name || ""} ${e.last_name || ""}`.trim() || "—" : "—";
  };
  const leaveTypes = await LeaveTypeModel.find({ _id: { $in: [...new Set(leaves.map((l) => String(l.leaveTypeId)))] } })
    .select("name")
    .lean();
  const leaveTypeName = new Map(leaveTypes.map((t) => [String(t._id), t.name || "—"]));

  const managerItems: ApprovalItem[] = [];
  const hrItems: ApprovalItem[] = [];
  const push = (stage: string, item: ApprovalItem) => {
    if (stage === PENDING_MANAGER) managerItems.push(item);
    else hrItems.push(item);
  };

  leaves.forEach((l: any) =>
    push(l.status, {
      module: "leave", id: String(l._id), employeeId: String(l.employeeId), employeeName: nameOf(l.employeeId),
      title: leaveTypeName.get(String(l.leaveTypeId)) || "—", sub: `${day(l.fromDate)} → ${day(l.toDate)}`,
      status: l.status, amount: null, createdAt: l.createdAt || null,
    })
  );
  loans.forEach((l: any) =>
    push(l.status === "Pending" ? PENDING_HR : l.status, {
      module: "loan", id: String(l._id), employeeId: String(l.employeeId), employeeName: nameOf(l.employeeId),
      title: `${l.loanNumber || ""} · ${l.loanType || ""}`.trim(), sub: l.loanPurpose || "",
      status: l.status, amount: l.loanAmount ?? null, createdAt: l.createdAt || null,
    })
  );
  expenses.forEach((e: any) =>
    push(e.approvalStatus, {
      module: "expense", id: String(e._id), employeeId: String(e.employeeId), employeeName: nameOf(e.employeeId),
      title: e.expenseNumber || "", sub: e.description || "",
      status: e.approvalStatus, amount: e.amount ?? null, createdAt: e.createdAt || null,
    })
  );
  requests.forEach((r: any) =>
    push(r.status, {
      module: "request", id: String(r._id), employeeId: String(r.employeeId), employeeName: nameOf(r.employeeId),
      title: r.requestNumber || "", sub: r.summary || "", requestType: r.type || null,
      status: r.status, amount: null, createdAt: r.createdAt || null,
    })
  );
  runs.forEach((r: any) =>
    hrItems.push({
      module: "payroll", id: String(r._id), employeeId: null, employeeName: `${r.employees?.length || 0} employees`,
      title: r.runNumber || "", sub: r.month || "", status: r.status, amount: r.totalNet ?? null, createdAt: r.createdAt || null,
    })
  );
  payments.forEach((p: any) =>
    hrItems.push({
      module: "specialPayment", id: String(p._id), employeeId: null, employeeName: `${p.employees?.length || 0} employees`,
      title: p.title || "", sub: "", status: p.status, amount: p.totalAmount ?? null, createdAt: p.createdAt || null,
    })
  );

  const notMine = (it: ApprovalItem) => !selfEmployeeId || it.employeeId !== selfEmployeeId;
  const mgr = managerItems.filter(
    (it) =>
      notMine(it) &&
      (!selfEmployeeId || String(empById.get(String(it.employeeId))?.managerEmployeeId || "") === selfEmployeeId)
  );
  const hr = hrItems.filter(notMine);
  const byNewest = (a: ApprovalItem, b: ApprovalItem) =>
    new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
  mgr.sort(byNewest);
  hr.sort(byNewest);

  const list = bucket === "manager" ? mgr : hr;
  const start = (page - 1) * limit;
  return { result: list.slice(start, start + limit), totalCount: list.length, counts: { manager: mgr.length, hr: hr.length } };
};

export { getPending };
