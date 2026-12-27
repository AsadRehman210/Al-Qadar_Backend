import { Router } from "express";
import { getAll, create, update, renewKey, remove, getUnmatched, retryUnmatched } from "../../controller/attendance/attendance-device-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const attendanceDeviceRoute = Router();

const canConfigure = requireRole(AccountRole.super_admin, AccountRole.admin);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

attendanceDeviceRoute
  .get("/", verifyToken, canRead, getAll)
  .post("/", verifyToken, canConfigure, create)
  .put("/:id", verifyToken, canConfigure, update)
  .delete("/:id", verifyToken, canConfigure, remove)
  .post("/:id/key", verifyToken, canConfigure, renewKey)
  .get("/:id/unmatched", verifyToken, canRead, getUnmatched)
  .post("/:id/retry", verifyToken, canRead, retryUnmatched);

export default attendanceDeviceRoute;
