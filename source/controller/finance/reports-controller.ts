import { Request, Response } from "express";
import * as reportsService from "../../service/finance/reports-service";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { buildScopeFilter, resolveTenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import { validateDateRange } from "../../utility/helper/input-guard";
import { getSettings } from "../../service/setup/tenant-settings-service";
import { errorText } from "../../utility/helper/error-text";

const getTrialBalance = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; fromDate?: string; toDate?: string };
    const filter = buildScopeFilter(user, query);
    const result = await reportsService.getTrialBalance(filter, validateDateRange(query.fromDate, query.toDate));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getProfitAndLoss = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; fromDate?: string; toDate?: string };
    const filter = buildScopeFilter(user, query);
    const result = await reportsService.getProfitAndLoss(filter, validateDateRange(query.fromDate, query.toDate));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getBalanceSheet = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; asOfDate?: string; fiscalYearStartMonth?: string };
    const filter = buildScopeFilter(user, query);
    // Fiscal year from Settings → Financial (the page never sent it, so the
    // Current-Year / Prior-Years earnings split always assumed January).
    const settings = await getSettings(resolveTenantScope(user, query));
    const result = await reportsService.getBalanceSheet(filter, {
      asOfDate: validateDateRange(undefined, query.asOfDate).toDate,
      fiscalYearStartMonth: query.fiscalYearStartMonth ? Number(query.fiscalYearStartMonth) : settings.fiscalYearStartMonth,
    });
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getVatSummary = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; fromDate?: string; toDate?: string };
    const filter = buildScopeFilter(user, query);
    const result = await reportsService.getVatSummary(filter, validateDateRange(query.fromDate, query.toDate));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getCashFlow = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; fromDate?: string; toDate?: string };
    const filter = buildScopeFilter(user, query);
    const result = await reportsService.getCashFlow(filter, validateDateRange(query.fromDate, query.toDate));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { getTrialBalance, getProfitAndLoss, getBalanceSheet, getVatSummary, getCashFlow };
