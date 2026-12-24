import { Request, Response } from "express";
import * as typeService from "../../service/payroll/special-payment-type-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

/** taxMode must be known; a fixed tax % must be 0–100. */
const invalidTax = (body: { taxMode?: unknown; taxPercent?: unknown }): boolean => {
  if (body.taxMode !== undefined && !["none", "fixed_pct", "salary_pct"].includes(String(body.taxMode))) return true;
  if (body.taxPercent !== undefined && body.taxPercent !== null && body.taxPercent !== "") {
    const n = Number(body.taxPercent);
    if (isNaN(n) || n < 0 || n > 100) return true;
  }
  return body.taxMode === "fixed_pct" && !(Number(body.taxPercent) > 0);
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.name || req.body.amountValue === undefined) {
      return res.json(missingError([["name", !req.body.name], ["amountValue", req.body.amountValue === undefined]]));
    }
    {
      const mode = String(req.body.amountMode || "fixed");
      const v = req.body.amountValue;
      if (v !== undefined && (isNaN(Number(v)) || Number(v) < 0 || (mode !== "fixed" && Number(v) > 100))) {
        return res.json(error(Messages.MSG_SP_TYPE_INVALID_AMOUNT, Enums.ErrorCode.failed));
      }
    }
    if (invalidTax(req.body)) return res.json(error(Messages.MSG_SP_TYPE_INVALID_TAX, Enums.ErrorCode.failed));
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await typeService.create(req.body, scope, user.id);
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; search?: string; adminId?: string; merchantId?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await typeService.getAll(filter, page, limit, {
      search: typeof query.search === "string" ? query.search : undefined,
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await typeService.get(req.params.id, filter);
    if (!result) return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    if (req.body.amountValue !== undefined) {
      const mode = String(req.body.amountMode || "fixed");
      const v = req.body.amountValue;
      if (v !== undefined && (isNaN(Number(v)) || Number(v) < 0 || (mode !== "fixed" && Number(v) > 100))) {
        return res.json(error(Messages.MSG_SP_TYPE_INVALID_AMOUNT, Enums.ErrorCode.failed));
      }
    }
    if (invalidTax(req.body)) return res.json(error(Messages.MSG_SP_TYPE_INVALID_TAX, Enums.ErrorCode.failed));
    const result = await typeService.update(req.params.id, req.body, filter);
    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const deleteByID = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const deleted = await typeService.deleteByID(req.params.id, filter);
    if (!deleted) return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    return res.json(success(Messages.MSG_DELETE_SUCCESS, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, update, deleteByID };
