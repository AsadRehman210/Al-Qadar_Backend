import { Router } from "express";
import {
  create,
  getAll,
  get,
  getPayables,
  getRecoverableTaxReport,
  update,
  updateStatus,
  addPayment,
  addRefund,
  deleteByID,
} from "../../controller/purchase/purchase-invoice-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { validateBody } from "../../../middleware/validate";
import { schemas } from "../../utility/validation/schemas";

const purchaseInvoiceRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

purchaseInvoiceRoute
  .post("/", verifyToken, canWrite, validateBody(schemas.purchaseInvoice), create)
  .get("/", verifyToken, canRead, getAll)
  .get("/payables", verifyToken, canRead, getPayables)
  .get("/recoverable-tax-report", verifyToken, canRead, getRecoverableTaxReport)
  .get("/:id", verifyToken, canRead, get)
  .put("/:id", verifyToken, canWrite, validateBody(schemas.purchaseInvoice), update)
  .patch("/:id/status", verifyToken, canWrite, updateStatus)
  .post("/:id/payments", verifyToken, canWrite, validateBody(schemas.payment), addPayment)
  .post("/:id/refunds", verifyToken, canWrite, validateBody(schemas.payment), addRefund)
  .delete("/:id", verifyToken, canWrite, deleteByID);

export default purchaseInvoiceRoute;
