import { Request, Response } from "express";
import * as requestService from "../../service/attendance/attendance-request-service";
import { success, error, pagination } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, TenantScope } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";
import { attendanceError } from "./attendance-controller";

type Outcome = { errorCode: string; id: string | null };

const write = (run: (req: Request, user: RequestUser, scope: TenantScope) => Promise<Outcome>) =>
  async (req: Request, res: Response): Promise<Response> => {
    try {
      const user = req.user as RequestUser;
      const outcome = await run(req, user, resolveTenantScope(user, req.body || {}));
      const refused = attendanceError(outcome.errorCode);
      if (refused) return res.json(error(refused.message, refused.code));
      return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, { id: outcome.id }));
    } catch (err) {
      return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
    }
  };

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; status?: string; adminId?: string; merchantId?: string };
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 10));
    const { totalCount, result } = await requestService.getAll(user, buildScopeFilter(user, query), resolveTenantScope(user, query), {
      status: typeof query.status === "string" ? query.status : undefined,
      page,
      limit,
    });
    return res.json(pagination(result, totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const create = write((req, user, scope) => requestService.create(req.body, user, scope));
const managerApprove = write((req, _user, scope) => requestService.managerDecide(req.params.id, true, scope, req.body?.comments));
const managerReject = write((req, _user, scope) => requestService.managerDecide(req.params.id, false, scope, req.body?.comments));
const hrApprove = write((req, user, scope) => requestService.hrDecide(req.params.id, true, user, scope, req.body?.comments));
const hrReject = write((req, user, scope) => requestService.hrDecide(req.params.id, false, user, scope, req.body?.comments));
const cancel = write((req, user, scope) => requestService.cancel(req.params.id, user, scope));

export { getAll, create, managerApprove, managerReject, hrApprove, hrReject, cancel };
