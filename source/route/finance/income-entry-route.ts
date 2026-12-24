import { Router } from "express";
import { create, getAll, get, voidEntry } from "../../controller/finance/income-entry-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { validateBody } from "../../../middleware/validate";
import { schemas } from "../../utility/validation/schemas";

const incomeEntryRoute = Router();

const canWrite = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

incomeEntryRoute
  .post("/", verifyToken, canWrite, validateBody(schemas.incomeEntry), create)
  .get("/", verifyToken, canRead, getAll)
  .get("/:id", verifyToken, canRead, get)
  .post("/:id/void", verifyToken, canWrite, voidEntry);

export default incomeEntryRoute;
