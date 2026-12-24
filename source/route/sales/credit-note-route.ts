import { Router } from "express";
import { create, getAll, get, getReturnableLines, updateStatus } from "../../controller/sales/credit-note-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { validateBody } from "../../../middleware/validate";
import { schemas } from "../../utility/validation/schemas";

const creditNoteRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

creditNoteRoute
  .post("/", verifyToken, canWrite, validateBody(schemas.creditNote), create)
  .get("/", verifyToken, canRead, getAll)
  .get("/returnable/:invoiceId", verifyToken, canRead, getReturnableLines)
  .get("/:id", verifyToken, canRead, get)
  .patch("/:id/status", verifyToken, canWrite, updateStatus);

export default creditNoteRoute;
