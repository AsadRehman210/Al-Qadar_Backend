import { Request, Response } from "express";
import {
  login as loginService,
  getSession as getSessionService,
  requestPasswordResetOtp,
  verifyPasswordResetOtp,
  resetPasswordWithOtp,
  endSessions,
} from "../../service/auth/auth-service";
import { RequestUser } from "../../utility/helper/tenant-scope";
import { success, error, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import { requestLang } from "../../utility/i18n/translate";
import * as Enums from "../../utility/helper/constants/enum";
import { credentialsError } from "../../utility/helper/credentials";
import { errorText } from "../../utility/helper/error-text";

const login = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { email, password, portal } = req.body;

    if (!email || !password) {
      return res.json(error(Messages.MSG_EMAIL_PASSWORD_REQUIRED, Enums.ErrorCode.failed));
    }
    if (typeof email !== "string" || typeof password !== "string") {
      return res.json(error("Email and password must be text.", Enums.ErrorCode.failed));
    }

    const allowedPortals = Object.values(Enums.AccountRole);
    const requestedPortal = portal && allowedPortals.includes(portal) ? (portal as Enums.AccountRole) : undefined;

    const result = await loginService(email, password, requestedPortal);

    if (result.errorCode === Enums.ErrorCode.success) {
      return res.json(success(result.message, result.errorCode, result.result));
    }
    return res.json(error(result.message, result.errorCode));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const me = async (req: Request, res: Response): Promise<Response> => {
  try {
    const result = await getSessionService(req.user as RequestUser);
    if (result.errorCode === Enums.ErrorCode.success) {
      return res.json(success(result.message, result.errorCode, result.result));
    }
    return res.json(error(result.message, result.errorCode));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const logout = async (req: Request, res: Response): Promise<Response> => {
  try {
    await endSessions(req.user as RequestUser);
    return res.json(success(Messages.MSG_LOGOUT_SUCCESS, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_LOGOUT_FAILED, Enums.ErrorCode.exception, errorText(err)));
  }
};

const forgotPassword = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.json(missingError([["email", !email]]));
    }
    if (typeof email !== "string") {
      return res.json(error("Invalid input: values must be text.", Enums.ErrorCode.failed));
    }
    const result = await requestPasswordResetOtp(email, requestLang(req) || "en");
    if (result.errorCode === Enums.ErrorCode.success) {
      return res.json(success(result.message, result.errorCode));
    }
    return res.json(error(result.message, result.errorCode));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const verifyOtp = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      return res.json(missingError([["email", !email], ["otp", !otp]]));
    }
    if (typeof email !== "string" || (typeof otp !== "string" && typeof otp !== "number")) {
      return res.json(error("Invalid input: values must be text.", Enums.ErrorCode.failed));
    }
    const result = await verifyPasswordResetOtp(email, String(otp));
    if (result.errorCode === Enums.ErrorCode.success) {
      return res.json(success(result.message, result.errorCode));
    }
    return res.json(error(result.message, result.errorCode));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const resetPassword = async (req: Request, res: Response): Promise<Response> => {
  try {
    const credErr = credentialsError(req.body);
    if (credErr) return res.json(error(credErr, Enums.ErrorCode.failed));
    const { email, otp, password } = req.body;
    if (!email || !otp || !password) {
      return res.json(missingError([["email", !email], ["otp", !otp], ["password", !password]]));
    }
    if (typeof email !== "string" || (typeof otp !== "string" && typeof otp !== "number") || typeof password !== "string") {
      return res.json(error("Invalid input: values must be text.", Enums.ErrorCode.failed));
    }
    const result = await resetPasswordWithOtp(email, String(otp), password);
    if (result.errorCode === Enums.ErrorCode.success) {
      return res.json(success(result.message, result.errorCode));
    }
    return res.json(error(result.message, result.errorCode));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { login, me, logout, forgotPassword, verifyOtp, resetPassword };
