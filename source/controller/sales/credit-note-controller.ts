import { Request, Response } from "express";
import * as creditNoteService from "../../service/sales/credit-note-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.customerId || !req.body.originalInvoiceId || !req.body.warehouseId || !req.body.products?.length) {
      return res.json(missingError([["customerId", !req.body.customerId], ["originalInvoiceId", !req.body.originalInvoiceId], ["warehouseId", !req.body.warehouseId], ["products", !req.body.products?.length]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await creditNoteService.create(req.body, scope, resolveActorId(user));
    if (result.errorCode === "invoice_not_found") {
      return res.json(error(Messages.MSG_CREDIT_NOTE_INVOICE_NOT_FOUND, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "customer_mismatch") {
      return res.json(error(Messages.MSG_CREDIT_NOTE_CUSTOMER_MISMATCH, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "exceeds_line_qty") {
      return res.json(error(Messages.MSG_CREDIT_NOTE_EXCEEDS_INVOICE, Enums.ErrorCode.failed, result.overReturns));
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
      customerId?: string;
      status?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await creditNoteService.getAll(filter, page, limit, {
      search: query.search,
      customerId: query.customerId,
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
    const result = await creditNoteService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_CREDIT_NOTE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getReturnableLines = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await creditNoteService.getReturnableLines(req.params.invoiceId, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_SALE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, { invoice: result.invoice, lines: result.lines }));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const updateStatus = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.status) {
      return res.json(missingError([["status", !req.body.status]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await creditNoteService.updateStatus(req.params.id, req.body.status, filter, resolveActorId(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_CREDIT_NOTE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "maker_checker") {
      return res.json(error(Messages.MSG_MAKER_CHECKER, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_CREDIT_NOTE_STATUS, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, getReturnableLines, updateStatus };
