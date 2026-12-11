import { Router } from "express";
import { getPending } from "../../controller/approvals/approvals-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const approvalsRoute = Router();
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

approvalsRoute.get("/pending", verifyToken, canRead, getPending);

export default approvalsRoute;
