import { Request, Response } from "express";
import * as attendancePolicyService from "../../service/attendance/attendance-policy-service";
import { success, error, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.name || !req.body.implementedDate) {
      return res.json(missingError([["name", !req.body.name], ["implementedDate", !req.body.implementedDate]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await attendancePolicyService.create(req.body, scope, user.id);

    if (result.errorCode === "starts_tomorrow") {
      return res.json(error("A change can only start from tomorrow or later.", Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_implemented_date") {
      return res.json(error(Messages.MSG_POLICY_INVALID_IMPLEMENTED_DATE, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_rules") {
      return res.json(
        error("Salary calculation days must be 1–31, grace and deduction can't be negative, hour limits must be 0–24 with the absent limit not above the half-day limit, and request days 0–31.", Enums.ErrorCode.failed)
      );
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendancePolicyService.getAll(filter);

    if (!result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_LIST, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getCurrent = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendancePolicyService.getCurrentPolicy(filter, req.query.groupId);

    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendancePolicyService.getById(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendancePolicyService.update(req.params.id, req.body, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "is_historical") {
      return res.json(error(Messages.MSG_POLICY_IS_HISTORICAL, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "starts_tomorrow") {
      return res.json(error("A change can only start from tomorrow or later.", Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_implemented_date") {
      return res.json(error(Messages.MSG_POLICY_INVALID_IMPLEMENTED_DATE, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_rules") {
      return res.json(
        error("Salary calculation days must be 1–31, grace and deduction can't be negative, hour limits must be 0–24 with the absent limit not above the half-day limit, and request days 0–31.", Enums.ErrorCode.failed)
      );
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, getCurrent, get, update };
