import { Request, Response } from "express";
import * as employeeService from "../../service/employee/employee-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const errorMessageFor = (errorCode: string): { message: string; code: Enums.ErrorCode } => {
  switch (errorCode) {
    case "invalid_department":
      return { message: Messages.MSG_DEPARTMENT_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "invalid_designation":
      return { message: Messages.MSG_DESIGNATION_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "invalid_weekly_schedule":
      return { message: Messages.MSG_INVALID_WEEKLY_SCHEDULE, code: Enums.ErrorCode.failed };
    case "invalid_manager":
      return { message: Messages.MSG_EMPLOYEE_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "manager_cycle":
      return { message: Messages.MSG_EMPLOYEE_MANAGER_CYCLE, code: Enums.ErrorCode.failed };
    case "duplicate_entry":
      return { message: Messages.MSG_DUPLICATE_CODE, code: Enums.ErrorCode.duplicate_entry };
    case "duplicate_email":
      return { message: Messages.MSG_EMPLOYEE_DUPLICATE_EMAIL, code: Enums.ErrorCode.duplicate_entry };
    case "duplicate_phone":
      return { message: Messages.MSG_EMPLOYEE_DUPLICATE_PHONE, code: Enums.ErrorCode.duplicate_entry };
    case "duplicate_national_id":
      return { message: Messages.MSG_EMPLOYEE_DUPLICATE_NATIONAL_ID, code: Enums.ErrorCode.duplicate_entry };
    case "inactive_department":
      return { message: Messages.MSG_DEPARTMENT_INACTIVE, code: Enums.ErrorCode.failed };
    case "designation_mismatch":
      return { message: Messages.MSG_DESIGNATION_DEPT_MISMATCH, code: Enums.ErrorCode.failed };
    case "use_offboarding":
      return { message: Messages.MSG_EMPLOYEE_USE_OFFBOARDING, code: Enums.ErrorCode.failed };
    case "invalid_status":
      return { message: Messages.MSG_EMPLOYEE_NOT_ON_PROBATION, code: Enums.ErrorCode.failed };
    case "invalid_date":
      return { message: Messages.MSG_PROBATION_INVALID_DATE, code: Enums.ErrorCode.failed };
    case "has_open_loan":
      return { message: Messages.MSG_EMPLOYEE_HAS_OPEN_LOAN, code: Enums.ErrorCode.failed };
    case "in_open_payroll":
      return { message: Messages.MSG_EMPLOYEE_IN_OPEN_PAYROLL, code: Enums.ErrorCode.failed };
    case "has_active_exit":
      return { message: Messages.MSG_EMPLOYEE_HAS_ACTIVE_EXIT, code: Enums.ErrorCode.failed };
    case "has_assets":
      return { message: Messages.MSG_EMPLOYEE_HAS_ASSETS, code: Enums.ErrorCode.failed };
    default:
      return { message: Messages.MSG_NO_RECORD, code: Enums.ErrorCode.not_exist };
  }
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.first_name || !req.body.departmentId || !req.body.designationId) {
      return res.json(missingError([["first_name", !req.body.first_name], ["departmentId", !req.body.departmentId], ["designationId", !req.body.designationId]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await employeeService.create(req.body, scope, user.id);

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
      departmentId?: string;
      designationId?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await employeeService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
      departmentId: query.departmentId,
      designationId: query.designationId,
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await employeeService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await employeeService.update(req.params.id, req.body, filter, scope);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const deleteByID = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const deleted = await employeeService.deleteByID(req.params.id, filter);
    if (deleted.errorCode !== "success") {
      const { message, code } = errorMessageFor(deleted.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_DELETE_SUCCESS, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// PATCH /employee/:id/probation/confirm
const confirmProbation = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await employeeService.confirmProbation(req.params.id, filter, resolveActorId(user));
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// PATCH /employee/:id/probation/extend { newEndDate, reason }
const extendProbation = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await employeeService.extendProbation(req.params.id, filter, req.body || {}, resolveActorId(user));
    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, update, deleteByID, confirmProbation, extendProbation };
