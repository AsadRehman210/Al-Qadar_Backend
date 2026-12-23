import { Request, Response, NextFunction } from "express";
import { Model } from "mongoose";
import { error } from "../source/utility/helper/common";
import { Messages } from "../source/utility/helper/constants/message";
import * as Enums from "../source/utility/helper/constants/enum";
import { RequestUser, buildScopeFilter } from "../source/utility/helper/tenant-scope";
import { EmployeeModel } from "../source/model/employee/employee-model";

// ─────────────────────────────────────────────────────────────────────────────
// Server-side enforcement of the self-service approval chain (HR audit B2)
// for Leave, Loan, Expense and Employee Requests.
//
// Before: `appliedVia` came from the client, so sending "hr" skipped both
// approval steps; and any user with edit access could take the manager step
// for anyone, including their own request.
//
// Rules now:
//  * Account OWNER (not a sub-user) is the tenant's top authority — trusted,
//    its requested appliedVia is honored and it may take any step.
//  * SUB-USER applying for THEIR OWN linked employee  -> always "employee"
//    (manager -> HR chain), whatever the client sent.
//  * SUB-USER applying for SOMEONE ELSE -> "hr" (auto-approved HR entry) only
//    if they hold the module's `.approve` permission AND asked for "hr";
//    otherwise it is filed as "employee" and goes through the chain.
//  * MANAGER step (sub-user): only the applicant's own manager — or, when the
//    applicant has no manager, a holder of `.approve` — and never on one's
//    own request.
//  * HR step (sub-user): route already requires `.approve`; additionally
//    never on one's own request.
// ─────────────────────────────────────────────────────────────────────────────

const deny = (res: Response, message: string) =>
  res.json(error(message, Enums.ErrorCode.no_access));

/** POST apply: decide appliedVia on the server. */
const enforceAppliedVia = (approvePermission: string) => {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const user = (req as any).user as RequestUser | undefined;
    if (!user?.isSubUser) {
      next(); // owner: trusted
      return;
    }
    const requested = req.body?.appliedVia;
    const targetEmployeeId = req.body?.employeeId ? String(req.body.employeeId).toLowerCase() : "";
    const isSelf = Boolean(user.employeeId) && targetEmployeeId === String(user.employeeId);
    const canFileAsHr = (user.permissions || []).includes(approvePermission);

    req.body = {
      ...req.body,
      appliedVia: !isSelf && canFileAsHr && requested === "hr" ? "hr" : "employee",
    };
    next();
  };
};

const loadApplicant = async (
  model: Model<any>,
  req: Request
): Promise<{ employeeId: string; managerEmployeeId: string | null } | null> => {
  const user = (req as any).user as RequestUser;
  const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
  const record = await model
    .findOne({ _id: req.params.id, ...filter, isDeleted: { $ne: true } })
    .select("employeeId")
    .lean();
  if (!record || !(record as any).employeeId) return null;
  const employeeId = String((record as any).employeeId);
  const employee = await EmployeeModel.findOne({ _id: employeeId }).select("managerEmployeeId").lean();
  return {
    employeeId,
    managerEmployeeId: employee?.managerEmployeeId ? String(employee.managerEmployeeId) : null,
  };
};

/** PATCH manager-approve / manager-reject. */
const requireManagerStep = (model: Model<any>, approvePermission: string) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const user = (req as any).user as RequestUser | undefined;
      if (!user?.isSubUser) {
        next();
        return;
      }
      const applicant = await loadApplicant(model, req);
      if (!applicant) {
        next(); // let the service answer not_found / invalid_status
        return;
      }
      const me = user.employeeId ? String(user.employeeId) : null;
      if (me && me === applicant.employeeId) {
        deny(res, Messages.MSG_CANNOT_APPROVE_OWN_REQUEST);
        return;
      }
      const isManager = Boolean(me) && me === applicant.managerEmployeeId;
      const hrFallback = !applicant.managerEmployeeId && (user.permissions || []).includes(approvePermission);
      if (!isManager && !hrFallback) {
        deny(res, Messages.MSG_NOT_YOUR_APPROVAL);
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
};

/** PATCH hr-approve / hr-reject: never on your own request. */
const requireNotOwnRequest = (model: Model<any>) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const user = (req as any).user as RequestUser | undefined;
      if (!user?.isSubUser || !user.employeeId) {
        next();
        return;
      }
      const applicant = await loadApplicant(model, req);
      if (applicant && applicant.employeeId === String(user.employeeId)) {
        deny(res, Messages.MSG_CANNOT_APPROVE_OWN_REQUEST);
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
};

export { enforceAppliedVia, requireManagerStep, requireNotOwnRequest };
