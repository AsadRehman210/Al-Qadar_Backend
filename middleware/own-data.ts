import { Request } from "express";
import { Model } from "mongoose";
import { LeaveModel } from "../source/model/leave/leave-model";
import { LoanModel } from "../source/model/loan/loan-model";
import { ExpenseModel } from "../source/model/expense/expense-model";
import { EmployeeRequestModel } from "../source/model/employee-request/employee-request-model";
import { AttendanceModel } from "../source/model/attendance/attendance-model";
import { AttendanceRequestModel } from "../source/model/attendance/attendance-request-model";
import { EmployeeModel } from "../source/model/employee/employee-model";
import { FileModel } from "../source/model/file/file-model";
import { FILE_URL } from "../source/utility/helper/file-store";

// Everything an "own data only" login may do. Anything not listed is refused,
// so a new module is closed to such logins until it is added here.
//   "open"  — allowed without a module permission (needed to fill the forms)
//   "check" — allowed, and the role's usual permission still applies
export type OwnAccess = "open" | "check" | "deny";

const RECORDS: Record<string, Model<any>> = {
  leave: LeaveModel,
  loan: LoanModel,
  expense: ExpenseModel,
  "employee-request": EmployeeRequestModel,
  attendance: AttendanceModel,
  "attendance-request": AttendanceRequestModel,
};
const ID = /^[a-f0-9]{24}$/i;

/** The record is theirs, or (approving) it belongs to someone who reports to them. */
const reachable = async (model: Model<any>, id: string, me: string, asManager: boolean): Promise<boolean> => {
  const record = (await model.findById(id).select("employeeId").lean()) as { employeeId?: unknown } | null;
  if (!record?.employeeId) return false;
  if (String(record.employeeId) === me) return true;
  if (!asManager) return false;
  return Boolean(await EmployeeModel.exists({ _id: record.employeeId, managerEmployeeId: me }));
};

/** A new record may carry only files this login uploaded itself. */
const ownFiles = async (body: any, actorId: string): Promise<boolean> => {
  const urls = [body?.receiptUrl, ...(Array.isArray(body?.documents) ? body.documents.map((d: any) => d?.url) : [])].filter(Boolean);
  for (const url of urls) {
    const id = FILE_URL.exec(String(url))?.[1];
    if (!id || !(await FileModel.exists({ _id: id, createdBy: actorId }))) return false;
  }
  return true;
};

export const ownAccess = async (req: Request, path: string, me: string, actorId: string): Promise<OwnAccess> => {
  const method = req.method.toUpperCase();
  const [root = "", second = "", third = "", fourth = ""] = path.split("/").filter(Boolean);
  const read = method === "GET";

  if (root === "auth" || root === "geo") return "open";
  if (read && ["tenant-profile", "hr-settings", "holiday", "announcement", "leave-type", "approvals"].includes(root)) return "open";
  if (read && root === "employee") return second === me && !third ? "open" : "deny";
  if (root === "file") return (read && ID.test(second)) || (method === "POST" && !second) ? "open" : "deny";

  const model = RECORDS[root];
  if (!model) return "deny";

  if (method === "POST") {
    // Attendance is never self-marked: an employee corrects it through an
    // attendance request, which is approved.
    if (second || root === "attendance") return "deny";
    if (req.body?.employeeId && String(req.body.employeeId) !== me) return "deny";
    if (!(await ownFiles(req.body, actorId))) return "deny";
    req.body = { ...req.body, employeeId: me };
    return "check";
  }

  if (read) {
    // Lists and totals are filtered to `me` by the controllers.
    if (!second) return root === "attendance" || root === "attendance-request" || RECORDS[root] ? "check" : "deny";
    if (second === "summary" && !third) return root === "leave" || root === "employee-request" ? "check" : "deny";
    if (second === "summary" || second === "unmarked") return third === me ? "check" : "deny";
    if (second === "employee") return third === me && (!fourth || fourth === "balance") ? "check" : "deny";
    if (second === "working-days") return !req.query.employeeId || String(req.query.employeeId) === me ? "check" : "deny";
    return ID.test(second) && !third && (await reachable(model, second, me, true)) ? "check" : "deny";
  }

  if (method === "PATCH" && ID.test(second)) {
    if (third === "cancel") return (await reachable(model, second, me, false)) ? "check" : "deny";
    if (third === "manager-approve" || third === "manager-reject") return (await reachable(model, second, me, true)) ? "check" : "deny";
  }
  return "deny";
};
