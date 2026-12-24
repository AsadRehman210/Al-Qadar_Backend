import { Request, Response } from "express";
import * as performanceService from "../../service/performance/performance-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const errorMessageFor = (errorCode: string): { message: string; code: Enums.ErrorCode } => {
  switch (errorCode) {
    case "invalid_cycle":
      return { message: Messages.MSG_APPRAISAL_INVALID_CYCLE, code: Enums.ErrorCode.failed };
    case "inactive_employee":
      return { message: Messages.MSG_EMPLOYEE_NOT_ACTIVE, code: Enums.ErrorCode.failed };
    case "invalid_employee":
      return { message: Messages.MSG_EMPLOYEE_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "invalid_reviewer":
      return { message: Messages.MSG_EMPLOYEE_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "reviewer_same_as_employee":
      return { message: Messages.MSG_REVIEWER_SAME_AS_EMPLOYEE, code: Enums.ErrorCode.failed };
    case "invalid_kpi_weights":
      return { message: Messages.MSG_KPI_WEIGHTS_INVALID, code: Enums.ErrorCode.failed };
    case "invalid_kpi_goal":
      return { message: Messages.MSG_KPI_GOAL_INVALID, code: Enums.ErrorCode.failed };
    case "invalid_status":
      return { message: Messages.MSG_INVALID_APPRAISAL_STATUS, code: Enums.ErrorCode.failed };
    case "not_found":
      return { message: Messages.MSG_NO_RECORD, code: Enums.ErrorCode.not_exist };
    case "invalid_score":
      return { message: Messages.MSG_KPI_SCORE_INVALID, code: Enums.ErrorCode.failed };
    case "scores_incomplete":
      return { message: Messages.MSG_KPI_SCORES_INCOMPLETE, code: Enums.ErrorCode.failed };
    case "duplicate_appraisal":
      return { message: Messages.MSG_APPRAISAL_DUPLICATE, code: Enums.ErrorCode.duplicate_entry };
    case "invalid_increment":
      return { message: Messages.MSG_APPRAISAL_INVALID_INCREMENT, code: Enums.ErrorCode.failed };
    case "no_salary":
      return { message: Messages.MSG_APPRAISAL_NO_SALARY, code: Enums.ErrorCode.failed };
    case "salary_failed":
      return { message: Messages.MSG_APPRAISAL_SALARY_FAILED, code: Enums.ErrorCode.failed };
    default:
      return { message: Messages.MSG_SOME_ERROR_OCCURED, code: Enums.ErrorCode.failed };
  }
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { employeeId, reviewerId, year, kpis } = req.body;
    if (!employeeId || !reviewerId || !year || !Array.isArray(kpis) || !kpis.length) {
      return res.json(missingError([["employeeId", !employeeId], ["reviewerId", !reviewerId], ["year", !year], ["kpis", !Array.isArray(kpis)], ["kpis", !kpis?.length]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await performanceService.create(req.body, scope, user.id);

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
      cycle?: string;
      employeeId?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await performanceService.getAll(filter, page, limit, {
      search: query.search,
      status: query.status,
      cycle: query.cycle,
      employeeId: query.employeeId,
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
    const result = await performanceService.getSummary(filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await performanceService.get(req.params.id, filter);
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
    const result = await performanceService.update(req.params.id, req.body, filter, scope);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const submit = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await performanceService.submit(req.params.id, filter);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const startReview = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await performanceService.startReview(req.params.id, filter);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const finalize = async (req: Request, res: Response): Promise<Response> => {
  try {
    // overallRating is computed from the KPI scores on the server.
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const scope = resolveTenantScope(user, req.body);
    const result = await performanceService.finalize(req.params.id, req.body || {}, filter, scope, resolveActorId(user));

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, getSummary, get, update, submit, startReview, finalize };
