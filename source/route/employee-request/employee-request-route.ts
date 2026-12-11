import { Router } from "express";
import { enforceAppliedVia, requireManagerStep, requireNotOwnRequest } from "../../../middleware/approval-guard";
import { EmployeeRequestModel } from "../../model/employee-request/employee-request-model";
import {
  apply,
  managerApprove,
  managerReject,
  hrApprove,
  hrReject,
  cancel,
  getAll,
  getSummary,
  get,
  getByEmployee,
} from "../../controller/employee-request/employee-request-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const employeeRequestRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

employeeRequestRoute
  .post("/", verifyToken, canWrite, enforceAppliedVia("employee-request.approve"), apply)
  .get("/", verifyToken, canRead, getAll)
  .get("/summary", verifyToken, canRead, getSummary)
  .get("/employee/:employeeId", verifyToken, canRead, getByEmployee)
  .get("/:id", verifyToken, canRead, get)
  .patch("/:id/manager-approve", verifyToken, canWrite, requireManagerStep(EmployeeRequestModel, "employee-request.approve"), managerApprove)
  .patch("/:id/manager-reject", verifyToken, canWrite, requireManagerStep(EmployeeRequestModel, "employee-request.approve"), managerReject)
  .patch("/:id/hr-approve", verifyToken, canWrite, requireNotOwnRequest(EmployeeRequestModel), hrApprove)
  .patch("/:id/hr-reject", verifyToken, canWrite, requireNotOwnRequest(EmployeeRequestModel), hrReject)
  .patch("/:id/cancel", verifyToken, canWrite, cancel);

export default employeeRequestRoute;
