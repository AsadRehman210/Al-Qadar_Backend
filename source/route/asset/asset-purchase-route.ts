import { Router } from "express";
import { create, getAll, get, update, post, addPayment, reversePayment, voidPurchase, deleteByID } from "../../controller/asset/asset-purchase-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const assetPurchaseRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

assetPurchaseRoute
  .post("/", verifyToken, canWrite, create)
  .get("/", verifyToken, canRead, getAll)
  .get("/:id", verifyToken, canRead, get)
  .put("/:id", verifyToken, canWrite, update)
  .post("/:id/post", verifyToken, canWrite, post)
  .post("/:id/payments", verifyToken, canWrite, addPayment)
  .post("/:id/payments/:paymentId/reverse", verifyToken, canWrite, reversePayment)
  .post("/:id/void", verifyToken, canWrite, voidPurchase)
  .delete("/:id", verifyToken, canWrite, deleteByID);

export default assetPurchaseRoute;
