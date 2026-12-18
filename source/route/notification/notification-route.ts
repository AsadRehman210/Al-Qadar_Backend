import { Router } from "express";
import { list, markRead, markAllRead, runNow, getSettings, updateSettings } from "../../controller/notification/notification-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const tenantOnly = requireRole(AccountRole.admin, AccountRole.merchant);

// Header bell (any signed-in tenant user; types filtered by permission in the service).
export const notificationRoute = Router();
notificationRoute
  .get("/", verifyToken, tenantOnly, list)
  .put("/read-all", verifyToken, tenantOnly, markAllRead)
  .put("/:id/read", verifyToken, tenantOnly, markRead)
  .post("/run", verifyToken, tenantOnly, runNow);

// Settings → Financial + Notifications (permission `settings` via MODULE_PERMISSION_MAP).
export const tenantSettingsRoute = Router();
// The Super Admin has its own platform books, so it has Financial settings too.
const settingsRoles = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
tenantSettingsRoute.get("/", verifyToken, settingsRoles, getSettings).put("/", verifyToken, settingsRoles, updateSettings);
