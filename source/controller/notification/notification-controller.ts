import { Request, Response } from "express";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import * as notificationService from "../../service/notification/notification-service";
import { runAlertsForTenant } from "../../service/notification/tenant-alerts-service";
import * as settingsService from "../../service/setup/tenant-settings-service";
import { requestLang } from "../../utility/i18n/translate";
import { translateNotification } from "../../utility/i18n/alerts";

const fail = (res: Response, err: any): Response =>
  res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err?.message));

const list = async (req: Request, res: Response): Promise<Response> => {
  try {
    const q = req.query as { page?: string; limit?: string };
    const result = await notificationService.list(req.user as RequestUser, Number(q.page) || 1, Number(q.limit) || 20);
    const lang = requestLang(req);
    if (lang) result.rows = result.rows.map((row) => translateNotification(row, lang));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err: any) {
    return fail(res, err);
  }
};

const markRead = async (req: Request, res: Response): Promise<Response> => {
  try {
    const updated = await notificationService.markRead(req.user as RequestUser, req.params.id);
    if (!updated) return res.json(error("Notification not found.", Enums.ErrorCode.not_exist));
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.success, { updated }));
  } catch (err: any) {
    return fail(res, err);
  }
};

const markAllRead = async (req: Request, res: Response): Promise<Response> => {
  try {
    const updated = await notificationService.markRead(req.user as RequestUser);
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.success, { updated }));
  } catch (err: any) {
    return fail(res, err);
  }
};

// POST /notification/run — owner: run today's alerts now (same as the daily job).
const runNow = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    if (user.isSubUser) return res.json(error(Messages.MSG_SETTINGS_OWNER_ONLY, Enums.ErrorCode.no_access));
    const result = await runAlertsForTenant(resolveTenantScope(user, {}));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err: any) {
    return fail(res, err);
  }
};

// Settings → Financial / Notifications.
const getSettings = async (req: Request, res: Response): Promise<Response> => {
  try {
    const result = await settingsService.getSettings(resolveTenantScope(req.user as RequestUser, {}));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err: any) {
    return fail(res, err);
  }
};

const updateSettings = async (req: Request, res: Response): Promise<Response> => {
  try {
    const result = await settingsService.updateSettings(resolveTenantScope(req.user as RequestUser, {}), req.body || {});
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result));
  } catch (err: any) {
    return fail(res, err);
  }
};

export { list, markRead, markAllRead, runNow, getSettings, updateSettings };
