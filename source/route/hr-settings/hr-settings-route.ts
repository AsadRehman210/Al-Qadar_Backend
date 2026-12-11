import { Router } from "express";
import { get, update } from "../../controller/hr-settings/hr-settings-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const hrSettingsRoute = Router();
const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

hrSettingsRoute.get("/", verifyToken, canRead, get).patch("/", verifyToken, canWrite, update);

export default hrSettingsRoute;
