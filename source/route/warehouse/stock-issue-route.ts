import { Router } from "express";
import { create, getAll, get, reverse } from "../../controller/warehouse/stock-issue-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { validateBody } from "../../../middleware/validate";
import { schemas } from "../../utility/validation/schemas";

const stockIssueRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

stockIssueRoute
  .post("/", verifyToken, canWrite, validateBody(schemas.stockIssue), create)
  .get("/", verifyToken, canRead, getAll)
  .post("/:id/reverse", verifyToken, canWrite, reverse)
  .get("/:id", verifyToken, canRead, get);

export default stockIssueRoute;
