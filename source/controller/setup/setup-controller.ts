import { Request, Response } from "express";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, resolveActorId, RequestUser } from "../../utility/helper/tenant-scope";
import * as setupService from "../../service/setup/setup-service";

const fail = (res: Response, err: any): Response =>
  res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err?.message));

// GET /setup — status + everything the Setup page pre-fills.
const getSetup = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, {});
    const result = await setupService.getSetup(scope);
    // This route has no permission key (it must work before setup), and the
    // full answer carries cash/bank balances — a sub-user only needs the status.
    const body = user.isSubUser
      ? { setupCompleted: result.setupCompleted, setupCompletedAt: result.setupCompletedAt }
      : result;
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, { ...body, isOwner: !user.isSubUser }));
  } catch (err: any) {
    return fail(res, err);
  }
};

// POST /setup/complete — owner only, one time.
const completeSetup = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    if (user.isSubUser) return res.json(error(Messages.MSG_SETUP_OWNER_ONLY, Enums.ErrorCode.no_access));
    const scope = resolveTenantScope(user, {});
    const result = await setupService.completeSetup(scope, req.body || {}, resolveActorId(user));
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result));
  } catch (err: any) {
    return fail(res, err);
  }
};

// GET /tenant-profile — Settings → Company.
const getProfile = async (req: Request, res: Response): Promise<Response> => {
  try {
    const scope = resolveTenantScope(req.user as RequestUser, {});
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, await setupService.getProfile(scope)));
  } catch (err: any) {
    return fail(res, err);
  }
};

// PUT /tenant-profile — owner, or a sub-user with settings.edit (permission map).
const updateProfile = async (req: Request, res: Response): Promise<Response> => {
  try {
    const scope = resolveTenantScope(req.user as RequestUser, {});
    const result = await setupService.updateProfile(scope, req.body || {});
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result));
  } catch (err: any) {
    return fail(res, err);
  }
};

export { getSetup, completeSetup, getProfile, updateProfile };
