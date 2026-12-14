import { invalid, assertAllInTenant, notInFuture } from "../../utility/helper/input-guard";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { Request, Response } from "express";
import * as journalService from "../../service/finance/journal-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { assertPostableAccounts } from "../../utility/helper/control-accounts";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { date, memo, lines } = req.body as {
      date?: string;
      memo?: string;
      lines?: { accountId: string; debit: number; credit: number }[];
    };
    if (!date) {
      return res.json(missingError([["date", true]]));
    }
    if (!Array.isArray(lines) || lines.length < 2) {
      return res.json(error("A journal entry needs at least two lines (one debit and one credit).", Enums.ErrorCode.failed));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    // Manual entries: every line is one-sided and non-negative, the date is
    // real and not in the future, and every account is this tenant's own (QA C1/M5).
    notInFuture(date, "Journal date");
    lines.forEach((l, i) => {
      const dr = Number(l.debit) || 0;
      const cr = Number(l.credit) || 0;
      if (dr < 0 || cr < 0) invalid(`Line ${i + 1}: amounts cannot be negative.`);
      if (dr > 0 && cr > 0) invalid(`Line ${i + 1}: enter either a debit or a credit, not both.`);
      if (dr === 0 && cr === 0) invalid(`Line ${i + 1}: enter a debit or a credit amount.`);
    });
    await assertAllInTenant(ChartOfAccountModel, lines.map((l) => l.accountId), scope, "Account");
    await assertPostableAccounts(lines.map((l) => l.accountId), scope);
    const journal = await journalService.createJournalEntry({
      tenant: scope,
      createdBy: resolveActorId(user),
      date: new Date(date),
      memo,
      lines,
      isManual: true,
    });
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, { id: String(journal._id), journalNo: journal.journalNo }));
  } catch (err: any) {
    if (err.message && err.message.includes("not balanced")) {
      return res.json(error(Messages.MSG_JOURNAL_NOT_BALANCED, Enums.ErrorCode.failed));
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
      fromDate?: string;
      toDate?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await journalService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
      fromDate: query.fromDate,
      toDate: query.toDate,
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err: any) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err.message));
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
  } catch (err: any) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err.message));
  }
};

const reverse = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const reversal = await journalService.reverseManual(req.params.id, filter, resolveActorId(user));
    if (!reversal) return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, { id: String(reversal._id), journalNo: reversal.journalNo }));
  } catch (err: any) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err.message));
  }
};

export { create, getAll, get, reverse };
