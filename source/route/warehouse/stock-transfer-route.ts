import { Router } from "express";
import { create, getAll, get, update, deleteByID, approve } from "../../controller/warehouse/stock-transfer-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { validateBody } from "../../../middleware/validate";
import { schemas } from "../../utility/validation/schemas";

const stockTransferRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

stockTransferRoute
  .post("/", verifyToken, canWrite, validateBody(schemas.stockTransfer), create)
  .get("/", verifyToken, canRead, getAll)
  .get("/:id", verifyToken, canRead, get)
  .put("/:id", verifyToken, canWrite, validateBody(schemas.stockTransfer), update)
  .delete("/:id", verifyToken, canWrite, deleteByID)
  .post("/:id/approve", verifyToken, canWrite, approve);

export default stockTransferRoute;
