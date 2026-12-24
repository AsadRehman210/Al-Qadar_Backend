import { Request, Response } from "express";
import * as chartOfAccountService from "../../service/finance/chart-of-account-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveBooksScope, buildScopeFilter, buildBooksFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.code || !req.body.name || !req.body.type) {
      return res.json(missingError([["code", !req.body.code], ["name", !req.body.name], ["type", !req.body.type]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveBooksScope(user, req.body);
    const result = await chartOfAccountService.create(req.body, scope, user.id);

    if (result.errorCode === "duplicate_entry") {
      return res.json(error(Messages.MSG_ACCOUNT_CODE_EXISTS, Enums.ErrorCode.duplicate_entry));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      merchantId?: string;
      search?: string;
      type?: string;
      status?: string;
      rootOnly?: string;
      excludeId?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await chartOfAccountService.getAll(filter, page, limit, {
      search: query.search,
      type: typeof query.type === "string" ? query.type : undefined,
      status: typeof query.status === "string" ? query.status : undefined,
      rootOnly: query.rootOnly === "true",
      excludeId: typeof query.excludeId === "string" ? query.excludeId : undefined,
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
    const result = await chartOfAccountService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_ACCOUNT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildBooksFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await chartOfAccountService.update(req.params.id, req.body, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_ACCOUNT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, update };
