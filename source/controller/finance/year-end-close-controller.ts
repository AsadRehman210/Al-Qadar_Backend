import { Request, Response } from "express";
import { requireReason } from "../../service/finance/journal-service";
import * as yearEndService from "../../service/finance/year-end-close-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveBooksScope, buildScopeFilter, buildBooksFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const preview = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { fromDate?: string; toDate?: string; adminId?: string; merchantId?: string };
    const scope = resolveBooksScope(user, query);
    const result = await yearEndService.getPreview(scope, String(query.fromDate || ""), String(query.toDate || ""));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { fromDate, toDate } = req.body;
    if (!fromDate || !toDate) return res.json(missingError([["fromDate", !fromDate], ["toDate", !toDate]]));
    const user = req.user as RequestUser;
    const scope = resolveBooksScope(user, req.body);
    const result = await yearEndService.create(req.body, scope, resolveActorId(user));
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; adminId?: string; merchantId?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);
    const filter = buildScopeFilter(user, query);
    const result = await yearEndService.getAll(filter, page, limit);
    if (!result.result.length) return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const reverse = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildBooksFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await yearEndService.reverse(req.params.id, filter, resolveActorId(user), requireReason(req.body?.reason));
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { preview, create, getAll, reverse };
