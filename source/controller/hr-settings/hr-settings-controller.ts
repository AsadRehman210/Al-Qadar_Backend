import { Request, Response } from "express";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import { getHrSettings, setHrSettings } from "../../service/account/account-service";
import { errorText } from "../../utility/helper/error-text";

// GET /hr-settings — tenant HR switches (currently: maker-checker).
const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const scope = resolveTenantScope(req.user as RequestUser, req.query as { adminId?: string; merchantId?: string });
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, await getHrSettings(scope)));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// PATCH /hr-settings { hrMakerChecker, loanInterestMethod } — account owner only.
const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    // A sub-user could otherwise switch maker-checker off and approve their
    // own run — only the account owner changes it.
    if (user.isSubUser) return res.json(error(Messages.MSG_HR_SETTINGS_OWNER_ONLY, Enums.ErrorCode.failed));
    const scope = resolveTenantScope(user, req.body);
    const result = await setHrSettings(scope, {
      hrMakerChecker: req.body?.hrMakerChecker,
      loanInterestMethod: req.body?.loanInterestMethod,
    });
    if (result === "invalid_loan_interest_method") {
      return res.json(error(Messages.MSG_INVALID_LOAN_INTEREST_METHOD, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { get, update };
