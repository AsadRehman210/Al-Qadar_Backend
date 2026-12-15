import { Router } from "express";
import { getAll, adjustmentHistory, summary, count } from "../../controller/warehouse/stock-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const stockRoute = Router();

const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);

stockRoute
  .get("/", verifyToken, canRead, getAll)
  .get("/summary", verifyToken, canRead, summary)
  .get("/adjustment-history", verifyToken, canRead, adjustmentHistory)
  .post("/count", verifyToken, canWrite, count);

export default stockRoute;
