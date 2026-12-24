import { Request, Response } from "express";
import * as categoryService from "../../service/inventory/category-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.name) {
      return res.json(missingError([["name", !req.body.name]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await categoryService.create(req.body, scope, user.id);
    if (result.errorCode === "duplicate_name") {
      return res.json(error(Messages.MSG_CATEGORY_NAME_EXISTS, Enums.ErrorCode.duplicate_entry));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.json(error(Messages.MSG_CATEGORY_NAME_EXISTS, Enums.ErrorCode.duplicate_entry));
    }
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err.message));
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
      status?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await categoryService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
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
    const result = await categoryService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_CATEGORY_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await categoryService.update(req.params.id, req.body, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_CATEGORY_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "duplicate_name") {
      return res.json(error(Messages.MSG_CATEGORY_NAME_EXISTS, Enums.ErrorCode.duplicate_entry));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.json(error(Messages.MSG_CATEGORY_NAME_EXISTS, Enums.ErrorCode.duplicate_entry));
    }
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err.message));
  }
};

const deleteByID = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await categoryService.deleteByID(req.params.id, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_CATEGORY_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "has_products") {
      return res.json(error(Messages.MSG_CATEGORY_HAS_PRODUCTS, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "has_stock_history") {
      return res.json(error(Messages.MSG_CATEGORY_HAS_STOCK_HISTORY, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_DELETE_SUCCESS, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, update, deleteByID };
