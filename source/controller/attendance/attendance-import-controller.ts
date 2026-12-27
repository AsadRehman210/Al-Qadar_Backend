import { Request, Response } from "express";
import * as importService from "../../service/attendance/attendance-import-service";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const importPunches = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body || {});
    const result = await importService.importPunches(req.body || {}, scope, user.id);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { importPunches };
