import { Request, Response } from "express";
import * as bankAccountService from "../../service/finance/bank-account-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveBooksScope, buildScopeFilter, buildBooksFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.name || !req.body.type) {
      return res.json(missingError([["name", !req.body.name], ["type", !req.body.type]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveBooksScope(user, req.body);
    const result = await bankAccountService.create(req.body, scope, user.id);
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
      status?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await bankAccountService.getAll(filter, page, limit, {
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
    const result = await bankAccountService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_BANK_ACCOUNT_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await bankAccountService.update(req.params.id, req.body, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_BANK_ACCOUNT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const postEntry = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { date, type, amount, targetBankAccountId, description, reference } = req.body as {
      date?: string;
      type?: string;
      amount?: number;
      targetBankAccountId?: string;
      description?: string;
      reference?: string;
    };
    // Free-form deposit/withdrawal with a user-picked ledger account no longer
    // exists — every type has a fixed other side (see BANK_ENTRY_TYPES).
    if (type && !bankAccountService.isBankEntryType(type)) {
      return res.json(
        error(
          `Invalid entry type. Use ${["transfer", ...Object.keys(bankAccountService.BANK_ENTRY_TYPES)].join(", ")}.`,
          Enums.ErrorCode.failed
        )
      );
    }
    if (!date || !type || !amount || (type === "transfer" && !targetBankAccountId)) {
      return res.json(missingError([["date", !date], ["type", !type], ["amount", !amount], ...(type === "transfer" ? [["targetBankAccountId", !targetBankAccountId] as [string, boolean]] : [])]));
    }

    const user = req.user as RequestUser;
    const scope = resolveBooksScope(user, req.body);
    const result = await bankAccountService.postEntry(
      req.params.id,
      { date: new Date(date), type: type as any, amount, targetBankAccountId, description, reference },
      scope,
      user.id
    );

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_BANK_ACCOUNT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success));
  } catch (err) {
    if (errorText(err) && errorText(err).includes("not balanced")) {
      return res.json(error(Messages.MSG_JOURNAL_NOT_BALANCED, Enums.ErrorCode.failed));
    }
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const setOpeningBalance = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveBooksScope(user, req.body);
    const result = await bankAccountService.setOpeningBalance(
      req.params.id,
      { amount: req.body.amount, date: req.body.date },
      scope,
      user.id
    );
    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_BANK_ACCOUNT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, update, postEntry, setOpeningBalance };
