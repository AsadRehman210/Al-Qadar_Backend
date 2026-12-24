import { Request, Response } from "express";
import * as candidateService from "../../service/recruitment/candidate-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const errorMessageFor = (errorCode: string): { message: string; code: Enums.ErrorCode } => {
  switch (errorCode) {
    case "invalid_job":
      return { message: "Job opening not found.", code: Enums.ErrorCode.invalid_id };
    case "invalid_department":
      return { message: Messages.MSG_DEPARTMENT_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "invalid_designation":
      return { message: Messages.MSG_DESIGNATION_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "positions_filled":
      return { message: Messages.MSG_JOB_POSITIONS_FILLED, code: Enums.ErrorCode.failed };
    case "not_found":
      return { message: Messages.MSG_NO_RECORD, code: Enums.ErrorCode.not_exist };
    case "job_closed":
      return { message: Messages.MSG_JOB_NOT_OPEN, code: Enums.ErrorCode.failed };
    case "duplicate_candidate":
      return { message: Messages.MSG_CANDIDATE_DUPLICATE, code: Enums.ErrorCode.duplicate_entry };
    case "invalid_stage":
      return { message: Messages.MSG_CANDIDATE_INVALID_STAGE, code: Enums.ErrorCode.failed };
    case "hire_via_endpoint":
    case "not_at_offer":
      return { message: Messages.MSG_CANDIDATE_HIRE_FROM_OFFER, code: Enums.ErrorCode.failed };
    // Hire creates an employee: same uniqueness rules as Employees.
    case "duplicate_email":
      return { message: Messages.MSG_EMPLOYEE_DUPLICATE_EMAIL, code: Enums.ErrorCode.duplicate_entry };
    case "duplicate_phone":
      return { message: Messages.MSG_EMPLOYEE_DUPLICATE_PHONE, code: Enums.ErrorCode.duplicate_entry };
    case "duplicate_entry":
      return { message: Messages.MSG_DUPLICATE_ENTRY, code: Enums.ErrorCode.duplicate_entry };
    default:
      return { message: Messages.MSG_SOME_ERROR_OCCURED, code: Enums.ErrorCode.failed };
  }
};

const apply = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.jobId || !req.body.name) {
      return res.json(missingError([["jobId", !req.body.jobId], ["name", !req.body.name]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await candidateService.apply(req.body, scope, user.id);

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
    const query = req.query as { page?: string; limit?: string; adminId?: string; merchantId?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await candidateService.getAll(filter, page, limit);

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getByJob = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; adminId?: string; merchantId?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);
    const filter = buildScopeFilter(user, query);
    const result = await candidateService.getByJob(req.params.jobId, filter, page, limit);

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const updateStage = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.stage) {
      return res.json(missingError([["stage", !req.body.stage]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await candidateService.updateStage(req.params.id, req.body.stage, filter);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const hire = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await candidateService.hire(req.params.id, req.body, scope, user.id);

    if (result.errorCode !== "success") {
      const { message, code } = errorMessageFor(result.errorCode);
      return res.json(error(message, code));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const deleteByID = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await candidateService.deleteByID(req.params.id, filter);
    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "hired") {
      return res.json(error("A hired candidate is now an employee and can't be deleted here.", Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_DELETE_SUCCESS, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { apply, getAll, getByJob, updateStage, hire, deleteByID };
