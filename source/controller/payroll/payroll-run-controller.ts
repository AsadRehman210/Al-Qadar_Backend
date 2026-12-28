import { Request, Response } from "express";
import * as payrollRunService from "../../service/payroll/payroll-run-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const errorMessageFor = (errorCode: string, negativeEmployees?: string[]): { message: string; code: Enums.ErrorCode } => {
  switch (errorCode) {
    case "negative_net_pay":
      return {
        message: `${Messages.MSG_PAYROLL_NEGATIVE_NET}${negativeEmployees?.length ? ` ${negativeEmployees.join(", ")}` : ""}`,
        code: Enums.ErrorCode.failed,
      };
    case "not_reversible":
      return { message: Messages.MSG_PAYROLL_NOT_REVERSIBLE, code: Enums.ErrorCode.failed };
    case "pf_already_withdrawn":
      return { message: Messages.MSG_PAYROLL_PF_WITHDRAWN, code: Enums.ErrorCode.failed };
    case "invalid_month":
      return { message: "Choose a valid payroll month (YYYY-MM) that has already started.", code: Enums.ErrorCode.failed };
    case "invalid_override":
      return { message: "Bonus, arrears and overtime hours must be numbers of 0 or more.", code: Enums.ErrorCode.failed };
    case "settled_exit":
      return {
        message: "This run can't be cancelled or reversed: an employee's final settlement already relied on it for this month's salary.",
        code: Enums.ErrorCode.failed,
      };
    case "no_employees":
      return {
        message: "No payable employee in this selection (each needs a salary in effect and employment during the month).",
        code: Enums.ErrorCode.failed,
      };
    case "duplicate_run":
      return { message: Messages.MSG_PAYROLL_DUPLICATE_RUN, code: Enums.ErrorCode.failed };
    case "half_month_over":
      return { message: "Half salary can only be paid for the current month.", code: Enums.ErrorCode.failed };
    case "advance_recovered":
      return { message: "This advance was already taken back by a later salary. Reverse that payment first.", code: Enums.ErrorCode.failed };
    case "maker_checker":
      return { message: Messages.MSG_MAKER_CHECKER, code: Enums.ErrorCode.failed };
    case "invalid_status":
      return { message: Messages.MSG_INVALID_PAYROLL_STATUS, code: Enums.ErrorCode.failed };
    case "not_found":
      return { message: Messages.MSG_NO_RECORD, code: Enums.ErrorCode.not_exist };
    default:
      return { message: Messages.MSG_SOME_ERROR_OCCURED, code: Enums.ErrorCode.failed };
  }
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { month, employeeIds } = req.body;
    if (!month || !Array.isArray(employeeIds) || !employeeIds.length) {
      return res.json(missingError([["month", !month], ["employeeIds", !Array.isArray(employeeIds)], ["employeeIds", !employeeIds?.length]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await payrollRunService.create(req.body, scope, resolveActorId(user));

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(
      success(Messages.MSG_SAVED, Enums.ErrorCode.success, { ...result.result, skippedEmployees: result.skippedEmployees || [] })
    );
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
      month?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await payrollRunService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
      month: query.month,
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
    const result = await payrollRunService.getSummary(filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await payrollRunService.get(req.params.id, filter);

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
    const result = await payrollRunService.getByEmployee(req.params.employeeId, filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAllEmployeesHistory = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string; limit?: string; adminId?: string; merchantId?: string;
      fromMonth?: string; toMonth?: string; departmentId?: string; employeeId?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Math.max(1, Number(query.page));
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Math.min(500, Math.max(1, Number(query.limit)));
    const filter = buildScopeFilter(user, query);
    const result = await payrollRunService.getAllEmployeesHistory(filter, page, limit, {
      fromMonth: query.fromMonth || undefined,
      toMonth: query.toMonth || undefined,
      departmentId: query.departmentId || undefined,
      employeeId: query.employeeId || undefined,
    });
    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getPeriodReport = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      adminId?: string; merchantId?: string; fromMonth?: string; toMonth?: string; departmentId?: string; paidOnly?: string;
    };
    const filter = buildScopeFilter(user, query);
    const result = await payrollRunService.getPeriodReport(filter, {
      fromMonth: query.fromMonth || undefined,
      toMonth: query.toMonth || undefined,
      departmentId: query.departmentId || undefined,
      paidOnly: query.paidOnly === "true" || query.paidOnly === "1",
    });
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const recomputeLine = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await payrollRunService.recomputeLine(req.params.id, req.params.employeeId, req.body || {}, filter, scope);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const submitForApproval = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await payrollRunService.submitForApproval(req.params.id, filter);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const approve = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await payrollRunService.approve(req.params.id, filter, resolveActorId(user));
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const reject = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await payrollRunService.reject(req.params.id, filter, req.body?.reason);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const process_ = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await payrollRunService.process(req.params.id, filter);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const markAsPaid = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await payrollRunService.markAsPaid(req.params.id, filter, resolveActorId(user), req.body?.payEarly === true);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const reverse = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    // Undoing a paid run is an audit event — it must say why.
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason) return res.json(error("Enter the reason for this reversal", Enums.ErrorCode.failed));
    const result = await payrollRunService.reverse(req.params.id, filter, resolveActorId(user), reason);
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
    const result = await payrollRunService.cancel(req.params.id, filter);
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode, (result as { negativeEmployees?: string[] }).negativeEmployees);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, getSummary, get, getByEmployee, getAllEmployeesHistory, getPeriodReport, recomputeLine, submitForApproval, approve, reject, process_ as process, markAsPaid, reverse, cancel };
