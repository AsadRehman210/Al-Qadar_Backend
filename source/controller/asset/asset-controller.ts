import { Request, Response } from "express";
import * as assetService from "../../service/asset/asset-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { requireReason } from "../../service/finance/journal-service";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const ERROR_MESSAGE: Record<string, string> = {
  not_found: Messages.MSG_ASSET_NOT_EXIST,
  category_not_found: Messages.MSG_ASSET_CATEGORY_NOT_EXIST,
  employee_not_found: Messages.MSG_EMPLOYEE_NOT_EXIST,
  already_disposed: Messages.MSG_ASSET_ALREADY_DISPOSED,
  already_assigned: Messages.MSG_ASSET_ALREADY_ASSIGNED,
  not_assigned: Messages.MSG_ASSET_NOT_ASSIGNED,
  maintenance_record_not_found: Messages.MSG_NO_RECORD,
  cost_locked: Messages.MSG_ASSET_COST_LOCKED,
  value_locked: Messages.MSG_ASSET_VALUE_LOCKED,
  invalid_amount: Messages.MSG_ASSET_INVALID_VALUATION_AMOUNT,
  below_salvage: Messages.MSG_ASSET_BELOW_SALVAGE,
  opening_value_required: Messages.MSG_ASSET_OPENING_VALUE_REQUIRED,
  purchase_value_required: Messages.MSG_ASSET_PURCHASE_VALUE_REQUIRED,
  exceeds_balance: Messages.MSG_PAYMENT_EXCEEDS_BALANCE,
  payment_not_applicable: "Payments can only be recorded for purchased or opening-balance assets.",
  bank_account_required: "Select an active bank/cash account (linked to the Chart of Accounts).",
  invalid_paid_amount: "Paid amount is not valid: for a Partial payment it must be more than zero and less than the total; for Cleared it must cover the full total.",
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.name || !req.body.categoryId) {
      return res.json(missingError([["name", !req.body.name], ["categoryId", !req.body.categoryId]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await assetService.create(req.body, scope, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.not_exist));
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
      page?: string; limit?: string; adminId?: string; merchantId?: string;
      search?: string; status?: string; categoryId?: string;       assignedToId?: string; location?: string; historyEmployeeId?: string; unassignedOnly?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    // limit=all → every asset (the asset reports need the whole register).
    const limit = query.limit === "all" ? 0 : !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await assetService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
      categoryId: query.categoryId,
      assignedToId: query.assignedToId,
      location: query.location,
      historyEmployeeId: query.historyEmployeeId,
      unassignedOnly: query.unassignedOnly === "true" || query.unassignedOnly === "1",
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
    const result = await assetService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await assetService.update(req.params.id, req.body, filter);

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const assign = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.employeeId) {
      return res.json(missingError([["employeeId", !req.body.employeeId]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.assign(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const returnAsset = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.returnAsset(req.params.id, req.body, filter);

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const addMaintenance = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.addMaintenance(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const updateMaintenance = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.updateMaintenance(req.params.id, req.params.recordId, req.body, filter);

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const updateInsurance = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.updateInsurance(req.params.id, req.body, filter);

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const transferLocation = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.location) {
      return res.json(missingError([["location", !req.body.location]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.transferLocation(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const addDocument = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.name) {
      return res.json(missingError([["name", !req.body.name]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.addDocument(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const removeDocument = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.removeDocument(req.params.id, req.params.docId, filter);

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const dispose = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.dispose(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_ASSET_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const addDisposalReceipt = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.date || !req.body.amount) {
      return res.json(missingError([["date", !req.body.date], ["amount", !req.body.amount]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.addDisposalReceipt(req.params.id, req.body, filter, resolveActorId(user));
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getSummary = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.getSummary(filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const postDepreciation = async (req: Request, res: Response): Promise<Response> => {
  try {
    const amount = Number(req.body.amount);
    if (!amount || amount <= 0) {
      return res.json(error(Messages.MSG_ASSET_INVALID_VALUATION_AMOUNT, Enums.ErrorCode.failed));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.postDepreciation(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const postAppreciation = async (req: Request, res: Response): Promise<Response> => {
  try {
    const amount = Number(req.body.amount);
    if (!amount || amount <= 0) {
      return res.json(error(Messages.MSG_ASSET_INVALID_VALUATION_AMOUNT, Enums.ErrorCode.failed));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.postAppreciation(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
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
    const result = await assetService.addPayment(req.params.id, req.body, filter, resolveActorId(user));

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
    const result = await assetService.reversePayment(req.params.id, req.params.paymentId, filter, resolveActorId(user), reason);
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const voidAsset = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const reason = requireReason(req.body?.reason);
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await assetService.voidAsset(req.params.id, filter, resolveActorId(user), reason);
    if (result.errorCode !== "success") {
      return res.json(error(ERROR_MESSAGE[result.errorCode] || Messages.MSG_INVALID_DATA, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getDistinctLocations = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; page?: string; limit?: string; search?: string };
    const filter = buildScopeFilter(user, query);
    // `page`/`limit` → paginated + searchable (location filter dropdown);
    // without them, every distinct location as before.
    if (query.page || query.limit) {
      const page = !query.page || isNaN(Number(query.page)) ? 1 : Math.max(1, Number(query.page));
      const limit = !query.limit || isNaN(Number(query.limit)) ? 50 : Math.max(1, Number(query.limit));
      const paged = await assetService.getDistinctLocationsPaged(
        filter,
        page,
        limit,
        typeof query.search === "string" ? query.search : undefined
      );
      return res.json(pagination(paged.result, paged.totalCount, page, limit));
    }
    const result = await assetService.getDistinctLocations(filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export {
  create,
  getAll,
  get,
  update,
  assign,
  returnAsset,
  addMaintenance,
  updateMaintenance,
  updateInsurance,
  transferLocation,
  addDocument,
  removeDocument,
  dispose,
  addDisposalReceipt,
  getDistinctLocations,
  getSummary,
  postDepreciation,
  postAppreciation,
  addPayment,
  reversePayment,
  voidAsset,
};
