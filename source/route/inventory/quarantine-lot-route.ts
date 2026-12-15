import { Router } from "express";
import { getAll, get, dispose } from "../../controller/inventory/quarantine-lot-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const quarantineLotRoute = Router();

const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);

quarantineLotRoute
  .get("/", verifyToken, canRead, getAll)
  .get("/:id", verifyToken, canRead, get)
  .post("/:id/dispose", verifyToken, canWrite, dispose);

export default quarantineLotRoute;
