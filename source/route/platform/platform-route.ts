import { Router, Request, Response } from "express";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import * as Enums from "../../utility/helper/constants/enum";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import { getDashboard } from "../../service/platform/platform-dashboard-service";
import { errorText } from "../../utility/helper/error-text";

// Super admin Dashboard (permission dashboard.view for super admin sub-users).
const platformRoute = Router();
platformRoute.get("/dashboard", verifyToken, requireRole(AccountRole.super_admin), async (_req: Request, res: Response) => {
  try {
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, await getDashboard()));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
});
export default platformRoute;
