import { Router } from "express";
import {
  applyWithdrawal,
  approveWithdrawal,
  rejectWithdrawal,
  markWithdrawalPaid,
  getWithdrawals,
  getWithdrawal,
  getWithdrawalsByEmployee,
} from "../../controller/provident-fund/pf-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { requireNotOwnRequest } from "../../../middleware/approval-guard";
import { PFWithdrawalModel } from "../../model/provident-fund/pf-withdrawal-model";

const pfWithdrawalRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

pfWithdrawalRoute
  .post("/", verifyToken, canWrite, applyWithdrawal)
  .get("/", verifyToken, canRead, getWithdrawals)
  .get("/employee/:employeeId", verifyToken, canRead, getWithdrawalsByEmployee)
  .get("/:id", verifyToken, canRead, getWithdrawal)
  .patch("/:id/approve", verifyToken, canWrite, requireNotOwnRequest(PFWithdrawalModel), approveWithdrawal)
  .patch("/:id/reject", verifyToken, canWrite, requireNotOwnRequest(PFWithdrawalModel), rejectWithdrawal)
  .patch("/:id/mark-paid", verifyToken, canWrite, requireNotOwnRequest(PFWithdrawalModel), markWithdrawalPaid);

export default pfWithdrawalRoute;
