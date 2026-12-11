import { Router } from "express";
import { create, getAll, get, update, deleteByID, confirmProbation, extendProbation } from "../../controller/employee/employee-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const employeeRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

employeeRoute
  .post("/", verifyToken, canWrite, create)
  .get("/", verifyToken, canRead, getAll)
  .get("/:id", verifyToken, canRead, get)
  .put("/:id", verifyToken, canWrite, update)
  .patch("/:id/probation/confirm", verifyToken, canWrite, confirmProbation)
  .patch("/:id/probation/extend", verifyToken, canWrite, extendProbation)
  .delete("/:id", verifyToken, canWrite, deleteByID);

export default employeeRoute;
