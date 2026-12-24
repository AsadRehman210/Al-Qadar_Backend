import { Router } from "express";
import {
  create,
  getAll,
  get,
  getReceivables,
  getCollectedTaxReport,
  update,
  updateDeliveryStatus,
  addPayment,
  addRefund,
  deleteByID,
} from "../../controller/sales/sale-invoice-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { validateBody } from "../../../middleware/validate";
import { schemas } from "../../utility/validation/schemas";

const saleInvoiceRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

saleInvoiceRoute
  .post("/", verifyToken, canWrite, validateBody(schemas.saleInvoice), create)
  .get("/", verifyToken, canRead, getAll)
  .get("/receivables", verifyToken, canRead, getReceivables)
  .get("/collected-tax-report", verifyToken, canRead, getCollectedTaxReport)
  .get("/:id", verifyToken, canRead, get)
  .put("/:id", verifyToken, canWrite, validateBody(schemas.saleInvoice), update)
  .patch("/:id/delivery-status", verifyToken, canWrite, updateDeliveryStatus)
  .post("/:id/payments", verifyToken, canWrite, validateBody(schemas.payment), addPayment)
  .post("/:id/refunds", verifyToken, canWrite, validateBody(schemas.payment), addRefund)
  .delete("/:id", verifyToken, canWrite, deleteByID);

export default saleInvoiceRoute;
