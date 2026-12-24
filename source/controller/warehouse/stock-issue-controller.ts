import { requireReason } from "../../service/finance/journal-service";
import { Request, Response } from "express";
import * as stockIssueService from "../../service/warehouse/stock-issue-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.warehouseId || !req.body.items?.length) {
      return res.json(missingError([["warehouseId", !req.body.warehouseId], ["items", !req.body.items?.length]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await stockIssueService.create(req.body, scope, user.id);
    if (result.errorCode === "warehouse_not_found") {
      return res.json(error(Messages.MSG_STOCK_ISSUE_WAREHOUSE_NOT_FOUND, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "insufficient_stock") {
      return res.json(error(Messages.MSG_INSUFFICIENT_STOCK, Enums.ErrorCode.failed, result.shortages));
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
      warehouseId?: string;
      issueType?: string;
      status?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await stockIssueService.getAll(filter, page, limit, {
      search: query.search,
      warehouseId: query.warehouseId,
      issueType: query.issueType,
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
    const result = await stockIssueService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_STOCK_ISSUE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const reverse = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await stockIssueService.reverse(req.params.id, filter, user.id, requireReason(req.body?.reason));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_STOCK_ISSUE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_STOCK_ISSUE_STATUS, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "missing_batch") {
      return res.json(error(Messages.MSG_STOCK_ISSUE_MISSING_BATCH, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, reverse };
