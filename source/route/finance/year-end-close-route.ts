import { Router } from "express";
import { preview, create, getAll, reverse } from "../../controller/finance/year-end-close-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const yearEndCloseRoute = Router();

const canWrite = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

yearEndCloseRoute
  .get("/preview", verifyToken, canRead, preview)
  .post("/", verifyToken, canWrite, create)
  .get("/", verifyToken, canRead, getAll)
  .post("/:id/reverse", verifyToken, canWrite, reverse);

export default yearEndCloseRoute;
