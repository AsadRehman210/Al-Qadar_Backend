import { Request, Response } from "express";
import * as quarantineLotService from "../../service/inventory/quarantine-lot-service";
import { success, error, pagination } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { requireReason } from "../../service/finance/journal-service";
import { errorText } from "../../utility/helper/error-text";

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
    const result = await quarantineLotService.getAll(filter, page, limit, {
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
    const result = await quarantineLotService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_QUARANTINE_LOT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// Write off the rest of a not-for-sale lot (scrapped / destroyed) with a reason.
const dispose = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await quarantineLotService.dispose(req.params.id, requireReason(req.body?.reason), filter, user.id);
    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_QUARANTINE_LOT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "insufficient") {
      return res.json(error(Messages.MSG_QUARANTINE_NOTHING_TO_DISPOSE, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { getAll, get, dispose };
