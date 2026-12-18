import { Router } from "express";
import { create, getAll, get, update, postEntry, setOpeningBalance } from "../../controller/finance/bank-account-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const bankAccountRoute = Router();

const canWrite = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

bankAccountRoute
  .post("/", verifyToken, canWrite, create)
  .get("/", verifyToken, canRead, getAll)
  .get("/:id", verifyToken, canRead, get)
  .put("/:id", verifyToken, canWrite, update)
  .post("/:id/entry", verifyToken, canWrite, postEntry)
  .post("/:id/opening-balance", verifyToken, canWrite, setOpeningBalance);

export default bankAccountRoute;
