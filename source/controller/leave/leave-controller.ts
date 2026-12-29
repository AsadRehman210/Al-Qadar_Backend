import { Request, Response } from "express";
import * as leaveService from "../../service/leave/leave-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { ownEmployeeId } from "../../utility/helper/own-data";
import { errorText } from "../../utility/helper/error-text";

const errorMessageFor = (errorCode: string): { message: string; code: Enums.ErrorCode } => {
  switch (errorCode) {
    case "invalid_employee":
      return { message: Messages.MSG_EMPLOYEE_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "invalid_leave_type":
      return { message: Messages.MSG_LEAVE_TYPE_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "gender_not_applicable":
      return { message: Messages.MSG_LEAVE_GENDER_NOT_APPLICABLE, code: Enums.ErrorCode.failed };
    case "overlapping_leave":
      return { message: Messages.MSG_LEAVE_OVERLAP, code: Enums.ErrorCode.failed };
    case "insufficient_balance":
      return { message: Messages.MSG_LEAVE_INSUFFICIENT_BALANCE, code: Enums.ErrorCode.failed };
    case "invalid_days":
      return { message: Messages.MSG_LEAVE_INVALID_DAYS, code: Enums.ErrorCode.failed };
    case "invalid_status":
      return { message: Messages.MSG_INVALID_LEAVE_STATUS, code: Enums.ErrorCode.failed };
    case "employee_inactive":
      return { message: Messages.MSG_LEAVE_EMPLOYEE_INACTIVE, code: Enums.ErrorCode.failed };
    case "invalid_dates":
      return { message: Messages.MSG_LEAVE_INVALID_DATES, code: Enums.ErrorCode.failed };
    case "cross_year":
      return { message: Messages.MSG_LEAVE_CROSS_YEAR, code: Enums.ErrorCode.failed };
    case "no_working_days":
      return { message: Messages.MSG_LEAVE_NO_WORKING_DAYS, code: Enums.ErrorCode.failed };
    case "exceeds_max_days":
      return { message: Messages.MSG_LEAVE_EXCEEDS_MAX_DAYS, code: Enums.ErrorCode.failed };
    case "insufficient_notice":
      return { message: Messages.MSG_LEAVE_INSUFFICIENT_NOTICE, code: Enums.ErrorCode.failed };
    case "document_required":
      return { message: Messages.MSG_LEAVE_DOCUMENT_REQUIRED, code: Enums.ErrorCode.failed };
    case "leave_already_started":
      return { message: Messages.MSG_LEAVE_ALREADY_STARTED, code: Enums.ErrorCode.failed };
    case "not_found":
      return { message: Messages.MSG_NO_RECORD, code: Enums.ErrorCode.not_exist };
    default:
      return { message: Messages.MSG_SOME_ERROR_OCCURED, code: Enums.ErrorCode.failed };
  }
};

const apply = async (req: Request, res: Response): Promise<Response> => {
  try {
    // `days` is no longer required — the server counts working days itself.
    const { employeeId, leaveTypeId, fromDate, toDate, appliedVia } = req.body;
    if (!employeeId || !leaveTypeId || !fromDate || !toDate || !appliedVia) {
      return res.json(missingError([["employeeId", !employeeId], ["leaveTypeId", !leaveTypeId], ["fromDate", !fromDate], ["toDate", !toDate], ["appliedVia", !appliedVia]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await leaveService.apply(req.body, scope, user.id);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      merchantId?: string;
      search?: string;
      status?: string;
      leaveTypeId?: string;
      departmentId?: string;
      employeeId?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await leaveService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
      leaveTypeId: query.leaveTypeId,
      departmentId: ownEmployeeId(user) ? undefined : query.departmentId,
      employeeId: ownEmployeeId(user) ?? query.employeeId,
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getSummary = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const own = ownEmployeeId(user);
    const result = await leaveService.getSummary(own ? { ...filter, employeeId: own } : filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await leaveService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getByEmployee = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await leaveService.getByEmployee(req.params.employeeId, filter);

    if (!result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_LIST, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getBalances = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.query as { adminId?: string; merchantId?: string });
    const year = req.query.year ? Number(req.query.year) : undefined;
    const result = await leaveService.getBalancesForEmployee(req.params.employeeId, scope, year);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// GET /working-days?employeeId&fromDate&toDate&halfDay — the server's own
// day count (weekly-offs and holidays excluded) for the apply form preview.
const getWorkingDays = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.query as { adminId?: string; merchantId?: string });
    const { employeeId, fromDate, toDate, halfDay } = req.query as Record<string, string>;
    if (!employeeId || !fromDate || !toDate) {
      return res.json(missingError([["employeeId", !employeeId], ["fromDate", !fromDate], ["toDate", !toDate]]));
    }
    const days = await leaveService.previewDays(employeeId, fromDate, toDate, halfDay, scope);
    if (days === null) return res.json(error(Messages.MSG_EMPLOYEE_NOT_EXIST, Enums.ErrorCode.invalid_id));
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, { days }));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const managerApprove = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await leaveService.managerApprove(req.params.id, filter, resolveActorId(user), req.body?.comments);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const managerReject = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await leaveService.managerReject(req.params.id, filter, resolveActorId(user), req.body?.comments);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const hrApprove = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await leaveService.hrApprove(req.params.id, filter, resolveActorId(user), req.body?.comments);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const hrReject = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await leaveService.hrReject(req.params.id, filter, resolveActorId(user), req.body?.comments);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const cancel = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await leaveService.cancel(req.params.id, filter);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { apply, getAll, getSummary, get, getByEmployee, getBalances, getWorkingDays, managerApprove, managerReject, hrApprove, hrReject, cancel };
