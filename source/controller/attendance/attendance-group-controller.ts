import { Request, Response } from "express";
import * as groupService from "../../service/attendance/attendance-group-service";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, RequestUser, TenantScope } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

// Every endpoint differs only in what it asks the service for.
const handle = (message: string, run: (req: Request, scope: TenantScope) => Promise<unknown>) =>
  async (req: Request, res: Response): Promise<Response> => {
    try {
      const scope = resolveTenantScope(req.user as RequestUser, req.method === "GET" ? req.query : req.body);
      return res.json(success(message, Enums.ErrorCode.success, await run(req, scope)));
    } catch (err) {
      return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
    }
  };

const getAll = handle(Messages.MSG_LIST, (_req, scope) => groupService.getAll(scope));
const getMembers = handle(Messages.MSG_LIST, (req, scope) => groupService.getMembers(req.params.id, scope));
const create = handle(Messages.MSG_SAVED, (req, scope) => groupService.create(req.body, scope, (req.user as RequestUser).id));
const update = handle(Messages.MSG_SAVED, (req, scope) => groupService.update(req.params.id, req.body, scope));
const addMembers = handle(Messages.MSG_SAVED, (req, scope) => groupService.addMembers(req.params.id, req.body, scope));
const setOwnSchedule = handle(Messages.MSG_SAVED, (req, scope) =>
  groupService.setOwnSchedule(req.params.employeeId, req.body.ownSchedule === true, scope)
);

export { getAll, getMembers, create, update, addMembers, setOwnSchedule };
