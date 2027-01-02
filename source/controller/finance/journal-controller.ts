import { Request, Response } from "express";
import * as journalService from "../../service/finance/journal-service";
import { success, error, pagination } from "../../utility/helper/common";
import { validateDateRange } from "../../utility/helper/input-guard";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

// Manual journal entries are closed: every journal is posted automatically by
// the finance document behind it (invoice, payment, expense, income, payroll,
// ...) and is reversed from that document, with a reason. The route stays
// only to give older screens a clear answer.
const create = async (_req: Request, res: Response): Promise<Response> =>
  res.json(error(Messages.MSG_MANUAL_JOURNAL_DISABLED, Enums.ErrorCode.failed));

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
      fromDate?: string;
      toDate?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await journalService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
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
    const result = await journalService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_JOURNAL_ENTRY_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const reason = journalService.requireReason(req.body?.reason);
    const reversal = await journalService.reverseManual(req.params.id, filter, resolveActorId(user), reason);
    if (!reversal) return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, { id: String(reversal._id), journalNo: reversal.journalNo }));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, reverse };
