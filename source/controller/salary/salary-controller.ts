import { Request, Response } from "express";
import * as salaryService from "../../service/salary/salary-service";
import { success, error, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.employeeId || req.body.basic_salary === undefined || !req.body.effective_from) {
      return res.json(missingError([["employeeId", !req.body.employeeId], ["basic_salary", req.body.basic_salary === undefined], ["effective_from", !req.body.effective_from]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await salaryService.create(req.body, scope, user.id);

    if (result.errorCode === "invalid_employee") {
      return res.json(error(Messages.MSG_EMPLOYEE_NOT_EXIST, Enums.ErrorCode.invalid_id));
    }
    if (result.errorCode === "invalid_amount") {
      return res.json(error(Messages.MSG_SALARY_INVALID_AMOUNT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_percentage") {
      return res.json(error(Messages.MSG_SALARY_INVALID_PERCENT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "negative_component") {
      return res.json(error(Messages.MSG_SALARY_NEGATIVE_COMPONENT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "negative_net") {
      return res.json(error(Messages.MSG_SALARY_NEGATIVE_NET, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "salary_out_of_band") {
      return res.json(error(Messages.MSG_SALARY_OUT_OF_BAND, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_effective_date") {
      return res.json(error(Messages.MSG_SALARY_INVALID_EFFECTIVE_DATE, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getCurrent = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await salaryService.getCurrent(req.params.employeeId, filter);

    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getHistory = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await salaryService.getHistory(req.params.employeeId, filter);

    if (!result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_LIST, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await salaryService.update(req.params.id, req.body, filter);

    if (result.errorCode === "salary_out_of_band") {
      return res.json(error(Messages.MSG_SALARY_OUT_OF_BAND, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_amount") {
      return res.json(error(Messages.MSG_SALARY_INVALID_AMOUNT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_percentage") {
      return res.json(error(Messages.MSG_SALARY_INVALID_PERCENT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "negative_component") {
      return res.json(error(Messages.MSG_SALARY_NEGATIVE_COMPONENT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "negative_net") {
      return res.json(error(Messages.MSG_SALARY_NEGATIVE_NET, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const SALARY_ERROR_MESSAGES: Record<string, string> = {
  invalid_amount: Messages.MSG_SALARY_INVALID_AMOUNT,
  invalid_percentage: Messages.MSG_SALARY_INVALID_PERCENT,
  negative_component: Messages.MSG_SALARY_NEGATIVE_COMPONENT,
  negative_net: Messages.MSG_SALARY_NEGATIVE_NET,
  salary_out_of_band: Messages.MSG_SALARY_OUT_OF_BAND,
};

// POST /salary/validate — dry run used by Add Employee before anything is saved.
const validate = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const code = await salaryService.validateDraft(req.body, scope);
    if (code === "success") return res.json(success(Messages.MSG_SUCCESS, Enums.ErrorCode.success, { valid: true }));
    return res.json(error(SALARY_ERROR_MESSAGES[code] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getCurrent, getHistory, update, validate };
