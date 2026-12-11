import { Router } from "express";
import { enforceAppliedVia, requireManagerStep, requireNotOwnRequest } from "../../../middleware/approval-guard";
import { LeaveModel } from "../../model/leave/leave-model";
import {
  apply,
  getAll,
  getSummary,
  get,
  getByEmployee,
  getBalances,
  getWorkingDays,
  managerApprove,
  managerReject,
  hrApprove,
  hrReject,
  cancel,
} from "../../controller/leave/leave-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const leaveRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

leaveRoute
  .post("/", verifyToken, canWrite, enforceAppliedVia("leave.approve"), apply)
  .get("/", verifyToken, canRead, getAll)
  .get("/summary", verifyToken, canRead, getSummary)
  .get("/working-days", verifyToken, canRead, getWorkingDays)
  .get("/employee/:employeeId", verifyToken, canRead, getByEmployee)
  .get("/employee/:employeeId/balance", verifyToken, canRead, getBalances)
  .get("/:id", verifyToken, canRead, get)
  .patch("/:id/manager-approve", verifyToken, canWrite, requireManagerStep(LeaveModel, "leave.approve"), managerApprove)
  .patch("/:id/manager-reject", verifyToken, canWrite, requireManagerStep(LeaveModel, "leave.approve"), managerReject)
  .patch("/:id/hr-approve", verifyToken, canWrite, requireNotOwnRequest(LeaveModel), hrApprove)
  .patch("/:id/hr-reject", verifyToken, canWrite, requireNotOwnRequest(LeaveModel), hrReject)
  .patch("/:id/cancel", verifyToken, canWrite, cancel);

export default leaveRoute;
