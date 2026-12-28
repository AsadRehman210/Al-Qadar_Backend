import { Router } from "express";
import {
  create,
  getAllAdmins,
  getAdminSummary,
  getAdmin,
  updateAdmin,
  activate,
  deactivate,
  unlock,
  unlockOpeningStock,
  addPayment,
  getPayments,
} from "../../controller/admin/admin-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { logoUpload } from "../../../middleware/multer";
import { accountHistory } from "../../controller/account/account-history";
import { AccountRole } from "../../utility/helper/constants/enum";

const adminRoute = Router();

// Every route here is Super Admin-only — an Admin has no visibility into,
// or control over, other Admin accounts.
adminRoute.post("/", verifyToken, requireRole(AccountRole.super_admin), logoUpload, create);
adminRoute.get("/", verifyToken, requireRole(AccountRole.super_admin), getAllAdmins);
adminRoute.get("/summary", verifyToken, requireRole(AccountRole.super_admin), getAdminSummary);
adminRoute.get("/:id", verifyToken, requireRole(AccountRole.super_admin), getAdmin);
adminRoute.put("/:id", verifyToken, requireRole(AccountRole.super_admin), logoUpload, updateAdmin);
adminRoute.get("/:id/history", verifyToken, requireRole(AccountRole.super_admin), accountHistory("admin"));
adminRoute.patch("/:id/activate", verifyToken, requireRole(AccountRole.super_admin), activate);
adminRoute.patch("/:id/deactivate", verifyToken, requireRole(AccountRole.super_admin), deactivate);
adminRoute.patch("/:id/unlock", verifyToken, requireRole(AccountRole.super_admin), unlock);
adminRoute.patch("/:id/unlock-opening-stock", verifyToken, requireRole(AccountRole.super_admin), unlockOpeningStock);
adminRoute.post("/:id/payment", verifyToken, requireRole(AccountRole.super_admin), addPayment);
adminRoute.get("/:id/payment", verifyToken, requireRole(AccountRole.super_admin), getPayments);

export default adminRoute;
