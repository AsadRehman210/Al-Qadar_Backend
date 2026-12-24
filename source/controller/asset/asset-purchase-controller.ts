import { Request, Response } from "express";
import * as assetPurchaseService from "../../service/asset/asset-purchase-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { requireReason } from "../../service/finance/journal-service";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const ERROR_MESSAGE: Record<string, string> = {
  not_found: Messages.MSG_ASSET_PURCHASE_NOT_EXIST,
  already_posted: Messages.MSG_ASSET_PURCHASE_ALREADY_POSTED,
  not_posted: Messages.MSG_ASSET_PURCHASE_NOT_POSTED,
  category_required: Messages.MSG_ASSET_CATEGORY_REQUIRED_FOR_CAPITALIZE,
  invalid_status: "This action is not allowed for the asset purchase's current status.",
  exceeds_balance: Messages.MSG_PAYMENT_EXCEEDS_BALANCE,
  invalid_paid_amount: "Paid amount is not valid: for a Partial payment it must be more than zero and less than the total; for Cleared it must cover the full total.",
  bank_account_required: "Select a bank/cash account (linked to the Chart of Accounts) to record this payment.",
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.supplierId || !req.body.lines?.length) {
      return res.json(missingError([["supplierId", !req.body.supplierId], ["lines", !req.body.lines?.length]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await assetPurchaseService.create(req.body, scope, resolveActorId(user));
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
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
      supplierId?: string;
      status?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);
    const filter = buildScopeFilter(user, query);
    const result = await assetPurchaseService.getAll(filter, page, limit, {
      search: query.search,
      supplierId: query.supplierId,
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
    const result = await assetPurchaseService.get(req.params.id, filter);
    if (!result) {
      return res.json(error(Messages.MSG_ASSET_PURCHASE_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await assetPurchaseService.update(req.params.id, req.body, filter);
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_PURCHASE_NOT_EXIST, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const post = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetPurchaseService.post(req.params.id, filter, resolveActorId(user));
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const addPayment = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.date || !req.body.amount) {
      return res.json(missingError([["date", !req.body.date], ["amount", !req.body.amount]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetPurchaseService.addPayment(req.params.id, req.body, filter, resolveActorId(user));
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const reversePayment = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const reason = requireReason(req.body?.reason);
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetPurchaseService.reversePayment(req.params.id, req.params.paymentId, filter, resolveActorId(user), reason);
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const voidPurchase = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const reason = requireReason(req.body?.reason);
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetPurchaseService.voidPurchase(req.params.id, filter, resolveActorId(user), reason);
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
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
    const errorCode = await assetPurchaseService.deleteByID(req.params.id, filter);
    if (errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[errorCode] || Messages.MSG_ASSET_PURCHASE_NOT_EXIST, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_DELETE_SUCCESS, Enums.ErrorCode.success, null));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, update, post, addPayment, reversePayment, voidPurchase, deleteByID };
