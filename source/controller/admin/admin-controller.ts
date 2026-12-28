import { reasonOf } from "../account/account-history";
import mongoose from "mongoose";
import { AccountModel } from "../../model/account/account-model";
import { Request, Response } from "express";
import {
  createAdmin,
  getAll,
  get,
  getSummary,
  update,
  activateAdmin,
  deactivateAdmin,
  unlockAdmin,
  unlockOpeningStockAdmin,
  recordPayment,
  getPaymentHistory,
} from "../../service/admin/admin-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { portalExpiryError, paymentInputError } from "../../utility/helper/payment-expiry";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { credentialsError, profileTextError } from "../../utility/helper/credentials";
import { publicLogoPath, removeStoredLogo } from "../../utility/helper/logo-upload";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const credErr = credentialsError(req.body);
    if (credErr) return res.json(error(credErr, Enums.ErrorCode.failed));
    const textErr = profileTextError(req.body);
    if (textErr) return res.json(error(textErr, Enums.ErrorCode.failed));
    const { name, email, password, themeColor } = req.body;
    if (!name || !email || !password) {
      return res.json(missingError([["name", !name], ["email", !email], ["password", !password]]));
    }
    // No expiry date = no portal access (see isPaymentExpired), so an account
    // created without one could never log in. Must be today or later.
    const expiryError = portalExpiryError(req.body.portalExpiryDate);
    if (expiryError) {
      return res.json(error(expiryError, Enums.ErrorCode.failed));
    }
    if (themeColor && !/^#[0-9a-fA-F]{6}$/.test(themeColor)) {
      return res.json(error(Messages.MSG_INVALID_THEME_COLOR, Enums.ErrorCode.failed));
    }

    const createdById = req.user?.id as string;
    const logoUrl = req.file ? publicLogoPath(req.file) : undefined;
    const result = await createAdmin(
      logoUrl ? { ...req.body, logoUrl } : req.body,
      createdById
    );

    if (result.errorCode !== Enums.ErrorCode.success && logoUrl) {
      removeStoredLogo(logoUrl);
    }

    if (result.errorCode === Enums.ErrorCode.duplicate_entry) {
      return res.json(error(Messages.MSG_DUPLICATE_EMAIL_PHONE, Enums.ErrorCode.duplicate_entry));
    }
    if (result.errorCode === Enums.ErrorCode.success) {
      return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
    }
    return res.json(error(Messages.MSG_SOME_ERROR_OCCURED, Enums.ErrorCode.failed));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAllAdmins = async (req: Request, res: Response): Promise<Response> => {
  try {
    const query = req.query as { page?: string; limit?: string; search?: string; status?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const result = await getAll(page, limit, { search: query.search, status: query.status });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAdminSummary = async (_req: Request, res: Response): Promise<Response> => {
  try {
    const result = await getSummary();
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAdmin = async (req: Request, res: Response): Promise<Response> => {
  try {
    const result = await get(req.params.id);
    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const updateAdmin = async (req: Request, res: Response): Promise<Response> => {
  try {
    const credErr = credentialsError(req.body);
    if (credErr) return res.json(error(credErr, Enums.ErrorCode.failed));
    const textErr = profileTextError(req.body);
    if (textErr) return res.json(error(textErr, Enums.ErrorCode.failed));
    if (typeof req.body.email === "string" && mongoose.Types.ObjectId.isValid(req.params.id)) {
      const current = await AccountModel.findById(req.params.id).select("email").lean();
      if (current && String(current.email).toLowerCase() !== req.body.email.trim().toLowerCase()) {
        return res.json(error("Email is the login identity and cannot be changed.", Enums.ErrorCode.failed));
      }
    }
    const logoUrl = req.file ? publicLogoPath(req.file) : undefined;
    const result = await update(req.params.id, logoUrl ? { ...req.body, logoUrl } : req.body);
    if (result.errorCode !== Enums.ErrorCode.success && logoUrl) {
      removeStoredLogo(logoUrl);
    }
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const activate = async (req: Request, res: Response): Promise<Response> => {
  try {
    const reason = reasonOf(req);
    if (!reason) return res.json(error(Messages.MSG_REASON_REQUIRED, Enums.ErrorCode.failed));
    const result = await activateAdmin(req.params.id, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const deactivate = async (req: Request, res: Response): Promise<Response> => {
  try {
    const reason = reasonOf(req);
    if (!reason) return res.json(error(Messages.MSG_REASON_REQUIRED, Enums.ErrorCode.failed));
    const result = await deactivateAdmin(req.params.id, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const unlock = async (req: Request, res: Response): Promise<Response> => {
  try {
    const reason = reasonOf(req);
    if (!reason) return res.json(error(Messages.MSG_REASON_REQUIRED, Enums.ErrorCode.failed));
    const result = await unlockAdmin(req.params.id, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === Enums.ErrorCode.failed) {
      return res.json(error(Messages.MSG_ACCOUNT_NOT_LOCKED, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_ACCOUNT_UNLOCKED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const unlockOpeningStock = async (req: Request, res: Response): Promise<Response> => {
  try {
    const reason = reasonOf(req);
    if (!reason) return res.json(error(Messages.MSG_REASON_REQUIRED, Enums.ErrorCode.failed));
    const result = await unlockOpeningStockAdmin(req.params.id, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === Enums.ErrorCode.failed) {
      return res.json(error(Messages.MSG_OPENING_STOCK_NOT_IMPORTED, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_OPENING_STOCK_UNLOCKED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const addPayment = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.amount || !req.body.date || !req.body.expiryDate) {
      return res.json(missingError([["amount", !req.body.amount], ["date", !req.body.date], ["expiryDate", !req.body.expiryDate]]));
    }
    const paymentErr = paymentInputError(req.body);
    if (paymentErr) {
      return res.json(error(paymentErr, Enums.ErrorCode.failed));
    }
    const recorder = { id: req.user?.id as string };
    const result = await recordPayment(req.params.id, req.body, recorder);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getPayments = async (req: Request, res: Response): Promise<Response> => {
  try {
    const result = await getPaymentHistory(req.params.id);
    if (!result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_LIST, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAllAdmins, getAdminSummary, getAdmin, updateAdmin, activate, deactivate, unlock, unlockOpeningStock, addPayment, getPayments };
