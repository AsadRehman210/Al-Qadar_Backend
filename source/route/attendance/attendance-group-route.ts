import { Router } from "express";
import { getAll, getMembers, create, update, addMembers, setOwnSchedule } from "../../controller/attendance/attendance-group-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const attendanceGroupRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

attendanceGroupRoute
  .get("/", verifyToken, canRead, getAll)
  .post("/", verifyToken, canWrite, create)
  .put("/member/:employeeId", verifyToken, canWrite, setOwnSchedule)
  .put("/:id", verifyToken, canWrite, update)
  .get("/:id/members", verifyToken, canRead, getMembers)
  .post("/:id/members", verifyToken, canWrite, addMembers);

export default attendanceGroupRoute;
