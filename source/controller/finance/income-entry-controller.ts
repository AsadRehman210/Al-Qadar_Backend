import { requireReason } from "../../service/finance/journal-service";
import { Request, Response } from "express";
import * as incomeEntryService from "../../service/finance/income-entry-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { validateDateRange } from "../../utility/helper/input-guard";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveBooksScope, buildScopeFilter, buildBooksFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { date, source, amount, bankAccountId, revenueAccountId } = req.body;
    if (!date || !source || !amount || !bankAccountId || !revenueAccountId) {
      return res.json(missingError([["date", !date], ["source", !source], ["amount", !amount], ["bankAccountId", !bankAccountId], ["revenueAccountId", !revenueAccountId]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveBooksScope(user, req.body);
    const result = await incomeEntryService.create(req.body, scope, user.id);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_BANK_ACCOUNT_NOT_EXIST, Enums.ErrorCode.not_exist));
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
      fromDate?: string;
      toDate?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await incomeEntryService.getAll(filter, page, limit, {
      search: query.search,
      ...validateDateRange(query.fromDate, query.toDate),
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
    const result = await incomeEntryService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const voidEntry = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildBooksFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await incomeEntryService.voidEntry(req.params.id, filter, resolveActorId(user), requireReason(req.body?.reason));
    if (result.errorCode === "not_found") return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, voidEntry };
