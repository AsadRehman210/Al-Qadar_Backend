import { Request, Response } from "express";
import * as reviewService from "../../service/attendance/attendance-review-service";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { buildScopeFilter, resolveTenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import { getUnmarkedAbsentDays } from "../../service/attendance/unmarked-absence-service";
import { errorText } from "../../utility/helper/error-text";

const getReview = async (req: Request, res: Response): Promise<Response> => {
  try {
    const scope = resolveTenantScope(req.user as RequestUser, req.query);
    const result = await reviewService.getReview(String(req.query.month || ""), scope);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getUnmarked = async (req: Request, res: Response): Promise<Response> => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    const filter = buildScopeFilter(req.user as RequestUser, req.query);
    const result = await getUnmarkedAbsentDays(String(req.params.employeeId), year, filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { getReview, getUnmarked };
