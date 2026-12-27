import { Request, Response } from "express";
import * as deviceService from "../../service/attendance/attendance-device-service";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const handle = (message: string, run: (user: RequestUser, req: Request) => Promise<unknown>) => async (req: Request, res: Response): Promise<Response> => {
  try {
    return res.json(success(message, Enums.ErrorCode.success, await run(req.user as RequestUser, req)));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export const getAll = handle(Messages.MSG_DATA_FOUND, (user) => deviceService.getAll(user));
export const create = handle(Messages.MSG_SAVED, (user, req) => deviceService.create(user, req.body || {}));
export const update = handle(Messages.MSG_SAVED, (user, req) => deviceService.update(user, String(req.params.id), req.body || {}));
export const renewKey = handle(Messages.MSG_SAVED, (user, req) => deviceService.renewKey(user, String(req.params.id)));
export const remove = handle(Messages.MSG_SAVED, (user, req) => deviceService.remove(user, String(req.params.id)));
export const getUnmatched = handle(Messages.MSG_DATA_FOUND, (user, req) => deviceService.getUnmatched(user, String(req.params.id)));
export const retryUnmatched = handle(Messages.MSG_SAVED, (user, req) => deviceService.retryUnmatched(user, String(req.params.id)));
