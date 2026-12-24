import { Router } from "express";
import { create, getCurrent, getHistory, update, validate } from "../../controller/salary/salary-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { validateBody } from "../../../middleware/validate";
import { schemas } from "../../utility/validation/schemas";

const salaryRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

salaryRoute
  .post("/", verifyToken, canWrite, validateBody(schemas.salary), create)
  .post("/validate", verifyToken, canWrite, validateBody(schemas.salary), validate)
  .get("/employee/:employeeId", verifyToken, canRead, getCurrent)
  .get("/employee/:employeeId/history", verifyToken, canRead, getHistory)
  .put("/:id", verifyToken, canWrite, validateBody(schemas.salary), update);

export default salaryRoute;
