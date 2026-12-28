import { Request, Response } from "express";
import mongoose from "mongoose";
import { AccountModel } from "../../model/account/account-model";
import { getAccountHistory } from "../../service/account/account-event-service";
import * as Enums from "../../utility/helper/constants/enum";
import { Messages } from "../../utility/helper/constants/message";
import { error, pagination } from "../../utility/helper/common";
import { errorText } from "../../utility/helper/error-text";

/** GET /admin/:id/history and /merchant/:id/history. An Admin sees only its own merchants. */
export const accountHistory = (kind: "admin" | "merchant") => async (req: Request, res: Response): Promise<Response> => {
  try {
    const id = String(req.params.id);
    const account = mongoose.Types.ObjectId.isValid(id)
      ? await AccountModel.findOne({ _id: id, role: kind === "admin" ? Enums.AccountRole.admin : Enums.AccountRole.merchant }).select("adminId").lean()
      : null;
    if (!account) return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    if (req.user?.role === Enums.AccountRole.admin && String(account.adminId || "") !== String(req.user.id)) {
      return res.json(error(Messages.MSG_USER_IS_NOT_AUTHORIZED, Enums.ErrorCode.no_access));
    }
    const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit)) || 10));
    const result = await getAccountHistory(id, kind, page, limit);
    return res.json(pagination(result.rows, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

/** Why an account is being switched on / off / unlocked (required). */
export const reasonOf = (req: Request): string | null => {
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  return reason.length >= 3 && reason.length <= 300 ? reason : null;
};
