import { Router } from "express";
import { getOverview, getAttendanceTrend, getUnmarkedToday, getEmployeeSummary, getOrgChart, attendanceRegister, leaveReport, turnover } from "../../controller/analytics/hr-analytics-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";
import { requirePermission } from "../../../middleware/permission";
import { PERMISSIONS } from "../../utility/helper/constants/permissions";

const hrAnalyticsRoute = Router();

// Used by employee pages as well as analytics (see permissionForRoute).
const canSeeStaff = requirePermission(PERMISSIONS.hrAnalytics.view, PERMISSIONS.employee.view);

const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

hrAnalyticsRoute
  .get("/overview", verifyToken, canRead, getOverview)
  .get("/attendance-trend", verifyToken, canRead, getAttendanceTrend)
  .get("/unmarked-today", verifyToken, canRead, getUnmarkedToday)
  .get("/employee-summary", verifyToken, canRead, canSeeStaff, getEmployeeSummary)
  .get("/org-chart", verifyToken, canRead, canSeeStaff, getOrgChart)
  .get("/reports/attendance-register", verifyToken, canRead, attendanceRegister)
  .get("/reports/leave", verifyToken, canRead, leaveReport)
  .get("/reports/turnover", verifyToken, canRead, turnover);

export default hrAnalyticsRoute;
