import { Request, Response } from "express";
import * as approvalsService from "../../service/approvals/approvals-service";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { ownEmployeeId } from "../../utility/helper/own-data";
import { errorText } from "../../utility/helper/error-text";

// GET /approvals/pending?bucket=manager|hr&page=&limit=
const getPending = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    // A self-service login only ever decides on its own reports, never as HR.
    const own = ownEmployeeId(user);
    const bucket = own || req.query.bucket === "manager" ? "manager" : "hr";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const selfEmployeeId = user.isSubUser && user.employeeId ? String(user.employeeId) : null;
    const data = await approvalsService.getPending(filter, bucket, page, limit, selfEmployeeId, user.isSubUser ? user.permissions || [] : null);
    return res.json(
      success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, {
        result: data.result,
        total_records: data.totalCount,
        counts: own ? { ...data.counts, hr: 0 } : data.counts,
        page,
        limit,
      })
    );
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { getPending };
