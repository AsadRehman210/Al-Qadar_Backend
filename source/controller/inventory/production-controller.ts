import { requireReason } from "../../service/finance/journal-service";
import { Request, Response } from "express";
import * as productionService from "../../service/inventory/production-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const describeShortages = (shortages: productionService.ProductionShortage[] | undefined): string => {
  const detail = (shortages || [])
    .map((s) => `${s.variantId}@${s.warehouseId}: ${s.available} available, requested ${s.requested}`)
    .join("; ");
  return detail ? `${Messages.MSG_INSUFFICIENT_STOCK} ${detail}` : Messages.MSG_INSUFFICIENT_STOCK;
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const hasOutput =
      req.body.outputVariantId &&
      ((Array.isArray(req.body.outputLines) && req.body.outputLines.length > 0) || req.body.outputQuantity);
    const hasRaw =
      req.body.quarantineLotId ||
      (Array.isArray(req.body.rawLines) && req.body.rawLines.length > 0);
    if (!hasOutput || !hasRaw) {
      return res.json(missingError([["hasOutput", !hasOutput], ["hasRaw", !hasRaw]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await productionService.create(req.body, scope, user.id);
    if (result.errorCode === "invalid") {
      return res.json(error("Add at least one raw material and one output product, each with a warehouse and a quantity greater than zero.", Enums.ErrorCode.failed));
    }
    if (result.errorCode === "warehouse_not_found") {
      return res.json(error(Messages.MSG_PRODUCTION_WAREHOUSE_NOT_FOUND, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "variant_not_found") {
      return res.json(error(Messages.MSG_PRODUCTION_VARIANT_NOT_FOUND, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "lot_not_found") {
      return res.json(error(Messages.MSG_QUARANTINE_LOT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "insufficient_quarantine") {
      return res.json(error(Messages.MSG_QUARANTINE_INSUFFICIENT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "warehouse_mismatch") {
      return res.json(error(Messages.MSG_QUARANTINE_WAREHOUSE_MISMATCH, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "insufficient_stock") {
      return res.json(error(describeShortages(result.shortages), Enums.ErrorCode.failed));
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
      status?: string;
      warehouseId?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await productionService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
      warehouseId: query.warehouseId,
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
    const result = await productionService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_PRODUCTION_ORDER_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await productionService.update(req.params.id, req.body, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PRODUCTION_ORDER_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_PRODUCTION_STATUS, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "invalid") {
      return res.json(error("Add at least one raw material and one output product, each with a warehouse and a quantity greater than zero.", Enums.ErrorCode.failed));
    }
    if (result.errorCode === "warehouse_not_found") {
      return res.json(error(Messages.MSG_PRODUCTION_WAREHOUSE_NOT_FOUND, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "lot_not_found") {
      return res.json(error(Messages.MSG_QUARANTINE_LOT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "insufficient_quarantine") {
      return res.json(error(Messages.MSG_QUARANTINE_INSUFFICIENT, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "warehouse_mismatch") {
      return res.json(error(Messages.MSG_QUARANTINE_WAREHOUSE_MISMATCH, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "insufficient_stock") {
      return res.json(error(describeShortages(result.shortages), Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const complete = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await productionService.complete(req.params.id, filter, user.id);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PRODUCTION_ORDER_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_PRODUCTION_STATUS, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "insufficient_stock") {
      return res.json(error(describeShortages(result.shortages), Enums.ErrorCode.failed));
    }
    if (result.errorCode === "lot_not_found") {
      return res.json(error(Messages.MSG_QUARANTINE_LOT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "insufficient_quarantine") {
      return res.json(error(Messages.MSG_QUARANTINE_INSUFFICIENT, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const reverse = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await productionService.reverse(req.params.id, filter, user.id, requireReason(req.body?.reason));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PRODUCTION_ORDER_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_PRODUCTION_STATUS, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "output_consumed") {
      return res.json(error(Messages.MSG_PRODUCTION_OUTPUT_CONSUMED, Enums.ErrorCode.failed));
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
    const result = await productionService.deleteByID(req.params.id, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PRODUCTION_ORDER_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_PRODUCTION_STATUS, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, update, complete, reverse, deleteByID };
