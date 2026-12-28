import { reasonOf } from "../account/account-history";
import mongoose from "mongoose";
import { AccountModel } from "../../model/account/account-model";
import { Request, Response } from "express";
import {
  createMerchant,
  updateMerchant,
  linkToAdmin,
  unlinkFromAdmin,
  activateMerchant,
  deactivateMerchant,
  unlockMerchant,
  unlockOpeningStockMerchant,
  recordPayment,
  getPaymentHistory,
  canViewPayments,
  getAll,
  get,
  getSummary,
} from "../../service/merchant/merchant-service";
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
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
      return res.json(missingError([["name", !name], ["email", !email], ["password", !password]]));
    }
    // No expiry date = no portal access (see isPaymentExpired), so an account
    // created without one could never log in. Must be today or later.
    const expiryError = portalExpiryError(req.body.portalExpiryDate);
    if (expiryError) {
      return res.json(error(expiryError, Enums.ErrorCode.failed));
    }

    const creator = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const logoUrl = req.file ? publicLogoPath(req.file) : undefined;
    const result = await createMerchant(
      logoUrl ? { ...req.body, logoUrl } : req.body,
      creator
    );

    if (result.errorCode !== Enums.ErrorCode.success && logoUrl) {
      removeStoredLogo(logoUrl);
    }

    if (result.errorCode === Enums.ErrorCode.duplicate_entry) {
      return res.json(error(Messages.MSG_DUPLICATE_EMAIL_PHONE, Enums.ErrorCode.duplicate_entry));
    }
    if (result.errorCode === Enums.ErrorCode.invalid_id) {
      return res.json(error(Messages.MSG_ADMIN_NOT_EXIST, Enums.ErrorCode.invalid_id));
    }
    if (result.errorCode === Enums.ErrorCode.success) {
      return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
    }
    return res.json(error(Messages.MSG_SOME_ERROR_OCCURED, Enums.ErrorCode.failed));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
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
    const requester = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const logoUrl = req.file ? publicLogoPath(req.file) : undefined;
    const result = await updateMerchant(
      req.params.id,
      logoUrl ? { ...req.body, logoUrl } : req.body,
      requester
    );
    if (result.errorCode !== Enums.ErrorCode.success && logoUrl) {
      removeStoredLogo(logoUrl);
    }
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === Enums.ErrorCode.no_access) {
      return res.json(error(Messages.MSG_USER_IS_NOT_AUTHORIZED, Enums.ErrorCode.no_access));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const linkAdmin = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.adminId) {
      return res.json(missingError([["adminId", !req.body.adminId]]));
    }
    const result = await linkToAdmin(req.params.id, req.body.adminId);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === Enums.ErrorCode.invalid_id) {
      return res.json(error(Messages.MSG_ADMIN_NOT_EXIST, Enums.ErrorCode.invalid_id));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const unlinkAdmin = async (req: Request, res: Response): Promise<Response> => {
  try {
    const result = await unlinkFromAdmin(req.params.id);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await activateMerchant(req.params.id, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await deactivateMerchant(req.params.id, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const unlocker = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const result = await unlockMerchant(req.params.id, unlocker, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === Enums.ErrorCode.no_access) {
      return res.json(error(Messages.MSG_USER_IS_NOT_AUTHORIZED, Enums.ErrorCode.no_access));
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
    const unlocker = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const result = await unlockOpeningStockMerchant(req.params.id, unlocker, reason);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === Enums.ErrorCode.no_access) {
      return res.json(error(Messages.MSG_USER_IS_NOT_AUTHORIZED, Enums.ErrorCode.no_access));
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
    const recorder = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const result = await recordPayment(req.params.id, req.body, recorder);
    if (result.errorCode === Enums.ErrorCode.not_exist) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === Enums.ErrorCode.no_access) {
      return res.json(error(Messages.MSG_USER_IS_NOT_AUTHORIZED, Enums.ErrorCode.no_access));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getPayments = async (req: Request, res: Response): Promise<Response> => {
  try {
    const requester = { id: req.user?.id as string, role: req.user?.role as Enums.AccountRole };
    if (!(await canViewPayments(req.params.id, requester))) {
      return res.json(error(Messages.MSG_USER_IS_NOT_AUTHORIZED, Enums.ErrorCode.no_access));
    }
    const result = await getPaymentHistory(req.params.id);
    if (!result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_LIST, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAllMerchants = async (req: Request, res: Response): Promise<Response> => {
  try {
    const requester = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      search?: string;
      status?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const result = await getAll(requester, query, page, limit, {
      search: query.search,
      status: query.status,
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getMerchantSummary = async (req: Request, res: Response): Promise<Response> => {
  try {
    const requester = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const result = await getSummary(requester, req.query as { adminId?: string });
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getMerchant = async (req: Request, res: Response): Promise<Response> => {
  try {
    const requester = {
      id: req.user?.id as string,
      role: req.user?.role as Enums.AccountRole,
    };
    const result = await get(req.params.id, requester, req.query as { adminId?: string });
    if (!result) {
      return res.json(error(Messages.MSG_MERCHANT_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export {
  create,
  update,
  linkAdmin,
  unlinkAdmin,
  activate,
  deactivate,
  unlock,
  unlockOpeningStock,
  addPayment,
  getPayments,
  getAllMerchants,
  getMerchantSummary,
  getMerchant,
};
