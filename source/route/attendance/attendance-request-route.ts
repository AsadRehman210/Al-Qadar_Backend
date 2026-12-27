import { Router } from "express";
import { getAll, create, managerApprove, managerReject, hrApprove, hrReject, cancel } from "../../controller/attendance/attendance-request-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { requireManagerStep, requireNotOwnRequest } from "../../../middleware/approval-guard";
import { AttendanceRequestModel } from "../../model/attendance/attendance-request-model";
import { AccountRole } from "../../utility/helper/constants/enum";

const attendanceRequestRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
const managerStep = requireManagerStep(AttendanceRequestModel, "attendance-request.approve");
const hrStep = requireNotOwnRequest(AttendanceRequestModel);

attendanceRequestRoute
  .get("/", verifyToken, canRead, getAll)
  .post("/", verifyToken, canWrite, create)
  .patch("/:id/manager-approve", verifyToken, canWrite, managerStep, managerApprove)
  .patch("/:id/manager-reject", verifyToken, canWrite, managerStep, managerReject)
  .patch("/:id/hr-approve", verifyToken, canWrite, hrStep, hrApprove)
  .patch("/:id/hr-reject", verifyToken, canWrite, hrStep, hrReject)
  .patch("/:id/cancel", verifyToken, canWrite, cancel);

export default attendanceRequestRoute;
